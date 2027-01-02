import { seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import type { ActiveGoal } from "../types";
import { NO_REPO_KEY } from "../transcripts";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { useRunController } from "./useRunController";
import type { SessionControl, SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import { connectDesktopSessions, hostAnswers } from "../test-utils/connectSessions.fixture";
import { endAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import { delta, done, user } from "../../../scripts/session-items-fixture";
import { mainChatReducer } from "./mainChatLocal";

const A = `${NO_REPO_KEY}::A`;
const B = `${NO_REPO_KEY}::B`;

let cleanup: (() => Promise<void>) | undefined;
let originalStorage: PropertyDescriptor | undefined;
let originalBridge: PropertyDescriptor | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  endAcceptedTurn(A);
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalBridge) Object.defineProperty(window, "codeshell", originalBridge);
});

/** Show a Goal for one conversation, as the Goal control read would. */
function showGoal(
  params: Parameters<typeof useRunController>[0],
  bucket: string,
  goal: ActiveGoal,
) {
  const local = { messages: [], activeGoal: goal };
  params.transcript.mainChat = { ...params.transcript.mainChat, [bucket]: local };
  params.transcript.mainChatRef.current = {
    ...params.transcript.mainChatRef.current,
    [bucket]: local,
  };
}
const runningGoal: ActiveGoal = {
  objective: "持续推进",
  goalId: "g1",
  revision: 1,
  round: 2,
  paused: false,
};

type Answer = SessionControlResult | Promise<SessionControlResult>;
const STOPPED: SessionControlResult = { kind: "completed", value: { ok: true, stopped: true } };

/**
 * A conversation on another engine with `turn` accepted and running, or none.
 * Every command reaches `view.answer` through the real Session Client.
 */
