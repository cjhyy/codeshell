import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../engine/engine.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { PermissionMode } from "../permission-mode.js";
import { continuationPermission } from "../profile/permission-ceiling.js";
import { SessionManager } from "../session/session-manager.js";
import { readRunPermissionProfile } from "../session/run-permission-profile.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { ApprovalRouter } from "../tool-system/permission.js";
import { defaultSandboxConfig } from "../tool-system/sandbox/index.js";
import { createWorkspaceContext } from "../workspace/workspace-context.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { createInProcessTransport } from "./transport.js";
import { Methods, type RunParams } from "./types.js";

const provider = "continuation-permission-fixture";
/** The tool calls the model makes next, one each time it is asked. */
const planned: Array<{ toolName: string; args: Record<string, unknown> }> = [];
/** Plan one call of a tool the model first has to look up. */
const callTool = (toolName: string, args: Record<string, unknown> = {}) =>
  planned.push(
    { toolName: "ToolSearch", args: { query: `select:${toolName}` } },
    { toolName, args },
  );
/** Runs before each answer of the model; a test can hold a turn there. */
let beforeModel: (() => Promise<void>) | undefined;
class FixtureModel extends LLMClientBase {
  protected initClient() {}
  async createMessage() {
    await beforeModel?.();
    const call = planned.shift();
    return {
      text: call ? "" : "Fixture answer",
      toolCalls: call ? [{ id: `call-${planned.length}`, ...call }] : [],
      stopReason: call ? ("tool_use" as const) : ("stop" as const),
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider(provider, FixtureModel);
/** Another model a Host can name. */
const other = { key: "other", model: "gpt-5.1" };

let root: string;
let store: SessionManager;
const closing: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  planned.length = 0;
  beforeModel = undefined;
  root = mkdtempSync(join(tmpdir(), "continuation-permission-"));
  store = new SessionManager(join(root, "sessions"));
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  rmSync(root, { recursive: true, force: true });
});

/** One worker process: its Engines hold no permission of their own, like the real worker's. */
function worker(options: { host?: (args: Record<string, unknown>) => unknown } = {}) {
  const manager = new ChatSessionManager({
    runtime: {} as never,
    dataRoot: root,
    sessionStorageDir: store.getStorageDir(),
    engineFactory: (slice) => {
      const engine = new Engine({
        llm: { provider, model: "fixture", apiKey: "synthetic-fixture" },
        cwd: slice.cwd ?? root,
        permissionMode: slice.permissionMode,
        preset: "general",
        sessionStorageDir: store.getStorageDir(),
        settingsScope: "isolated",
        sandbox: defaultSandboxConfig("off"),
        maxTurns: 4,
      });
      engine.getModelPool().register({ ...other, provider, providerKind: "openai" });
      return engine;
    },
  });
  const [serverTransport, client] = createInProcessTransport();
  const received: any[] = [];
  client.onMessage(async (message) => {
    received.push(message);
    const event = message as { method?: string; params?: any };
    if (event.method !== Methods.ApprovalRequest) return;
    const { sessionId, requestId, request } = event.params;
    if (request.toolName !== "__host_action__") return;
    const answer = (await options.host?.(request.args)) ?? { ok: false };
    client.send({
      jsonrpc: "2.0",
      id: `answer-${requestId}`,
      method: Methods.Approve,
      params: {
        sessionId,
        requestId,
        decision: {
          approved: true,
          answer: JSON.stringify(answer),
        },
      },
    });
  });
  const server = new AgentServer({
    transport: serverTransport,
    chatManager: manager,
    sessionDiskRoot: store.getStorageDir(),
    notificationMailbox: new NotificationQueue(),
    approvalRouter: new ApprovalRouter(),
    ownsBackgroundWakeups: false,
    readActiveGoalFromDisk: (id) => store.readActiveGoal(id),
    updateActiveGoalOnDisk: (id, patch) => store.updateActiveGoal(id, patch)?.goal,
    ...(options.host && { backgroundRunAdmission: true }),
  });
  let ids = 0;
  const call = async (method: string, params: object) => {
    const id = `call-${ids++}`;
    client.send({ jsonrpc: "2.0", id, method, params });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const reply = received.find((message) => message.id === id && !message.method);
      if (reply) return reply as { result?: any; error?: { code: number; message: string } };
      if (Date.now() > deadline) throw new Error(`${method} did not answer`);
      await Bun.sleep(2);
    }
  };
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    client.close();
    await server.close();
    await manager.closeAllAsync();
  };
  closing.push(close);
  return {
    manager,
    received,
    call,
    close,
    run: (params: Partial<RunParams>) =>
      call(Methods.Run, { sessionId: "s", cwd: root, task: "go", ...params }),
  };
}

