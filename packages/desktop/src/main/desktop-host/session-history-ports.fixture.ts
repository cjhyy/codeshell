import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeShellHome, SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import {
  type MobileHostReadMethod,
  type MobileSessionReadReply,
} from "@cjhyy/code-shell-core/session-v2";
import {
  decisionEventPublisher,
  SessionLiveDecisions,
  SessionDirectoryService,
} from "@cjhyy/code-shell-host/session-v2";
import type { SessionHistoryReadCommand } from "@cjhyy/code-shell-host/session-v2";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import type { RpcResponse } from "../../shared/desktop-host-protocol.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { getProjectStore } from "../project-store.js";
import { __setTrustFileForTest, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { DesktopHostServer, type DesktopHostMethod } from "./server.js";
import { captureSessionWorkspace } from "./session-workspace-capture.js";
import {
  sessionV2Methods,
  type SessionReadAuthority,
  type SessionV2Storage,
} from "./session-v2-methods.js";

export const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };
async function openBackend() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "history-index-")));
  const taskInboxDirectory = join(base, "tasks");
  const historyDirectory = join(codeShellHome(), "session-v2");
  mkdirSync(taskInboxDirectory);
  const sessions = new SessionManager().getStorageDir();
  const storage = openStateStorage(sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: { taskInboxDirectory, historyDirectory },
  });
  const db = await storage;
  expect(db.mode).toBe("sqlite");
  const index = createSessionIndex(sessions, {
    storage,
    historyDirectory,
    maintenanceUrl: new URL("./session-index-maintenance-worker.ts", import.meta.url),
  });
  const hostId = await db.request<string>("session-v2/hostId");
  if (!hostId) throw new Error("缺少测试 Host");
  return { db, index, hostId, base };
}

