import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import {
  ConversationSessionRouteStore,
  createBoundSessionHealth,
  createBoundSessionRunner,
  type BoundSessionInput,
  createOwnerReplyHandling,
  createSessionBridgeWiring,
} from "@cjhyy/code-shell-pet/host";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { admitRunThroughHost, ownerRunFieldsThrough } from "../run-admission-client.js";
import { SessionCreation } from "./session-creation.js";
import { sessionRunAdmissions } from "./session-run-admission.js";

const SESSION = "s-continued";
const TITLE = "Fix login";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One Session in a real directory, behind the real admission, and a worker that only listens. */
async function host(settings: { permission?: string; model?: string; effort?: string }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "continuation-settings-")));
  const sessionsRoot = join(home, "sessions");
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const sessions = new SessionManager(sessionsRoot);
  const directory = new SessionV2Directory(join(home, "directory"), sessionsRoot, home);
  cleanups.push(() => {
    directory.close();
    rmSync(home, { recursive: true, force: true });
  });
  const project = { projectId: "project", mainRootId: "root" };
  const { state } = sessions.create(
    cwd,
    "model",
    "openai",
    SESSION,
    null,
    "desktop",
    "work",
    false,
    undefined,
    {
      capture: true,
      project,
      proof: { runtime: "native", origin: "desktop", id: "proof" },
    },
  );
  const creation = new SessionCreation(
    async (input) => directory.commitCreation(input),
    sessions,
    () => project,
    () => home,
  );
  const registered = await creation.native({
    sessionId: SESSION,
    proofId: "proof",
    cwd,
    createdAt: state.startedAt,
    projectId: project.projectId,
    rootId: project.mainRootId,
    settings,
  });
  expect(registered).toBe(true);

  const { hostId } = directory;
  const actor = { principal: "workbench", rootIds: ["root"] };
  let operation = 0;
  const key = () => ({ hostId, sessionId: SESSION, operationId: `operation-${++operation}` });
  const admissions = sessionRunAdmissions({
    hostId: async () => hostId,
    registeredProject: async (id) => directory.registeredProject(id) ?? null,
    record: async (...args) => directory.sessionRecord(...args),
    authority: async () => ({
      mainRoot: cwd,
      projectId: "project",
      rootId: "root",
      assertCurrent() {},
    }),
    exists: (id) => sessions.exists(id),
    trusted: () => false,
    noRepo: () => false,
    userHome: () => home,
  });
  /** Runs between the Host's answer and the check right before the turn is sent. */
  let beforeSend = () => {};
  const call = async (method: string, input: any) => {
    if (method === "session/admitRun") return (await admissions.admit(input)).admission;
    beforeSend();
    return admissions.assertCurrent(input.request, input.admission);
  };
  const listeners = new Set<(line: string) => void>();
  const sent: Record<string, unknown>[] = [];
  const worker = {
    subscribeOutbound: (listener: (line: string) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    injectWorkerMessage: (line: string) => {
      const { id, method, params } = JSON.parse(line);
      expect(method).toBe("agent/run");
      const missing = params.requireExisting && !sessions.exists(params.sessionId);
      if (!missing) sent.push(params);
      const reply = missing
        ? { id, error: { message: `session ${params.sessionId} does not exist` } }
        : { method: "agent/runAccepted", params: { requestId: id } };
      for (const listener of listeners) listener(JSON.stringify(reply));
    },
    requestWorker: async () => ({ ok: true as const, result: {} }),
  };
  const ownerRunFields = ownerRunFieldsThrough(admitRunThroughHost(call as CallShellBusiness));
  return {
    home,
    cwd,
    sessionsRoot,
    worker,
    sent,
    ownerRunFields,
    /** The Host's queue, dispatching at once: it reads the settings again. */
    async queueNative({ sessionId, text, fromOwner }: BoundSessionInput) {
      if (!sessions.exists(sessionId))
        throw Object.assign(Error("会话已经不存在。"), { uncertain: false });
      sent.push({
        sessionId,
        task: text,
        requireExisting: true,
        ...(await ownerRunFields(sessionId, fromOwner)),
      });
    },
    choose: (patch: Parameters<SessionV2Directory["updateSettings"]>[1]) =>
      directory.updateSettings(key(), patch, actor),
    archive: () => directory.updateMeta(key(), { archived: true }, actor),
    remove: () =>
      directory.deleteSession(SESSION, async () =>
        rmSync(join(sessionsRoot, SESSION), { recursive: true }),
      ),
    beforeSend: (change: () => void) => void (beforeSend = change),
  };
}
type Host = Awaited<ReturnType<typeof host>>;