/** The permission the Session's last run really had. */
const ran = (sessionId = "s") =>
  readRunPermissionProfile(store.readSessionState(sessionId)!)?.permissionMode;

describe("a run that names no permission", () => {
  for (const mode of ["default", "plan", "dontAsk", "acceptEdits"] as PermissionMode[])
    test(`keeps an existing Session at ${mode}, resident or not`, async () => {
      const first = worker();
      await first.run({ permissionMode: mode });
      expect(ran()).toBe(mode);
      await first.run({});
      expect(ran()).toBe(mode);
      await first.close();

      const second = worker();
      await second.run({ requireExisting: true });
      expect(ran()).toBe(mode);
    });

  for (const [own, automatic] of [
    [undefined, "default"],
    ["acceptEdits", "plan"],
    ["default", "acceptEdits"],
    ["plan", "bypassPermissions"],
  ] as Array<[PermissionMode | undefined, PermissionMode]>)
    test(`stays at ${own ?? "the built-in default"} after an automatic turn at ${automatic}`, async () => {
      const expected = own ?? "acceptEdits";
      const automaticTurn = async (server: ReturnType<typeof worker>) => {
        await server.run({ permissionMode: automatic, trigger: "host_message" });
        expect(ran()).toBe(automatic);
      };
      const first = worker();
      await first.run({ permissionMode: own });
      await automaticTurn(first);
      await first.run({});
      expect(ran()).toBe(expected);
      await automaticTurn(first);
      await first.close();

      await worker().run({});
      expect(ran()).toBe(expected);
    });

  test("keeps to its user's permission and to the run before it when it starts by itself", async () => {
    const wake = { injected: true, trigger: "host_message" } as const;
    const first = worker();
    await first.run({});
    await first.run({ ...wake, permissionMode: "default" });
    await first.run(wake);
    expect(ran()).toBe("default");
    await first.run({ permissionMode: "plan" });
    await first.run({ ...wake, permissionMode: "acceptEdits" });
    await first.run(wake);
    expect(ran()).toBe("plan");
  });

  for (const mode of [undefined, "default", "plan"] as Array<PermissionMode | undefined>)
    test(`has in a fork what its source has at ${mode ?? "the built-in default"}`, async () => {
      const first = worker();
      await first.run({ permissionMode: mode });
      await first.run({ permissionMode: "dontAsk", trigger: "host_message" });
      store.fork("s", { targetSessionId: "fork" });
      await first.run({ sessionId: "fork", requireExisting: true });
      expect(ran("fork")).toBe(mode ?? "acceptEdits");
    });

  test("keeps the permission of a run that ended before its model was asked", async () => {
    const first = worker();
    await first.run({ permissionMode: "plan" });
    await first.close();
    // Starting a run clears what the one before it resolved.
    store.updateSessionState("s", { runPermissionProfile: undefined });

    await worker().run({ requireExisting: true });
    expect(ran()).toBe("plan");
  });

  test("asks in an existing Session that has no record of its runs' permission", async () => {
    const first = worker();
    await first.run({ permissionMode: "acceptEdits" });
    await first.close();
    store.updateSessionState("s", { runPermissionProfile: undefined, ownPermission: undefined });

    await worker().run({ requireExisting: true });
    expect(ran()).toBe("default");
  });

  test("leaves plan mode only as far as asking", async () => {
    const first = worker();
    await first.run({ permissionMode: "plan" });
    await first.run({ planMode: false });
    expect(ran()).toBe("default");
  });

  test("does not let the model lift a plan mode that only the Session's record kept", async () => {
    const first = worker();
    await first.run({ permissionMode: "plan" });
    await first.close();
    const second = worker();
    callTool("ExitPlanMode");
    await second.run({});
    expect(ran()).toBe("plan");
    await second.run({});
    expect(ran()).toBe("plan");
    await second.run({ permissionMode: "default" });
    expect(ran()).toBe("default");
  });

  test("has the permission the config query answers with", async () => {
    const config = async (server: ReturnType<typeof worker>, sessionId?: string) =>
      (await server.call(Methods.Query, { type: "config", sessionId })).result.data;
    const edits = { tool: "Edit", decision: "allow" };
    const first = worker();
    const fresh = await config(first);
    expect(fresh).toMatchObject({ permissionMode: "acceptEdits", planMode: false });
    expect(fresh.permissionRules).toContainEqual(edits);
    await first.run({});
    expect(await config(first, "s")).toMatchObject({ permissionMode: ran(), planMode: false });
    await first.run({ permissionMode: "plan" });
    await first.close();

    const cold = await config(worker(), "s");
    expect(cold).toMatchObject({ permissionMode: "plan", planMode: true });
    expect(cold.permissionRules).not.toContainEqual(edits);
  });

  test("does not carry one run's full access into the next", async () => {
    const first = worker();
    await first.run({ permissionMode: "bypassPermissions" });
    await first.run({});
    expect(ran()).toBe("acceptEdits");
  });

  for (const mode of ["default", "acceptEdits"] as PermissionMode[])
    test(`stays at ${mode} after the model planned for one run`, async () => {
      const first = worker();
      callTool("EnterPlanMode");
      await first.run({ permissionMode: mode });
      expect(ran()).toBe(mode);
      await first.run({});
      expect(ran()).toBe(mode);
    });

  test("keeps an existing Session's permission when it moves to another root", async () => {
    const context = (mainRoot: string, projectRevision: number) =>
      createWorkspaceContext({
        projectId: "project",
        projectRevision,
        sessionMainRootId: mainRoot,
        roots: [{ id: mainRoot, path: mainRoot, role: "primary" }],
      });
    const moved = join(root, "moved");
    mkdirSync(moved);
    const first = worker();
    await first.run({ permissionMode: "default", workspaceContext: context(root, 1) });
    await first.manager.migrateResidentSessionMainRoot("s", {
      project: { projectId: "project", mainRootId: moved },
      mainRoot: moved,
      workspaceContext: context(moved, 2),
      projectTrusted: false,
    });
    await first.run({ cwd: moved, workspaceContext: context(moved, 2) });
    expect(ran()).toBe("default");
  });

  test("still accepts edits in a Session it creates", async () => {
    await worker().run({});
    expect(ran()).toBe("acceptEdits");
  });
});

