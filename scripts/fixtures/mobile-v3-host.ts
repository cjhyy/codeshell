// The Desktop Session v3 read surface over real session storage, wired the
// way Desktop's utility process wires it (desktop-host/utility.ts): the
// production storage worker, reader and maintenance lanes, the history index,
// `sessionV2Methods` with a directory service, and the phone's
// `RemoteHostManager.sessionRead` port (mobile-gateway.ts).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome, sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import {
  mobileReadWorkspaceFile,
  sessionHistoryReadMethods,
  sessionHostMethodAvailable,
  sessionV3,
  unassignedSessionProject,
  type MobileHostReadMethod,
  type MobileSessionReadReply,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionDirectoryService, SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import type { RemoteHostManagerOptions } from "@cjhyy/code-shell-server/mobile-remote";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import { OutputHistoryFence } from "../../packages/desktop/src/shared/output-history-fence.js";
import { mobileSessionCommandAuthority } from "../../packages/desktop/src/main/mobile-remote/output-recovery-authority.js";
import { HostRevokedError } from "../../packages/desktop/src/main/desktop-host/authority.js";
import { sessionV2Registration } from "../../packages/desktop/src/main/desktop-host/host-worker.js";
import {
  bindMobileLive,
  connectMobileLive,
} from "../../packages/desktop/src/main/desktop-host/mobile-session-live.js";
import { DesktopHostServer } from "../../packages/desktop/src/main/desktop-host/server.js";
import {
  sessionV2Methods,
  type SessionReadAuthority,
  type SessionV2Storage,
} from "../../packages/desktop/src/main/desktop-host/session-v2-methods.js";
import { sessionV2Projects } from "../../packages/desktop/src/main/desktop-host/session-v2-projects.js";
import { getPersistedTrustSync } from "../../packages/desktop/src/main/trust-store.js";

/** The runner bundles the three production worker entries next to the fixture. */
export function v3Workers(directory: string) {
  return {
    storage: new URL("file://" + join(directory, "storage-worker.mjs")),
    reader: new URL("file://" + join(directory, "storage-reader.mjs")),
    maintenance: new URL("file://" + join(directory, "maintenance-worker.mjs")),
  };
}

export const open = "session-v2/sessions/open";
export const itemsList = "session-v2/items/list";
export const itemsRead = "session-v2/items/read";
export const turnsList = "session-v2/turns/list";
export const changes = "session-v2/sessions/changes";
export const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };

function isHostRead(method: unknown): method is MobileHostReadMethod {
  return (
    method === "initialize" ||
    method === mobileReadWorkspaceFile ||
    (typeof method === "string" &&
      sessionHostMethodAvailable(method, 3, sessionHistoryReadMethods, { push: true }))
  );
}

/** Wire-identical normalized fields the phone and the Host must agree on. */
export function itemKey(item: SessionItem) {
  const { turnId, itemId, type, updatedOrdinal } = item as SessionItem & {
    updatedOrdinal: number;
  };
  return JSON.stringify({ turnId, itemId, type, updatedOrdinal, body: item });
}

async function captureSessionWorkspace(
  { projectId, sessionId }: { projectId: string; sessionId: string },
  requireUnarchived = false,
) {
  try {
    const session = await mobileSessionCommandAuthority(sessionId, requireUnarchived);
    if ((session.projectId ?? unassignedSessionProject) !== projectId) throw new HostRevokedError();
    return {
      cwd: session.cwd,
      mainRoot: session.mainRoot,
      rootId: session.rootId,
      stamp: session.stamp,
      assertCurrent() {
        try {
          session.assertCurrent();
          if (
            requireUnarchived &&
            projectId !== unassignedSessionProject &&
            getPersistedTrustSync(session.mainRoot) !== "trusted"
          )
            throw new HostRevokedError();
        } catch {
          throw new HostRevokedError();
        }
      },
    };
  } catch {
    throw new HostRevokedError();
  }
}