async function mountBusy(
  goal: ActiveGoal | null,
  {
    queued = false,
    turn = "run-1" as string | null,
    shown = undefined as "running" | "finished" | undefined,
  } = {},
) {
  ensureMiniDom();
  originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  originalBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  const controls: Array<{ sessionId: string } & SessionControl> = [];
  const runs: Array<Record<string, unknown> & { text: string }> = [];
  const view = {
    answer: (action: SessionControl): Answer =>
      action.kind === "append" ? { kind: "queued", turnId: action.expectedRunId } : STOPPED,
    run: (): Promise<unknown> => new Promise(() => undefined),
  };
  const noop = () => {};
  const actions: unknown[] = [];
  const toasts: unknown[] = [];
  const busyChanges: Array<[string, boolean]> = [];
  Object.assign(window, {
    codeshell: {
      log: noop,
      registerBrowserSessionBucket: noop,
      run: (text: string, options: Record<string, unknown>) => {
        runs.push({ text, ...options });
        return view.run();
      },
    },
  });
  const index = {
    sessions: [
      { id: "A", title: "A", createdAt: 1, updatedAt: 1 },
      { id: "B", title: "B", createdAt: 1, updatedAt: 1 },
    ],
    activeSessionId: "A",
  };
  seedDirectory(null, index);
  const params: Parameters<typeof useRunController>[0] = {
    shell: {
      t: ((key: string) => key) as any,
      lang: "en",
      toast: (value) => toasts.push(value),
      setView: noop,
    },
    session: {
      activeProjectId: null,
      activeSessionId: "A",
      activeBucket: A,
      projects: [],
      sessionIndices: { [NO_REPO_KEY]: index },
      setSessionIndices: noop,
      ensureActiveSession: () => "A",
    },
    preferences: {
      permissionOverrides: {},
      setPermissionOverrides: noop,
      goalOverrides: {},
      setGoalOverrides: noop,
      modelOverrides: { [A]: "codex/gpt-test" },
      setModelOverrides: noop,
      workbenchModelRoute: (bucket) =>
        bucket === A || bucket === B
          ? { key: params.preferences.modelOverrides[bucket] ?? "fixture-native" }
          : { reason: "reselect" },
      externalHandoffPending: false,
    },
    runtime: {
      setBusyForKey: (key, busy) => busyChanges.push([key, busy]),
      runningBucketRef: { current: A },
      engineToBucketRef: { current: new Map() },
      noRepoCwdRef: { current: "/tmp" },
      quickChatSessionsRef: { current: {} },
      queuedInputs: queued ? { [A]: [{ id: "q1", clientMessageId: "m1", text: "先做求职" }] } : {},
      setQueuedInputs: (update) => {
        params.runtime.queuedInputs =
          typeof update === "function" ? update(params.runtime.queuedInputs) : update;
      },
      busy: true,
      busyKeys: new Set([A]),
      steeredIdsRef: { current: new Set() },
      injectedSteerIdsRef: { current: new Set() },
      queuedSeqRef: { current: 0 },
      busySinceRef: { current: new Map() },
      compactingBucketsRef: { current: new Set() },
      setCompactingBuckets: noop,
    },
    transcript: {
      dispatch: (action) => actions.push(action),
      mainChat: { [A]: { messages: [], activeGoal: goal } },
      mainChatRef: { current: { [A]: { messages: [], activeGoal: goal } } },
      dispatchMain: (action) => {
        params.transcript.mainChatRef.current = mainChatReducer(
          params.transcript.mainChatRef.current,
          action,
        );
      },
    },
    approvals: {
      approval: null,
      approvalQueue: [],
      setApprovalQueue: noop,
      setApproval: noop,
      approvalBucketsRef: { current: new Map() },
    },
  };
  const sessions = await connectDesktopSessions({
    rows: () => index.sessions.map(({ id }) => ({ id, updatedAt: 1 })),
    control: async ({ sessionId, action }) => {
      controls.push({ sessionId, ...action });
      return view.answer(action);
    },
  });
  sessions.list();
  if (shown)
    sessions.show([
      user("ask"),
      delta("partial"),
      ...(shown === "finished" ? [done("partial")] : []),
    ]);
  if (turn) void untilTurnEnds(A, turn);
  const hook = await renderHook(() => useRunController(params));
  cleanup = async () => {
    await hook.unmount();
    sessions.dispose();
  };
  const render = () =>
    act(async () => {
      await hook.rerender();
      await hostAnswers();
    });
  await render();
  /** The Session itself says the turn is over. */
  const endTurn = async () => {
    endAcceptedTurn(A);
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    await render();
    await render();
  };
  const local = () =>
    sessions.client
      .localInputs("A", sessions.bridge.unassignedProject)
      .map((row) => [(row.input as { text: string }).text, row.status]);
  return Object.assign(view, {
    hook,
    params,
    sessions,
    controls,
    runs,
    actions,
    toasts,
    busyChanges,
    render,
    endTurn,
    local,
  });
}

test.each([
  ["running", runningGoal],
  ["paused", { ...runningGoal, paused: true }],
  ["none", null],
] as const)(
  "a follow-up is offered once to the running turn and waits for the next one (Goal: %s)",
  async (_goal, goal) => {
    const { render, params, controls, runs } = await mountBusy(goal, { queued: true });
    await render();
    // The Host decides what the offer means to the engine and its Goal.
    expect(controls).toMatchObject([
      { sessionId: "A", kind: "append", expectedRunId: "run-1", inputId: "m1" },
    ]);
    expect(params.runtime.queuedInputs[A]?.map((item) => item.id)).toEqual(["q1"]);
    expect(runs).toEqual([]);
  },
);