const until = async (done: () => unknown, what: string) => {
  for (const deadline = Date.now() + 30_000; !done(); await Bun.sleep(5))
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
};
/** A Host where every Session has this permission of its own, and what it was asked. */
const host = (own: PermissionMode) => {
  const asked: Array<Record<string, unknown>> = [];
  const session = { own };
  return {
    asked,
    session,
    host: ({ action, args }: Record<string, any>) => {
      expect(action).toBe("session.backgroundRun");
      asked.push(args);
      return {
        ok: true,
        permissionMode: continuationPermission(args.permissionMode ?? session.own, session.own),
      };
    },
  };
};

describe("a turn the worker starts in an existing Session", () => {
  /** Session `s` ran with acceptEdits and paused its Goal; its worker is gone. */
  const pausedGoal = async () => {
    const first = worker();
    await first.run({ permissionMode: "acceptEdits" });
    await first.close();
    store.updateSessionState("s", {
      activeGoal: { objective: "Finish", goalId: "goal", revision: 1, paused: true, maxTurns: 1 },
    });
  };
  const resume = async (server: ReturnType<typeof worker>, params: { continues?: true } = {}) => {
    const reply = await server.call(Methods.GoalUpdate, {
      sessionId: "s",
      paused: false,
      expectedGoalId: "goal",
      expectedRevision: 1,
      ...params,
    });
    expect(reply.result).toMatchObject({ updated: true });
  };
  const ended = (server: ReturnType<typeof worker>, sessionId: string) =>
    until(
      () =>
        server.received.some(
          ({ params }) => params?.sessionId === sessionId && params.event?.type === "turn_complete",
        ),
      `${sessionId}'s turn`,
    );

  test("a Goal its user resumes has what the Session allows now", async () => {
    await pausedGoal();
    const { asked, ...options } = host("bypassPermissions");
    const second = worker(options);
    await resume(second);
    await ended(second, "s");
    expect(asked).toEqual([{}]);
    expect(ran()).toBe("bypassPermissions");
  });

  test("a Goal that goes on by itself also keeps to its last run", async () => {
    await pausedGoal();
    const { asked, ...options } = host("default");
    const second = worker(options);
    await resume(second, { continues: true });
    await ended(second, "s");
    expect(asked).toEqual([{ permissionMode: "acceptEdits" }]);
    expect(ran()).toBe("default");
  });

  for (const [what, options, reason] of [
    [
      "the Host refuses",
      { host: () => ({ ok: false, error: "This Session is archived" }) },
      "archived",
    ],
    ["is in plan mode", host("plan"), "计划模式下不能继续目标"],
  ] as const)
    test(`a Goal that ${what} is paused again and says why`, async () => {
      await pausedGoal();
      const second = worker(options);
      await resume(second);
      const failure = () =>
        second.received.find(({ params }) => params?.event?.type === "error")?.params.event.error;
      await until(failure, "the reason");
      expect(failure()).toContain(reason);
      expect(store.readActiveGoal("s")).toMatchObject({ paused: true });
      expect(second.received.some(({ params }) => params?.event?.type === "turn_complete")).toBe(
        false,
      );
    });

  const sendTo = (sessionId: string, permissionMode: PermissionMode) => {
    callTool("SendMessageToSession", { target_session_id: sessionId, message: "Go on" });
    return {
      permissionMode,
      sessionMessageTargets: ["s", sessionId].map((id) => ({
        sessionId: id,
        title: id,
        workspaceRoot: root,
      })),
    } satisfies Partial<RunParams>;
  };

  for (const [sender, own, expected] of [
    ["default", "bypassPermissions", "default"],
    ["bypassPermissions", "default", "default"],
    ["bypassPermissions", "plan", "plan"],
    ["bypassPermissions", "bypassPermissions", "bypassPermissions"],
  ] as Array<[PermissionMode, PermissionMode, PermissionMode]>)
    test(`a message from ${sender} to a Session at ${own} runs with ${expected}`, async () => {
      const first = worker();
      await first.run({ sessionId: "target", permissionMode: "acceptEdits" });
      await first.close();
      const { asked, ...options } = host(own);
      const second = worker(options);
      await second.run(sendTo("target", sender));
      await ended(second, "target");
      expect(asked).toEqual([{ permissionMode: sender }]);
      expect(ran("target")).toBe(expected);
    });

  test("a Session that a message creates gets no more than its sender has", async () => {
    const { asked, ...options } = host("bypassPermissions");
    const first = worker(options);
    await first.run(sendTo("target", "default"));
    await ended(first, "target");
    expect(asked).toEqual([{ permissionMode: "default" }]);
    expect(ran("target")).toBe("default");
  });

  test("without a Host a message keeps to what both Sessions last ran with", async () => {
    const first = worker();
    const send = async (sender: PermissionMode, own: PermissionMode, expected: PermissionMode) => {
      await first.run({ sessionId: "target", permissionMode: own });
      await first.run(sendTo("target", sender));
      await until(() => ran("target") === expected, `a turn with ${expected}`);
    };
    await send("default", "acceptEdits", "default");
    await send("acceptEdits", "dontAsk", "dontAsk");
    // As in any run that names no permission, full access is not carried over.
    await send("bypassPermissions", "bypassPermissions", "acceptEdits");
  });

  test("a message runs with the model and effort the Host names", async () => {
    const first = worker({
      host: () => ({ ok: true, permissionMode: "default", model: other.key, effort: "high" }),
    });
    await first.run(sendTo("target", "default"));
    await ended(first, "target");
    expect(first.manager.get("target")!.engine.getConfig().llm).toMatchObject({
      model: other.model,
      reasoning: { effort: "high" },
    });
  });

  for (const [what, during, reply] of [
    ["gets more than it asked for", async () => {}, { permissionMode: "bypassPermissions" }],
    [
      "was stopped by its sender meanwhile",
      (server: ReturnType<typeof worker>) => server.call(Methods.Cancel, { sessionId: "s" }),
      { permissionMode: "default" },
    ],
  ] as const)
    test(`a message that ${what} when the Host replies starts nothing`, async () => {
      const { promise, resolve } = Promise.withResolvers<object>();
      let asked = false;
      const server = worker({ host: () => ((asked = true), promise) });
      await server.run({ sessionId: "target", permissionMode: "default" });
      const sending = server.run(sendTo("target", "default"));
      await until(() => asked, "the question to the Host");
      await during(server);
      resolve({ ok: true, ...reply });
      await sending;
      // A message that was queued after all would have its turn before this one.
      await server.run({ sessionId: "target" });
      expect(store.readSessionState("target")!.turnSeq).toBe(2);
    });

  test("a message the Host refuses starts nothing and tells its sender", async () => {
    const first = worker({ host: () => ({ ok: false, error: "This Session is archived" }) });
    await first.run({ sessionId: "target", permissionMode: "default" });
    const turns = () => store.readSessionState("target")!.turnCount;
    const before = turns();
    await first.run(sendTo("target", "bypassPermissions"));
    expect(JSON.stringify(first.received)).toContain("Error: This Session is archived");
    expect(turns()).toBe(before);
  });
});

