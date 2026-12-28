import { afterEach, describe, expect, test } from "bun:test";
import type { EngineResult } from "../engine/engine.js";
import type { EngineRuntime } from "../engine/runtime.js";
import type { GoalConfig } from "../goal/lifecycle.js";
import { MemoryClosureScheduler } from "../services/memory-closure.js";
import { setProjectTrustResolver } from "../settings/project-trust.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import { ApprovalRouter } from "../tool-system/permission.js";
import type { PermissionMode } from "../types.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { Methods } from "./types.js";

const ID = "trust-change";
const PROJECT = "/project";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function waitFor(ready: () => boolean, failure: string) {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A manager whose Engines report the trust decision they were built with. */
function harness(runtime: Partial<EngineRuntime> = {}) {
  const goal: GoalConfig = { objective: "finish", goalId: "goal-1", revision: 1 };
  const h = {
    goal,
    maintenance: [] as [string, boolean | undefined][],
    setupError: undefined as Error | undefined,
    stored: undefined as false | undefined,
    /** Every turn that ran, with the decision of the Engine it ran on. */
    runs: [] as [task: string, projectTrusted: boolean | undefined][],
    built: [] as {
      projectTrusted?: boolean;
      mode: PermissionMode;
      models: string[];
      disposed: boolean;
    }[],
    /** Engines a host connection has attached its callbacks to. */
    wired: [] as (boolean | undefined)[],
    /** The running turn of this task waits here. */
    hold: new Map<string, Promise<void>>(),
    buildError: undefined as Error | undefined,
    restoreError: undefined as Error | undefined,
    /** Open the Session and, when given, state the host's decision for its next turn. */
    async open(projectTrusted?: boolean, id = ID) {
      const session = await manager.getOrCreate(id, { cwd: PROJECT, projectTrusted });
      session.projectTrusted = projectTrusted ?? session.projectTrusted;
      return session;
    },
  };
  const manager = new ChatSessionManager({
    runtime: runtime as EngineRuntime,
    sessionMetadata: {
      exists: () => h.stored !== undefined,
      readSessionMainRoot: () => PROJECT,
      readSessionState: () =>
        h.stored === undefined
          ? undefined
          : ({ sessionId: ID, projectTrusted: h.stored } as import("../types.js").SessionState),
    },
    engineFactory: ({ projectTrusted }) => {
      if (h.buildError) throw h.buildError;
      const state: (typeof h.built)[number] = {
        projectTrusted,
        mode: "default",
        models: [],
        disposed: false,
      };
      h.built.push(state);
      return createFakeEngine({
        getSessionManager: undefined,
        sessionExistsOnDisk: (id) => id === ID && h.runs.length > 0,
        prepareSessionCloseFinalization: undefined,
        resolveSessionRunWorkspace: undefined,
        isGoalContinuationBlocked: undefined,
        isHeadless: () => false,
        canResumeGoalInPlace: () => false,
        getGoal: () => goal,
        updateGoal: () => goal,
        getConfig: () => ({ permissionMode: state.mode }),
        getPermissionMode: () => state.mode,
        setPermissionMode(mode: PermissionMode) {
          if (h.setupError) throw h.setupError;
          state.mode = mode;
        },
        async forceCompact() {
          h.maintenance.push(["compact", projectTrusted]);
          return { before: 0, after: 0 };
        },
        async archiveTurnRange() {
          h.maintenance.push(["archive_range", projectTrusted]);
          return { before: 0, after: 0 };
        },
        setAskUser: () => void h.wired.push(projectTrusted),
        switchModel: (key: string) => void state.models.push(key),
        resetSessionUsage: () => {},
        restoreSessionModel: () => {
          if (h.restoreError) throw h.restoreError;
        },
        dispose: async () => void (state.disposed = true),
        async run(task: string, { sessionId }: { sessionId: string }): Promise<EngineResult> {
          h.runs.push([task, projectTrusted]);
          await h.hold.get(task);
          return {
            text: "ok",
            reason: "completed",
            sessionId,
            turnCount: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
        },
      });
    },
  });
  managers.push(manager);
  return Object.assign(h, { manager });
}

const managers: ChatSessionManager[] = [];
const servers: AgentServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const manager of managers.splice(0)) await manager.closeAllAsync();
  setProjectTrustResolver(null);
  backgroundJobRegistry.reset();
  notificationQueue.reset(ID);
});

