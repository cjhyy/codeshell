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
class FixtureModel extends LLMClientBase {
  protected initClient() {}
  async createMessage() {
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

let root: string;
let store: SessionManager;
const closing: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  planned.length = 0;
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
    engineFactory: (slice) =>
      new Engine({
        llm: { provider, model: "fixture", apiKey: "synthetic-fixture" },
        cwd: slice.cwd ?? root,
        permissionMode: slice.permissionMode,
        preset: "general",
        sessionStorageDir: store.getStorageDir(),
        settingsScope: "isolated",
        sandbox: defaultSandboxConfig("off"),
        maxTurns: 4,
      }),
  });
  const [serverTransport, client] = createInProcessTransport();
  const received: any[] = [];
  client.onMessage((message) => {
    received.push(message);
    const event = message as { method?: string; params?: any };
    if (event.method !== Methods.ApprovalRequest) return;
    const { sessionId, requestId, request } = event.params;
    if (request.toolName !== "__host_action__") return;
    client.send({
      jsonrpc: "2.0",
      id: `answer-${requestId}`,
      method: Methods.Approve,
      params: {
        sessionId,
        requestId,
        decision: {
          approved: true,
          answer: JSON.stringify(options.host?.(request.args) ?? { ok: false }),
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
    const deadline = Date.now() + 10_000;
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

  test("asks in an existing Session that has no record of its last run", async () => {
    const first = worker();
    await first.run({ permissionMode: "acceptEdits" });
    await first.close();
    store.updateSessionState("s", { runPermissionProfile: undefined });

    await worker().run({ requireExisting: true });
    expect(ran()).toBe("default");
  });

  test("leaves plan mode only as far as asking", async () => {
    const first = worker();
    await first.run({ permissionMode: "plan" });
    await first.run({ planMode: false });
    expect(ran()).toBe("default");
  });

  test("can leave a plan mode that only the Session's record kept", async () => {
    const first = worker();
    await first.run({ permissionMode: "plan" });
    await first.close();
    const second = worker();
    callTool("ExitPlanMode");
    await second.run({});
    expect(ran()).toBe("plan");
    await second.run({});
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
    test(`goes back to ${mode} after the model's own plan mode`, async () => {
      const first = worker();
      callTool("EnterPlanMode");
      await first.run({ permissionMode: mode });
      callTool("ExitPlanMode");
      await first.run({});
      expect(ran()).toBe("plan");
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

describe("a turn the worker starts in an existing Session", () => {
  const until = async (done: () => unknown, what: string) => {
    for (const deadline = Date.now() + 10_000; !done(); await Bun.sleep(5))
      if (Date.now() > deadline) throw new Error(`${what} did not happen`);
  };
  /** A Host where every Session has this permission of its own, and what it was asked. */
  const host = (own: PermissionMode) => {
    const asked: Array<Record<string, unknown>> = [];
    return {
      asked,
      host: ({ action, args }: Record<string, any>) => {
        expect(action).toBe("session.backgroundRun");
        asked.push(args);
        return {
          ok: true,
          permissionMode: continuationPermission(args.permissionMode ?? own, own),
        };
      },
    };
  };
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