describe("a turn that goes on from an earlier one", () => {
  type Worker = ReturnType<typeof worker>;
  const events = (server: Worker, type: string, sessionId = "s"): any[] =>
    server.received.flatMap(({ params }) =>
      params?.sessionId === sessionId && params.event?.type === type ? [params.event] : [],
    );
  const turns = (server: Worker, count: number) =>
    until(() => events(server, "turn_complete").length >= count, `turn ${count}`);
  /** Run a turn that leaves a question behind; the returned call answers it. */
  const question = async (server: Worker, params: Partial<RunParams> = {}) => {
    callTool("AskUserQuestionAsync", { question: "Which color?" });
    await server.run(params);
    const { sessionId, requestId, connectionId, generation } = server.received.find(
      ({ method, params }) =>
        method === Methods.ApprovalRequest && params.request.toolName === "__ask_user__",
    )!.params;
    return () =>
      server.call(Methods.Approve, {
        sessionId,
        requestId,
        connectionId,
        generation,
        decision: { approved: true, answer: "Blue" },
      });
  };
  /** Start a turn and queue another behind it; the returned call lets the first one end. */
  const followUp = async (server: Worker, params: Partial<RunParams> = {}) => {
    let asked = false;
    const { promise, resolve } = Promise.withResolvers<void>();
    beforeModel = () => ((asked = true), promise);
    const running = server.run({ clientMessageId: "first", ...params });
    await until(() => asked, "the first turn");
    const reply = await server.call(Methods.QueueFollowUp, {
      sessionId: "s",
      expectedClientMessageId: "first",
      clientMessageId: "second",
      text: "Then this",
    });
    expect(reply.result).toMatchObject({ accepted: true });
    return async () => {
      resolve();
      await running;
    };
  };
  const refusal = async (server: Worker) => {
    await until(() => events(server, "error").length, "the refusal");
    return events(server, "error")[0];
  };

  for (const own of ["default", "plan", "dontAsk", "bypassPermissions"] as PermissionMode[]) {
    test(`an answer to a question has no more than ${own}, set since it was asked`, async () => {
      const { asked, session, ...options } = host("bypassPermissions");
      const server = worker(options);
      const answer = await question(server, { permissionMode: "bypassPermissions" });
      session.own = own;
      expect((await answer()).error).toBeUndefined();
      await turns(server, 2);
      expect(asked).toEqual([{ permissionMode: "bypassPermissions" }]);
      expect(ran()).toBe(own);
    });

    test(`a queued follow-up has no more than ${own}, set before its turn comes`, async () => {
      const { asked, session, ...options } = host("bypassPermissions");
      const server = worker(options);
      const finish = await followUp(server, { permissionMode: "bypassPermissions" });
      expect(asked).toEqual([]);
      session.own = own;
      await finish();
      await turns(server, 2);
      expect(asked).toEqual([{ permissionMode: "bypassPermissions" }]);
      expect(ran()).toBe(own);
    });
  }

  test("keeps to the turn it goes on from where the Session has more", async () => {
    const { asked, ...options } = host("bypassPermissions");
    const server = worker(options);
    const answer = await question(server, { permissionMode: "default" });
    await server.run({ permissionMode: "acceptEdits" });
    await answer();
    await turns(server, 3);
    expect(asked).toEqual([{ permissionMode: "default" }]);
    expect(ran()).toBe("default");
  });

  test("has the model its Session has now", async () => {
    const server = worker({
      host: () => ({ ok: true, permissionMode: "default", model: other.key }),
    });
    await (
      await question(server, { permissionMode: "default" })
    )();
    await turns(server, 2);
    expect(server.manager.get("s")!.engine.getConfig().llm.model).toBe(other.model);
  });

  test("an answer the Host refuses starts nothing and gives the reason", async () => {
    const server = worker({ host: () => ({ ok: false, error: "This Session is archived" }) });
    const answer = await question(server);
    await answer();
    const { error } = await refusal(server);
    for (const part of ["This Session is archived", "Which color?", "Blue"])
      expect(error).toContain(part);
    expect(store.readSessionState("s")!.turnSeq).toBe(1);
  });

  test("a follow-up the Host refuses gives its own reason, and the Session goes on", async () => {
    const server = worker({ host: () => ({ ok: false, error: "This Session is archived" }) });
    await (
      await followUp(server)
    )();
    expect(await refusal(server)).toMatchObject({
      error: expect.stringContaining("This Session is archived"),
      clientMessageId: "second",
    });
    expect((await server.run({ clientMessageId: "third" })).result.reason).toBe("completed");
    expect(store.readSessionState("s")!.turnSeq).toBe(2);
  });

  test("stops while the Host decides", async () => {
    const pending: unknown[] = [];
    const server = worker({
      host: (args) => (pending.push(args), new Promise(() => {})),
    });
    await (
      await followUp(server)
    )();
    await until(() => pending.length, "the question to the Host");
    await server.call(Methods.Cancel, { sessionId: "s" });
    expect(await refusal(server)).toMatchObject({
      error: expect.stringContaining("cancelled"),
      clientMessageId: "second",
    });
    expect((await server.run({ clientMessageId: "third" })).result.reason).toBe("completed");
    expect(store.readSessionState("s")!.turnSeq).toBe(2);
  });

  test("without a Host keeps to what its user last ran with", async () => {
    for (const [since, expected] of [
      [undefined, "bypassPermissions"],
      ["default", "default"],
    ] as const) {
      const server = worker();
      const answer = await question(server, { permissionMode: "bypassPermissions" });
      if (since) await server.run({ permissionMode: since });
      await answer();
      await turns(server, since ? 3 : 2);
      expect(ran()).toBe(expected);
      await server.close();
    }
    const server = worker();
    await (
      await followUp(server, { permissionMode: "bypassPermissions" })
    )();
    await turns(server, 2);
    expect(ran()).toBe("bypassPermissions");
  });

  test("leaves the permission its Session has alone", async () => {
    const server = worker();
    await server.run({});
    const answer = await question(server, { permissionMode: "default", trigger: "host_message" });
    await answer();
    await turns(server, 3);
    expect(ran()).toBe("default");
    await server.run({});
    expect(ran()).toBe("acceptEdits");
  });
});