describe("a Session whose project trust changed", () => {
  test("starts its next turn on an Engine built for the new decision", async () => {
    const h = harness();
    const session = await h.open(true);
    await session.enqueueTurn("first", {});
    session.engine.setPermissionMode("acceptEdits");

    expect(await h.open(false)).toBe(session);
    await session.enqueueTurn("second", {});
    expect(await h.open(true)).toBe(session);
    await session.enqueueTurn("third", {});

    expect(h.runs).toEqual([
      ["first", true],
      ["second", false],
      ["third", true],
    ]);
    expect(h.built.map(({ mode }) => mode)).toEqual(["acceptEdits", "acceptEdits", "acceptEdits"]);
    expect(h.built.map(({ disposed }) => disposed)).toEqual([true, true, false]);
  });

  test("checks the host at dequeue even when no further request has arrived", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const first = session.enqueueTurn("running", {});
    const queued = session.enqueueTurn("queued", {});
    setProjectTrustResolver(() => false);
    running.resolve();
    await Promise.all([first, queued]);
    expect(h.runs).toEqual([
      ["running", true],
      ["queued", false],
    ]);
  });

  test("refuses to start when trust changes while the Host checks a continuation", async () => {
    const h = harness();
    const session = await h.open(true);
    const started = deferred();
    const release = deferred();
    const turn = session.enqueueTurn("follow-up", {
      admit: async () => {
        started.resolve();
        await release.promise;
        return { permissionMode: "default" };
      },
    });
    await started.promise;
    setProjectTrustResolver(() => false);
    release.resolve();
    await expect(turn).rejects.toThrow("trust changed");
    expect(h.runs).toEqual([]);
    await session.enqueueTurn("next", {});
    expect(h.runs).toEqual([["next", false]]);
  });

  test("a later grant cannot elevate a turn explicitly submitted without trust", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const first = session.enqueueTurn("running", {});
    const queued = session.enqueueTurn("restricted", { projectTrusted: false });
    setProjectTrustResolver(() => true);
    running.resolve();
    await Promise.all([first, queued]);
    await session.enqueueTurn("next", {});
    expect(h.runs).toEqual([
      ["running", true],
      ["restricted", false],
      ["next", true],
    ]);
  });

  test("defers maintenance when a running Engine must be replaced", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const first = session.enqueueTurn("running", {});
    setProjectTrustResolver(() => false);
    try {
      expect(() => h.manager.engineForMaintenance(session)).toThrow("idle");
      expect(h.built).toHaveLength(1);
    } finally {
      running.resolve();
      await first;
    }
    expect(h.manager.engineForMaintenance(session)).toBe(session.engine);
    expect(h.built[1]?.projectTrusted).toBe(false);
  });

  test("releases an uninstalled Engine when restoring its permissions fails", async () => {
    const h = harness();
    const session = await h.open(true);
    session.engine.setPermissionMode("acceptEdits");
    h.setupError = new Error("permission setup failed");
    await h.open(false);
    await expect(session.enqueueTurn("blocked", {})).rejects.toThrow("permission setup failed");
    expect(h.built.map((x) => x.disposed)).toEqual([false, true]);
    expect(h.runs).toEqual([]);
  });

  test("keeps a stored refusal on cold open until the host states a decision", async () => {
    const h = harness();
    h.stored = false;
    const session = await h.manager.getOrCreatePersisted(ID);
    await session!.enqueueTurn("cold", {});
    setProjectTrustResolver(() => true);
    await session!.enqueueTurn("granted", {});
    expect(h.runs).toEqual([
      ["cold", false],
      ["granted", true],
    ]);
  });

  test("does not wait for the memory closure of its last turn", async () => {
    const memoryClosures = new MemoryClosureScheduler({ idleMs: 60_000 });
    const h = harness({ memoryClosures });
    const session = await h.open(true);
    let closed = 0;
    memoryClosures.schedule(ID, async () => void (closed += 1));

    await h.open(false);
    await session.enqueueTurn("next", {});

    expect(h.runs).toEqual([["next", false]]);
    // The old Engine is gone; the new turn's own closure reads that stretch.
    expect(memoryClosures.hasPending(ID)).toBe(false);
    expect(closed).toBe(0);
    memoryClosures.dispose();
  });

  test("lets a memory closure that is already reading finish on its Engine", async () => {
    const memoryClosures = new MemoryClosureScheduler({ idleMs: 60_000 });
    const h = harness({ memoryClosures });
    const session = await h.open(true);
    const reading = deferred();
    memoryClosures.runNow(ID, () => reading.promise);

    await h.open(false);
    await session.enqueueTurn("next", {});
    expect(h.runs).toEqual([["next", false]]);
    expect(h.built[0]!.disposed).toBe(false);

    reading.resolve();
    await waitFor(() => h.built[0]!.disposed, "the old Engine was never released");
    memoryClosures.dispose();
  });

  test("finishes the running turn first, then holds every queued one to the decision", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const turns = [session.enqueueTurn("running", {}), session.enqueueTurn("queued earlier", {})];

    expect(await h.open(false)).toBe(session);
    turns.push(session.enqueueTurn("queued later", {}));
    running.resolve();
    await Promise.all(turns);

    expect(h.runs).toEqual([
      ["running", true],
      ["queued earlier", false],
      ["queued later", false],
    ]);
  });

  test.each(["a Quick Chat", "a background job", "an open question"])(
    "is not held back by %s",
    async (reason) => {
      const h = harness();
      const id = reason === "a Quick Chat" ? "qchat-trust-change" : ID;
      const session = await h.open(true, id);
      const question = {} as never;
      if (reason === "a background job") backgroundJobRegistry.start("job-1", id, "Rendering");
      if (reason === "an open question") session.pendingApprovals.set("question", question);

      expect(await h.open(false, id)).toBe(session);
      await session.enqueueTurn("next", {});

      expect(h.runs).toEqual([["next", false]]);
      expect(backgroundJobRegistry.hasRunningForSession(id)).toBe(reason === "a background job");
      expect(session.pendingApprovals.has("question")).toBe(reason === "an open question");
    },
  );

  test("refuses a turn it cannot run under the new decision, and says why", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const first = session.enqueueTurn("running", {});
    await h.open(false);
    const queued = session.enqueueTurn("queued", {});
    h.buildError = new Error("settings are unreadable");
    running.resolve();
    await first;

    await expect(queued).rejects.toThrow(/trust changed.*settings are unreadable/);
    expect(h.runs).toEqual([["running", true]]);

    h.buildError = undefined;
    await session.enqueueTurn("again", {});
    expect(h.runs).toEqual([
      ["running", true],
      ["again", false],
    ]);
  });

  test("opens no Engine for a Session that is closing", async () => {
    const h = harness();
    const running = deferred();
    h.hold.set("running", running.promise);
    const session = await h.open(true);
    const first = session.enqueueTurn("running", {});
    const closed = h.manager.close(ID);
    session.projectTrusted = false;
    const late = session.enqueueTurn("late", {});
    running.resolve();

    await expect(late).rejects.toThrow("closing");
    await Promise.all([first, closed]);
    expect(h.built.map(({ disposed }) => disposed)).toEqual([true]);
  });

  test("still changes Engine when the new decision withholds the stored model", async () => {
    const h = harness();
    const session = await h.open(true);
    h.restoreError = new Error("Selected text connection is unavailable");
    await h.open(false);
    await session.enqueueTurn("next", {});
    expect(h.runs).toEqual([["next", false]]);
  });

  test("switches a model on the Engine the next turn runs on", async () => {
    const h = harness();
    const session = await h.open(true);
    await h.open(false);
    session.selectRunModel("chosen");
    await session.enqueueTurn("next", {});
    expect(h.built.map(({ models }) => models)).toEqual([[], ["chosen"]]);
    expect(h.runs).toEqual([["next", false]]);
  });

  test.each([
    ["the host's recorded decision", false, false],
    ["no decision, which trusts every project", null, true],
  ])("keeps an Engine opened under %s", async (_, recorded, stated) => {
    // A query opens a stored Session without stating a decision.
    setProjectTrustResolver(recorded === null ? null : () => recorded);
    const h = harness();
    const { engine } = await h.open();
    const session = await h.open(stated);
    await session.enqueueTurn("next", {});
    expect(session.engine).toBe(engine);
    expect(h.runs).toEqual([["next", recorded ?? undefined]]);
  });
});