// Only a message whose transfer to the Host's queue failed is still held here.
test.each(["parked", "background", "changed", "paused"] as const)(
  "a held Goal answer is bound to its question (%s)",
  async (next) => {
    const goal = { ...runningGoal, openQuestion: "允许测试输入吗？" };
    const { params, render, endTurn, runs } = await mountBusy(goal);
    const key = goalReplyKey(goal, goal.openQuestion)!;
    params.preferences.goalOverrides = { [A]: true };
    params.runtime.queuedInputs = {
      [A]: [
        { id: "q1", clientMessageId: "m1", text: "同意", goalReplyKey: key },
        { id: "q2", clientMessageId: "m2", text: "稍后整理记录" },
      ],
    };
    if (next === "background") {
      params.session.activeBucket = B;
      params.session.activeSessionId = "B";
      params.runtime.busy = false;
    }
    await render();
    expect(runs).toEqual([]);
    showGoal(params, A, {
      ...runningGoal,
      round: 3,
      waitingForUser: next === "changed" ? "允许安装吗？" : goal.openQuestion,
      paused: next === "paused",
    });
    await endTurn();
    expect(params.runtime.queuedInputs[A]?.map((item) => item.text) ?? []).not.toContain("同意");
    const answers = runs.filter(({ text }) => text === "同意");
    if (next === "parked" || next === "background") {
      expect(answers).toMatchObject([
        { sessionId: "A", goalContinuation: { goalId: "g1", revision: 1, questionKey: key } },
      ]);
      expect(answers[0]!.goal).toBeUndefined();
    } else expect(answers).toEqual([]);
  },
);