export function historyPorts() {
  const cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const run of cleanup.splice(0).reverse()) await run();
  });

  function connect(
    server: DesktopHostServer,
    webContentsId: number,
    notices: unknown[] = [],
    bindPort?: (port: MessagePort) => void,
  ) {
    const { port1, port2 } = new MessageChannel();
    cleanup.push(() => {
      port1.close();
      port2.close();
    });
    server.bind(
      { webContentsId, frameGeneration: 1, frameToken: "fixture", windowKind: "workbench" },
      {
        on(event, listener) {
          port1.addEventListener(event, (e) =>
            listener({ data: "data" in e ? e.data : undefined, ports: [] }),
          );
        },
        start: () => port1.start(),
        close: () => port1.close(),
        postMessage: (message) => port1.postMessage(message),
      },
    );
    bindPort?.(port2);
    let next = 0;
    const replies = new Map<unknown, (reply: RpcResponse) => void>();
    port2.onmessage = ({ data }) => {
      if ("method" in data) notices.push(data);
      else replies.get(data.id)?.(data);
    };
    return async (
      method: string,
      params: object,
      id: string | number = ++next,
    ): Promise<MobileSessionReadReply> => {
      const reply = await new Promise<RpcResponse>((resolve) => {
        replies.set(id, resolve);
        port2.postMessage({ jsonrpc: "2.0", method, params, id });
      });
      expect(reply.jsonrpc).toBe("2.0");
      expect(reply.id).toBe(id);
      if (reply.error) expect(reply).not.toHaveProperty("result");
      return reply.error ? { error: reply.error } : { result: reply.result };
    };
  }

  let backend: Awaited<ReturnType<typeof openBackend>>;
  beforeAll(async () => {
    backend = await openBackend();
  });
  afterAll(async () => {
    await backend.index.close();
    await backend.db.close();
    rmSync(backend.base, { recursive: true, force: true });
  });

  async function fixture(register = true, onRepair?: () => void, provider = "fixture") {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "history-methods-")));
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    const main = join(base, "main");
    const worktree = join(base, "worktree");
    mkdirSync(main);
    mkdirSync(worktree);
    const store = getProjectStore();
    const { id: projectId, primaryRootId: rootId } = await store.createFromPath(main);
    cleanup.push(async () => {
      const project = await store.get(projectId);
      if (project && project.deletedAt === undefined) await store.remove(projectId);
    });
    // Writes require a trusted project, as in the running app.
    __setTrustFileForTest(join(base, "trust.json"));
    cleanup.push(() => __setTrustFileForTest(null));
    await setTrust(main, "trusted");
    const manager = new SessionManager();
    const { state } = manager.create(main, "fixture", provider);
    const { sessionId, startedAt: createdAt } = state;
    const sessions = manager.getStorageDir();
    cleanup.push(() => rmSync(join(sessions, sessionId), { recursive: true, force: true }));
    manager.saveStateOrUpdateFields(state, {
      project: { projectId, mainRootId: rootId },
      sessionV2CreatedAt: createdAt,
    });
    const { db, index, hostId } = backend;
    if (register)
      expect(
        await db.request<boolean>("session-v2/register", { sessionId, projectId, createdAt }),
      ).toBe(true);
    const address = { hostId, sessionId };
    const scope = { ...address, projectId };
    const commands: SessionHistoryReadCommand[] = [];
    const calls = { legacy: 0, registrations: 0 };
    const forbidden = async (): Promise<never> => {
      calls.legacy++;
      throw new Error("历史读取不得回退、恢复或写入");
    };
    cleanup.push(() => {
      expect(calls.legacy).toBe(0);
    });
    const adapter = {
      hostId: async () => hostId,
      async registeredProject(id) {
        calls.registrations++;
        const row = await db.request<{ projectId: string | null }>(
          "session-v2/registeredProject",
          id,
        );
        return row?.projectId ?? null;
      },
      async historyIdentity(...args) {
        return db.request<string>("session-v2/historyIdentity", args);
      },
      async readHistory(command) {
        commands.push(command);
        return index.readHistory(command);
      },
      recoverMobileProject: forbidden,
      inputReservation: forbidden,
      inputEvidence: forbidden,
      rejectInput: forbidden,
    } satisfies SessionV2Storage;
    const grants = async () => [
      {
        id: projectId,
        name: "项目",
        revision: 1,
        roots: [{ id: rootId, path: main, identity: "fixture" }],
      },
    ];
    const decisions = new SessionLiveDecisions({ publish: () => true });
    const fence = new OutputHistoryFence();
    function endpoints(
      source: SessionV2Storage = adapter,
      workspace = true,
      directory = false,
      dispatch?: Parameters<typeof sessionV2Methods>[7],
      commands?: Parameters<typeof sessionV2Methods>[9],
      runtime?: import("./session-runtime.js").RuntimeBindings,
      writers?: import("@cjhyy/code-shell-host/session-v2").SessionWriters,
      /** Real `agent/*` methods in place of the stand-ins below. */
      agent?: (
        reads: ReturnType<typeof sessionV2Methods>,
      ) => ReadonlyMap<string, DesktopHostMethod>,
    ) {
      const service = new SessionDirectoryService({
        hostId: source.hostId,
        project: source.registeredProject,
        request: (command) => db.request("session-v2/directory", command),
        repair: async (ids) => {
          const drain = index.projectDirectory?.(ids);
          onRepair?.();
          await drain;
        },
      });
      const methods = sessionV2Methods(
        source,
        grants,
        (_ctx, id) => server.allowsSessionV2Read(id),
        fence,
        (): number => server.sessionV2VisibilityRevision(),
        undefined,
        workspace ? captureSessionWorkspace : undefined,
        dispatch,
        directory
          ? {
              service,
              writers,
              reserve: (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
              visibility: (): number => server.sessionV2VisibilityRevision(),
              decisions,
              publish: decisionEventPublisher(() => sessions),
              live: (id) => decisions.counts(id),
              external: async () => [],
            }
          : undefined,
        commands,
      );
      const server = new DesktopHostServer(
        "fixture",
        new Map([
          ["links/listLocalProviders", { run: () => [] }],
          ["agent/subscribe", { run: forbidden }],
          ["agent/steer", { run: () => ({ accepted: true }) }],
          ["agent/unsteer", { run: () => ({ ok: true }) }],
          ["agent/cancel", { run: () => ({ ok: true, stopped: true }) }],
          ["external/interrupt", { run: () => ({ handled: true }) }],
          ["external/yieldGoal", { run: () => false }],
          ...(agent?.(methods) ?? []),
        ]),
        undefined,
        methods,
        runtime,
      );
      const phone = (device = "a"): SessionReadAuthority => ({
        key: "mobile:" + device,
        principal: "mobile:" + device,
        projects: grants,
        capture: workspace ? (target) => captureSessionWorkspace(target) : undefined,
        visible: () => true,
        assertCurrent() {},
      });
      const mobile = (method: MobileHostReadMethod, params: object, authority = phone()) =>
        methods.mobileRead(method, params, authority);
      return { server, phone, mobile, methods, desktop: connect(server, 1) };
    }
    function turn(runId: string, text: string, finish = true) {
      manager.startSessionRun(state, runId);
      const journal = new SessionOutputJournal(sessions, sessionId, runId);
      const events: StreamEvent[] = [
        { type: "session_started", sessionId, promptTokens: 0 },
        { type: "session_user_message", sessionId, clientMessageId: "ask-" + runId, text: "问题" },
        { type: "text_delta", text },
      ];
      if (finish) events.push({ type: "turn_complete", reason: "completed", text });
      for (const event of events) journal.append({ ...event, runId });
      return journal;
    }
    const switchWorkspace = () =>
      manager.setSessionWorkspace(sessionId, {
        root: worktree,
        kind: "worktree",
        worktree: { path: worktree, branch: "fixture", baseRef: "main", createdBy: "codeshell" },
      });
    return {
      ...endpoints(),
      decisions,
      state,
      endpoints,
      adapter,
      address,
      scope,
      base,
      main,
      rootId,
      turn,
      switchWorkspace,
      commands,
      calls,
      manager,
    };
  }

  return { fixture, cleanup, connect, storage: () => backend };
}
export function result(reply: MobileSessionReadReply) {
  expect(reply).toEqual({ result: expect.anything() });
  if ("error" in reply) throw new Error(reply.error.message);
  return reply.result;
}

export function failure(reply: MobileSessionReadReply, code: number) {
  expect(reply).toEqual({
    error: {
      code,
      message: expect.any(String),
      // Desktop port replies name the cause; phone replies carry only the code.
      ...(code === -32010 &&
        "error" in reply &&
        "data" in reply.error && { data: { reason: expect.any(String) } }),
      ...(code === -32020 && { data: { supportedSessionVersions: [4, 3] } }),
    },
  });
  if ("error" in reply) expect(Buffer.byteLength(reply.error.message)).toBeLessThan(80);
}