describe("AgentServer after a project trust change", () => {
  /** A host that stamps `trusted` on its own runs and answers it when asked. */
  function host() {
    const h = harness();
    let deliver!: (message: unknown) => void;
    let id = 0;
    const replies = new Map<unknown, any>();
    const state = { trusted: true, asked: 0 };
    servers.push(
      new AgentServer({
        chatManager: h.manager,
        workspaceBridge: true,
        approvalRouter: new ApprovalRouter(),
        transport: {
          onMessage: (listener) => void (deliver = listener as typeof deliver),
          close() {},
          send(message) {
            const { id: reply, method, params } = message as any;
            if (!method) replies.set(reply, message);
            if (method !== Methods.ApprovalRequest) return;
            expect(params.request.args.action).toBe("resolve_session_run");
            state.asked += 1;
            const answer = JSON.stringify({ cwd: PROJECT, projectTrusted: state.trusted });
            const { sessionId, requestId } = params;
            queueMicrotask(
              () =>
                void request(Methods.Approve, {
                  sessionId,
                  requestId,
                  decision: { approved: true, answer },
                }),
            );
          },
        },
      }),
    );
    async function request(method: string, params: object) {
      const request = ++id;
      deliver({ jsonrpc: "2.0", id: request, method, params });
      await waitFor(() => replies.has(request), `${method} was not answered`);
      expect(replies.get(request).error).toBeUndefined();
      return replies.get(request).result;
    }
    const send = (task: string) =>
      request(Methods.Run, {
        sessionId: ID,
        task,
        cwd: PROJECT,
        projectTrusted: state.trusted,
        clientMessageId: task,
      });
    return Object.assign(h, { state, request, send });
  }

  test.each(["compact", "archive_range"])("renews trust before %s", async (type) => {
    const h = host();
    await h.send("first");
    setProjectTrustResolver(() => false);
    await h.request(Methods.Query, { type, sessionId: ID, start: 0, end: 1 });
    expect(h.maintenance).toEqual([[type, false]]);
  });

  test("a background result wakes the Session under the new decision", async () => {
    const h = host();
    await h.send("first");
    h.state.trusted = false;
    notificationQueue.enqueue(
      { agentId: "sh-1", description: "Build finished", status: "completed", enqueuedAt: 1 },
      ID,
    );
    await waitFor(() => h.runs.length === 2, "the result did not wake the Session");

    expect(h.runs[1]![0]).toContain("Build finished");
    expect(h.runs[1]![1]).toBe(false);
    // The replacement reaches the host exactly as the first Engine did.
    expect(h.wired).toEqual([true, false]);
  });

  test("resuming a goal runs under the new decision", async () => {
    const h = host();
    await h.send("first");
    h.state.trusted = false;
    await h.request(Methods.GoalUpdate, {
      sessionId: ID,
      paused: false,
      expectedGoalId: h.goal.goalId,
      expectedRevision: h.goal.revision,
    });
    await waitFor(() => h.runs.length === 2, "the goal did not resume");
    expect(h.runs[1]![1]).toBe(false);
  });

  test("a queued follow-up still runs after the turn before it changed Engine", async () => {
    const h = host();
    const running = deferred();
    h.hold.set("first", running.promise);
    const first = h.send("first");
    await waitFor(() => h.runs.length === 1, "the first turn did not start");
    h.state.trusted = false;
    const second = h.send("second");
    await waitFor(() => h.manager.get(ID)!.queueDepth() === 1, "the second turn was not queued");
    const followUp = await h.request(Methods.QueueFollowUp, {
      sessionId: ID,
      expectedClientMessageId: "first",
      clientMessageId: "follow-up",
      text: "follow-up",
    });
    expect(followUp).toMatchObject({ accepted: true });
    running.resolve();
    await Promise.all([first, second]);
    await waitFor(() => h.runs.length === 3, "the follow-up did not run");
    expect(h.runs).toEqual([
      ["first", true],
      ["second", false],
      ["follow-up", false],
    ]);
  });
});