test.each(["fixture-native", "codex/gpt-test"])(
  "a goal reply inherits its objective and preserves the next-message goal toggle (%s)",
  async (model) => {
    const view = await mountBusy({ ...runningGoal, waitingForUser: "这处可以接受吗？" });
    const { hook, params, runs } = view;
    view.run = async () => ({ ok: true });
    const goalUpdates: unknown[] = [];
    params.preferences.modelOverrides = { [A]: model };
    params.preferences.goalOverrides = { [A]: true };
    params.preferences.setGoalOverrides = (update) => goalUpdates.push(update);
    await view.endTurn();
    await act(async () => {
      await hook.result.current.send("这处可接受", { bucket: A, continueGoal: true });
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.goal).toBeUndefined();
    expect(runs[0]!.disableGoal).toBeUndefined();
    expect(goalUpdates).toEqual([]);

    await act(async () => {
      await hook.result.current.send("普通输入框准备的下一个目标", { bucket: A });
    });
    expect(runs[1]!.goal).toBe("普通输入框准备的下一个目标");
    expect(goalUpdates).toHaveLength(1);
  },
);

test("a goal reply that got no answer leaves the Goal's question shown and is not sent again", async () => {
  const goal = { ...runningGoal, waitingForUser: "这处可以接受吗？", activeMs: 5_000 };
  const view = await mountBusy(goal);
  view.run = async () => {
    throw new Error("cannot start");
  };
  await view.endTurn();
  await act(async () => {
    await view.hook.result.current.send("这处可接受", { bucket: A, continueGoal: true });
    await hostAnswers();
  });
  // The question is the Host's until the Goal control read says otherwise.
  const current = view.params.transcript.mainChatRef.current[A]!.activeGoal!;
  expect(current.waitingForUser).toBe(goal.waitingForUser);
  expect(current.activeMs).toBe(5_000);
  expect(view.local()).toEqual([["这处可接受", "unknown"]]);
  expect(view.runs).toHaveLength(1);
});

test("a confirmed Stop warns when its marker was not saved and leaves busy to the Session", async () => {
  const view = await mountBusy(runningGoal);
  const message = "已停止，停止标记尚未保存。重启前请检查存储空间和写入权限。";
  view.answer = () => ({
    kind: "completed",
    value: { ok: true, stopped: true, stopSaved: false, message },
  });
  await act(async () => {
    view.hook.result.current.stop();
    await hostAnswers();
  });
  expect(view.controls).toEqual([{ sessionId: "A", kind: "stop", expectedRunId: "run-1" }]);
  expect(view.busyChanges).toEqual([]);
  expect(view.toasts).toMatchObject([{ variant: "error", message }]);
});

test.each(["lost", "unknown", "not-stopped", "invalid"] as const)(
  "Stop keeps the launch live when cancellation is unconfirmed (%s)",
  async (failure) => {
    const view = await mountBusy(runningGoal);
    const { hook, params, controls } = view;
    const startedAt = Date.now() - 4000;
    params.runtime.busySinceRef.current.set(A, startedAt);
    const reply = Promise.withResolvers<SessionControlResult>();
    view.answer = () => reply.promise;
    await act(async () => {
      hook.result.current.stop();
      hook.result.current.stop();
      await flushMicrotasks();
      if (failure === "lost") reply.reject(new Error("connection closed"));
      else if (failure === "unknown") reply.resolve({ kind: "unknown" });
      else if (failure === "not-stopped")
        reply.resolve({ kind: "completed", value: { ok: true, stopped: false } });
      else reply.resolve({ kind: "completed", value: {} });
      await hostAnswers();
    });
    expect(controls).toHaveLength(1);
    expect(view.busyChanges).toEqual([]);
    expect(view.actions).toEqual([]);
    expect(params.runtime.runningBucketRef.current).toBe(A);
    expect(params.runtime.busySinceRef.current.get(A)).toBe(startedAt);
    expect(view.toasts).toMatchObject([{ variant: "error" }]);
    // The person may press it again; nothing repeats it for them.
    view.answer = () => STOPPED;
    await act(async () => {
      hook.result.current.stop();
      await hostAnswers();
    });
    expect(controls).toHaveLength(2);
    expect(view.toasts).toHaveLength(1);
    // The main chat shows the Host's interrupted turn; nothing is folded locally.
    expect(view.actions).toEqual([]);
  },
);

test("Stop reaches the Session it was pressed for after switching away", async () => {
  const view = await mountBusy(runningGoal);
  const { hook, params } = view;
  const reply = Promise.withResolvers<SessionControlResult>();
  view.answer = () => reply.promise;
  // A provider's own thread id is never used to address a Session.
  params.session.sessionIndices[NO_REPO_KEY]!.sessions[0]!.engineSessionId = "provider-thread";
  await act(async () => {
    hook.result.current.stop();
    params.session.activeBucket = B;
    params.session.activeSessionId = "B";
    params.runtime.runningBucketRef.current = B;
    await hook.rerender();
    reply.resolve(STOPPED as never);
    await hostAnswers();
  });
  expect(view.controls).toEqual([{ sessionId: "A", kind: "stop", expectedRunId: "run-1" }]);
  expect(params.runtime.runningBucketRef.current).toBe(B);
  expect(view.busyChanges).toEqual([]);
  expect(view.toasts).toEqual([]);
});

test("interrupt-and-send without a known turn keeps the message and stops nothing", async () => {
  const view = await mountBusy(runningGoal, { turn: null });
  await act(async () => {
    view.hook.result.current.forceSend("keep this draft");
    await flushMicrotasks();
  });
  expect(view.controls).toEqual([]);
  expect(view.runs).toEqual([]);
  expect(view.toasts).toContainEqual({ message: "misc.app.stopUnconfirmed", variant: "error" });
  await view.render();
  const kept = [
    ...(view.params.runtime.queuedInputs[A] ?? []),
    ...view.hook.result.current.heldRecoveryInputs,
  ];
  expect(kept.map((item) => item.text)).toEqual(["keep this draft"]);
});

test.each(["fixture-native", "codex/gpt-test"])(
  "a live turn keeps its identity across a model and tab change (%s)",
  async (model) => {
    const view = await mountBusy(null);
    const { hook, params, runs, controls } = view;
    params.runtime.setBusyForKey = (bucket, active) => {
      const starts = params.runtime.busySinceRef.current;
      if (active) starts.set(bucket, 123);
      else starts.delete(bucket);
    };
    for (const row of params.session.sessionIndices[NO_REPO_KEY]!.sessions)
      row.engineSessionId = `provider-${row.id}`;
    params.preferences.modelOverrides = { [A]: model };
    await view.endTurn();
    view.run = async () => ({ ok: true, accepted: true, turnId: "run-2" });
    await act(async () => {
      void hook.result.current.send("first");
      await hostAnswers();
    });
    expect(runs).toMatchObject([{ text: "first", sessionId: "A" }]);

    params.preferences.modelOverrides = { [A]: "other-model" };
    params.session.activeBucket = B;
    params.session.activeSessionId = "B";
    params.runtime.runningBucketRef.current = B;
    params.runtime.busyKeys = new Set([A, B]);
    await hook.rerender();
    expect(hook.result.current.resolveEngineSessionIdForBucket(B)).toBe("B");
    expect(hook.result.current.resolveEngineSessionIdForBucket(A)).toBe("A");
    await act(async () => {
      hook.result.current.stop(A);
      await hostAnswers();
    });
    expect(controls).toEqual([{ sessionId: "A", kind: "stop", expectedRunId: "run-2" }]);
  },
);

test.each([
  ["running", { expectedRunId: "run-shown" }],
  ["finished", undefined],
] as const)("Stop names the run on screen (%s)", async (state, expected) => {
  const view = await mountBusy(null, { turn: null, shown: state });
  const { client } = view.sessions;
  await act(async () => {
    await client.open("A");
  });
  expect(client.current?.state.turns.at(-1)?.turnId).toBe("run-shown");
  const refresh = spyOn(client.current!, "refresh");
  try {
    await act(async () => {
      view.hook.result.current.stop();
      await hostAnswers();
    });
    expect(view.controls).toEqual(expected ? [{ sessionId: "A", kind: "stop", ...expected }] : []);
    // An already finished turn must refresh, never cancel the following turn.
    if (!expected) expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    refresh.mockRestore();
  }
});

test("an offer whose outcome is unknown is kept as unconfirmed and never sent again by itself", async () => {
  const view = await mountBusy(null);
  const { hook, params, runs } = view;
  view.answer = () => Promise.reject(new Error("connection closed"));
  const text = "also check the title";
  params.runtime.queuedInputs = { [A]: [{ id: "q1", clientMessageId: "m1", text }] };
  await view.render();
  await view.render();
  expect(view.controls.map(({ kind }) => kind)).toEqual(["append"]);
  expect(params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", unconfirmed: true }]);
  await view.endTurn();
  expect(view.controls).toHaveLength(1);
  expect(runs).toEqual([]);
  expect(params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", unconfirmed: true }]);

  // The user decides, and the message keeps its identity so the Host can drop a repeat.
  await act(async () => hook.result.current.resendUnconfirmedInput("q1"));
  await view.render();
  expect(runs).toMatchObject([{ text, clientMessageId: "m1" }]);
});

test("a message the ended turn did not give back stays unconfirmed without holding up later ones", async () => {
  const view = await mountBusy(null);
  const { hook, params, runs, controls } = view;
  view.answer = (action) =>
    action.kind === "append"
      ? { kind: action.id === "q1" ? "pending" : "queued", turnId: action.expectedRunId }
      : { kind: "completed", value: { ok: true, removed: false } };
  params.runtime.queuedInputs = {
    [A]: [
      { id: "q1", clientMessageId: "m1", text: "first" },
      { id: "q2", clientMessageId: "m2", text: "second" },
    ],
  };
  await view.render();
  await view.endTurn();
  await view.render();
  expect(controls.map(({ kind }) => kind)).toEqual(["append", "append", "withdraw"]);
  expect(runs.map((run) => run.text)).toEqual(["second"]);
  expect(params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", unconfirmed: true }]);
  // Nothing is left in the turn to take back, so the entry can simply be dismissed.
  await act(async () => hook.result.current.removeActiveQueuedInput("q1"));
  expect(params.runtime.queuedInputs[A] ?? []).toEqual([]);
});