export async function openV3Host(workers: ReturnType<typeof v3Workers>) {
  const sessions = sessionsRoot();
  const historyDirectory = join(codeShellHome(), "session-v2");
  const taskInboxDirectory = join(codeShellHome(), "desktop", "tasks");
  mkdirSync(taskInboxDirectory, { recursive: true });
  const storage = openStateStorage(sessions, {
    workerUrl: workers.storage,
    readerUrl: workers.reader,
    workerConfig: { historyDirectory, taskInboxDirectory },
  });
  const db = await storage;
  assert.equal(db.mode, "sqlite", "Session v3 Host requires the SQLite storage lane");
  const index = createSessionIndex(sessions, {
    storage,
    historyDirectory,
    maintenanceUrl: workers.maintenance,
  });
  const hostIdOf = async () => {
    const id = await db.request<string>("session-v2/hostId");
    if (!id) throw new Error("Session v2 Host identity unavailable");
    return id;
  };
  const hostId = await hostIdOf();
  const registeredProject = async (id: string) => {
    const answer = await db.request<{ projectId: string | null }>(
      "session-v2/registeredProject",
      id,
    );
    if (!answer) throw new Error("Session registration is unavailable");
    return answer.projectId;
  };
  const adapter: SessionV2Storage = {
    hostId: hostIdOf,
    readHistory: (command) => index.readHistory(command),
    registeredProject,
    historyIdentity: (scope, rootIds, mainRoot) =>
      db.request<string>("session-v2/historyIdentity", [scope, rootIds, mainRoot]),
    rejectInput: (...args) => db.request("session-v2/rejectInput", args),
    inputReservation: (...args) => db.request("session-v2/inputReservation", args) as never,
    inputEvidence: (key, token) =>
      db.request("session-v2/inputEvidence", { ...key, token }) as never,
  };
  const directoryService = new SessionDirectoryService({
    hostId: hostIdOf,
    project: async (id) => (await registeredProject(id)) ?? null,
    request: (command) => db.request("session-v2/directory", command),
    repair: async (ids) => {
      await index.projectDirectory?.(ids);
    },
    changed(id) {
      void index.changed(id).catch(() => {});
    },
  });
  const decisions = new SessionLiveDecisions({ publish: () => true });
  const readProjects = (projectId?: string) =>
    sessionV2Projects(projectId, () => false, join(codeShellHome(), "no-repo"));
  const methods = sessionV2Methods(
    adapter,
    (_ctx, projectId) => readProjects(projectId),
    (ctx, id) => server.allowsSessionV2Read(id, ctx.identity.webContentsId),
    new OutputHistoryFence(),
    () => server.sessionV2VisibilityRevision(),
    undefined,
    captureSessionWorkspace,
    undefined,
    {
      service: directoryService,
      decisions,
      reserve: (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
      visibility: () => server.sessionV2VisibilityRevision(),
      live: (id) => decisions.counts(id),
      external: async () => [],
    },
  );
  // Closures above read it only after construction.
  const server: DesktopHostServer = new DesktopHostServer(
    "fixture",
    new Map([["links/listLocalProviders", { run: () => [] }]]),
    undefined,
    methods,
  );
  /** Desktop's `mobileSessionAuthority`, keyed by the socket's viewer. */
  const mobile = (
    deviceId: string,
    assertCurrent: () => void = () => {},
  ): SessionReadAuthority => ({
    key: "mobile:" + deviceId,
    principal: "mobile:" + deviceId,
    assertCurrent,
    projects: (projectId?: string) => readProjects(projectId),
    visible: () => true,
    capture: (scope) => captureSessionWorkspace(scope, "operationId" in scope),
  });
  let reads = 0;
  const sessionRead: NonNullable<RemoteHostManagerOptions["sessionRead"]> = {
    hostId: hostIdOf,
    directorySnapshot: ({ deviceId, viewerId, projectId }, signal) =>
      methods.directorySnapshot(
        { ...mobile(deviceId, () => signal.throwIfAborted()), key: viewerId },
        projectId,
      ) as never,
    openLive: ({ deviceId, viewerId, hostId: liveHost }, send, resync) => {
      const { port1, port2 } = new MessageChannel();
      const adapt = (port: MessagePort) => ({
        send: (message: unknown) => port.postMessage(message),
        close: () => port.close(),
        listen: (fn: (value: unknown) => void, close: () => void) => {
          port.onmessage = (event) => fn(event.data);
          port.addEventListener("close", close);
        },
      });
      bindMobileLive(adapt(port1), liveHost, methods.liveSource!, (params, refresh) =>
        methods.liveRead({ ...mobile(deviceId), version: 3, key: viewerId }, params, refresh),
      );
      return connectMobileLive(adapt(port2), send, resync);
    },
    async read(input, signal) {
      if (!isHostRead(input.method))
        return { error: { code: -32601, message: "Unknown mobile session method" } };
      reads++;
      return methods.mobileRead(input.method, input.params, {
        ...mobile(input.deviceId, () => signal.throwIfAborted()),
        key: input.viewerId,
        version: input.sessionVersion,
        push: input.push,
        sessionPush: input.sessionPush,
      });
    },
  };
  /** The same Host read a second, independent authority makes directly. */
  const direct = async (method: MobileHostReadMethod, params: object) => {
    if (!isHostRead(method)) throw new Error("Unknown mobile session method");
    const reply: MobileSessionReadReply = await methods.mobileRead(method, params, {
      ...mobile("direct-host"),
      version: 3,
    });
    if ("error" in reply) throw new Error(method + ": " + reply.error.message);
    return reply.result;
  };
  await direct("initialize", hello);
  /** Production `notifyOutput` plus the creation receipt from the worker stream. */
  const observe = async (
    sessionId: string,
    event: StreamEvent & { outputCursor?: string },
    projectId: string,
  ) => {
    const receipt = sessionV2Registration(
      { origin: "worker", envelope: { sessionId, event } } as never,
      projectId,
    );
    if (receipt) assert.equal(await db.request<boolean>("session-v2/register", receipt), true);
    methods.liveSource?.publish(sessionId, event);
  };
  /** Reads one whole field through `items/read` byte ranges, as a phone page would. */
  const readWhole = async (
    call: (method: MobileHostReadMethod, params: object) => Promise<unknown>,
    at: { sessionId: string; turnId: string; itemId: string },
    field = "text",
  ) => {
    let offset = 0,
      text = "",
      parts = 0;
    for (;;) {
      const answer = sessionV3[itemsRead].result.parse(
        await call(itemsRead, {
          hostId,
          sessionId: at.sessionId,
          turnId: at.turnId,
          itemIds: [at.itemId],
          range: { field, offset, length: 256 * 1024 },
        }),
      );
      const range = answer.range;
      assert.ok(range && range.status === "ok", "items/read range unavailable");
      assert.equal(range.offset, offset);
      text += range.text;
      parts++;
      offset += Buffer.byteLength(range.text);
      if (range.end) return { text, parts, totalLength: range.totalLength };
      assert.ok(range.text.length > 0, "items/read range made no progress");
    }
  };
  return {
    hostId,
    db,
    index,
    methods,
    sessionRead,
    mobile,
    direct,
    observe,
    readWhole,
    reads: () => reads,
    async close() {
      await index.close();
      await db.close();
    },
  };
}

/** An authenticated phone socket reading through `session.v2.read` only. */
export async function pairedSocket(url: string, deviceId: string, secretHash: string) {
  const socket = new WebSocket(url);
  const waiting = new Map<string, { resolve(frame: MobileSessionReadReply): void }>();
  let acceptAuth!: () => void;
  const authenticated = new Promise<void>((resolve) => (acceptAuth = resolve));
  const notices: any[] = [];
  let maxReplyBytes = 0,
    next = 0;
  socket.addEventListener("message", (event) => {
    const raw = String(event.data);
    const frame = JSON.parse(raw);
    if (frame.type === "session.v2.reply") {
      maxReplyBytes = Math.max(maxReplyBytes, Buffer.byteLength(raw));
      const pending = waiting.get(frame.requestId);
      if (!pending) return;
      waiting.delete(frame.requestId);
      pending.resolve(frame);
    } else if (frame.type === "auth.ok") acceptAuth();
    else notices.push(frame);
  });
  await new Promise<void>((done, fail) => {
    socket.addEventListener("open", () => done(), { once: true });
    socket.addEventListener("error", fail, { once: true });
  });
  socket.send(JSON.stringify({ type: "auth.device", deviceId, secretHash }));
  await authenticated;
  const call = async (method: MobileHostReadMethod, params: object) => {
    if (!isHostRead(method)) throw new Error("Unknown mobile session method");
    const requestId = "paired-" + ++next;
    const answer = new Promise<MobileSessionReadReply>((resolve) =>
      waiting.set(requestId, { resolve }),
    );
    socket.send(JSON.stringify({ type: "session.v2.read", requestId, method, params }));
    const frame = await answer;
    if ("error" in frame) throw new Error(method + ": " + frame.error.message);
    return frame.result;
  };
  await call("initialize", hello);
  return {
    call,
    notices,
    maxReplyBytes: () => maxReplyBytes,
    close: () => socket.close(),
  };
}