/** Sends one message, its owner's or not, and returns what the sender is told, if anything. */
type Send = (text: string, fromOwner?: true) => Promise<string | undefined>;
const entries: [string, (h: Host) => Promise<Send>][] = [
  [
    "a message in a bound chat",
    async (h) => {
      const projection = {
        getSnapshot: () => ({ sessions: [{ agentSessionId: SESSION, runState: "idle" }] }),
        refreshCatalog: async () => {},
      };
      let ownerChat = false;
      const wiring = createSessionBridgeWiring({
        isOwnerConversation: () => ownerChat,
        routes: new ConversationSessionRouteStore(join(h.home, "routes.json")),
        resolveSelector: async () => ({
          sessionId: SESSION,
          workspacePath: h.cwd,
          title: TITLE,
          updatedAt: Date.now(),
        }),
        createRunner: (onTurn) =>
          createBoundSessionRunner({ subscribe: () => () => {} }, onTurn, {
            ownerRunFields: h.ownerRunFields,
            queueNative: h.queueNative,
          }),
        health: createBoundSessionHealth(projection, h.sessionsRoot),
        describeStatus: async () => "",
        publish: async () => {},
      });
      const chat = { channel: "wechat", target: "owner" };
      const bound = await wiring.sessionBindExecutor(
        { action: "enter", sessionSelector: "session-0123456789abcdef0123" },
        { completionTarget: chat, senderId: "owner", isDirectMessage: true },
      );
      expect(bound.ok).toBe(true);
      let message = 0;
      return async (text, fromOwner) => {
        ownerChat = fromOwner === true;
        const disposition = await wiring.routeInbound({
          ...chat,
          senderId: "owner",
          messageId: `message-${++message}`,
          text,
          isDirectMessage: true,
        });
        return "text" in disposition ? disposition.text : undefined;
      };
    },
  ],
  [
    "a reply to a notice",
    async (h) => {
      const record = {
        recordId: "record",
        kind: "session.blocked",
        createdAt: Date.now(),
        target: { kind: "owner" as const },
        facts: { title: TITLE },
        actions: {
          code: "0123456789AB",
          family: "goal" as const,
          sessionId: SESSION,
          runtime: "native" as const,
          expiresAt: Date.now() + 60_000,
        },
      };
      const { actions } = createOwnerReplyHandling({
        worker: h.worker,
        queueNative: h.queueNative,
        ownerRunFields: h.ownerRunFields,
        external: () => undefined,
        externalState: { hasSession: () => false, isSessionRunning: () => false },
        sessions: () => [{ agentSessionId: SESSION, runState: "idle" }],
        longTasks: { get: () => undefined, control: async () => ({ ok: true }) },
        lastUserMessage: async () => undefined,
        workspace: async () => h.cwd,
        openPath: async () => "",
        revealPath: () => {},
        openExternal: async () => {},
        locateSession: () => {},
        router: {
          actionRecord: () => record,
          openActionItems: () => [record],
          useAction: async () => record,
        },
        cwd: h.home,
        onError: () => {},
      });
      return (text, fromOwner) =>
        actions.execute({ code: record.actions.code, action: "reply", text, fromOwner });
    },
  ],
];

describe.each(entries)("%s", (_name, open) => {
  test.each([
    ["default", "default"],
    ["plan", "plan"],
    ["dontAsk", "dontAsk"],
    ["bypassPermissions", "acceptEdits"],
  ])("runs with a Session's %s setting, or %s when not its owner's", async (own, others) => {
    const h = await host({ permission: own, model: "chosen", effort: "high" });
    const send = await open(h);
    await send("go on", true);
    await send("and on");
    const settings = {
      sessionId: SESSION,
      requireExisting: true,
      planMode: own === "plan",
      model: "chosen",
      effort: "high",
    };
    expect(h.sent).toMatchObject([
      { ...settings, task: "go on", permissionMode: own },
      { ...settings, task: "and on", permissionMode: others },
    ]);
  });

  test("follows a setting changed since its last turn", async () => {
    const h = await host({ permission: "acceptEdits", model: "chosen" });
    const send = await open(h);
    await send("first", true);
    h.choose({ permission: "default", model: "other" });
    await send("second", true);
    expect(h.sent).toMatchObject([
      { task: "first", permissionMode: "acceptEdits", model: "chosen" },
      { task: "second", permissionMode: "default", model: "other" },
    ]);
  });

  test.each<[string, (h: Host) => unknown, RegExp]>([
    ["was archived", (h) => h.archive(), /已归档/],
    ["was deleted", (h) => h.remove(), /已经不存在|does not exist/],
    ["now uses an external runtime", (h) => h.choose({ model: "codex/other" }), /模型已改变/],
    [
      "changed while the turn was prepared",
      (h) => h.beforeSend(() => h.choose({ permission: "default" })),
      /设置已改变/,
    ],
  ])("sends nothing and says why when the Session %s", async (_change, change, reason) => {
    const h = await host({ permission: "acceptEdits", model: "chosen" });
    const send = await open(h);
    await change(h);
    expect(await send("go on", true)).toMatch(reason);
    expect(h.sent).toEqual([]);
  });
});
