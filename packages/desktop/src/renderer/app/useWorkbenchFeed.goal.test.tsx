import { afterEach, expect, test } from "bun:test";
import { bucketKey } from "../transcripts";
import { endAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import {
  cleanupWorkbench,
  mount,
  A,
  B,
  cachedA,
  cachedB,
  streaming,
  completed,
} from "../test-utils/workbenchGoal.fixture";
afterEach(cleanupWorkbench);
// 11.1
test("11.1 an authoritative empty status clears the cached Goal", async () => {
  const h = await mount(completed());
  expect(h.bar()).not.toBeNull();
  await h.sendStatus(null);
  expect(h.goal()).toBeNull();
  expect(h.bar()).toBeNull();
});
test("11.2 paused status keeps the Goal identity, clock and control", async () => {
  const h = await mount(streaming());
  await h.sendStatus({ ...cachedA, progress: { rounds: 3, activeMs: 30 } });
  expect(h.goal()).toMatchObject({ ...cachedA, round: 3 });
  expect(h.bar()?.text).toContain(cachedA.objective);
  expect(await h.togglePause()).toBe(false);
});
for (const goalId of [cachedA.goalId, "another"])
  test("11.3–4 ordered Goal updates supersede a stale subscription " + goalId, async () => {
    const h = await mount(streaming());
    const old = h.subscription();
    await h.cut();
    await h.reconnect();
    const newer = { ...cachedA, goalId, revision: 8, objective: "Updated", paused: false };
    await h.sendStatus(newer);
    await h.sendStatus(null, A, old);
    expect(h.goal()).toMatchObject(newer);
    expect(await h.togglePause()).toBe(true);
  });
for (const frames of [streaming, completed]) {
  for (const oldFirst of [false, true])
    test(
      "11.5–6 reconnect and stream replacement fence old Goal status " +
        frames.name +
        " " +
        oldFirst,
      async () => {
        const h = await mount(frames());
        const old = h.subscription();
        await h.cut();
        await h.reconnect({ frames: frames(), incarnation: "new-stream" });
        if (oldFirst) await h.sendStatus(null, A, old);
        const current = { ...cachedA, objective: "New epoch" };
        await h.sendStatus(current);
        if (!oldFirst) await h.sendStatus(null, A, old);
        expect(h.goal()).toMatchObject(current);
        expect(h.subscribes()).toEqual([A, A]);
        await h.cut();
        await h.reconnect();
        await h.sendStatus(null);
        expect(h.bar()).toBeNull();
      },
    );
}
for (const offline of [false, true])
  test("11.7 selecting B fences A's late update " + offline, async () => {
    const h = await mount(streaming());
    const old = h.subscription();
    if (offline) await h.cut();
    await h.select(B);
    if (offline) await h.reconnect();
    await h.sendStatus(null, A, old);
    expect(h.goal(B)).toMatchObject(cachedB);
    await h.sendStatus(null, B);
    expect(h.goal(B)).toBeNull();
    expect(h.subscribes()).toEqual([A, B]);
  });
test("11.8–9 absent status preserves the last verified Goal, revocation retires the subscription", async () => {
  const h = await mount(streaming());
  await h.sendStatus(undefined);
  expect(h.goal()).toMatchObject(cachedA);
  await h.notify("session-v2/session/unsubscribed", { sessionId: A, reason: "revoked" });
  await h.settle();
  await h.sendStatus(null);
  expect(h.goal()).toMatchObject(cachedA);
});
test("duplicate statuses keep one subscription and a parked question clears on resume", async () => {
  const h = await mount(streaming());
  for (let i = 0; i < 4; i++)
    await h.sendStatus({ ...cachedA, paused: false, waitingForUser: "Decide" });
  expect(h.goal()?.waitingForUser).toBe("Decide");
  expect(h.subscribes()).toEqual([A]);
  await h.sendStatus({ ...cachedA, paused: false });
  expect(h.goal()?.waitingForUser).toBeUndefined();
  expect(h.errors).toEqual([]);
});

test("提问停靠区必须同时有当前会话的条目、待答请求和匹配的命令", async () => {
  const { tool, user } = await import("../../../scripts/session-items-fixture");
  const h = await mount([user("ask"), tool("q", "question", { question: "Which?" })]);
  const row = h.client.current!.state.items.find((item) => item.type === "question")!;
  const card = {
    kind: "ask_user" as const,
    id: "card",
    engineSessionId: A,
    requestId: "same",
    question: "Which?",
    toolCallId: "q",
    multiSelect: false,
  };
  const read = () =>
    h.feed().questions([{ ...card, engineSessionId: B }, { ...card, toolCallId: "other" }, card]);
  expect(read()).toEqual([]);
  const pending = {
    questions: [{ itemId: row.itemId, turnId: row.turnId, requestId: card.requestId }],
    approvals: [],
  };
  await h.notify("session-v2/session/status", {
    status: { sessionId: A, runState: "waiting", pending },
  });
  expect(read()).toEqual([card]);
  expect(h.feed().actionable("question", card.requestId)).toBe(true);
  await h.sendStatus(undefined);
  expect(read()).toEqual([]);
  expect(h.feed().actionable("question", card.requestId)).toBe(false);
});

test("当前轮等待输出显示思考提示，正文流式输出或结束时隐藏", async () => {
  const { user } = await import("../../../scripts/session-items-fixture");
  const h = await mount([user("first")]);
  expect(h.feed().overview?.showActivity).toBe(true);
  await h.notify("session-v2/session/status", {
    status: { sessionId: A, runState: "waiting", pending: { questions: [], approvals: [] } },
  });
  expect(h.feed().overview?.showActivity).toBe(false);
});
for (const frames of [streaming, completed])
  test("正文期间不重复显示思考提示 " + frames.name, async () => {
    const h = await mount(frames());
    expect(h.feed().overview?.showActivity).toBe(false);
  });
test("顶栏与活动提示按当前轮的工具条目和任务列表更新", async () => {
  const { user, tool } = await import("../../../scripts/session-items-fixture");
  const h = await mount([
    user("check"),
    { type: "task_update", tasks: [{ id: "one", subject: "Task", status: "pending" }] },
    tool("read", "fileRead", { file_path: "/tmp/example.ts" }),
  ]);
  const overview = h.feed().overview;
  expect(overview?.activity).toMatchObject({
    toolInFlight: true,
    toolCount: 1,
    lastToolName: "sample",
    lastTool: { argsLive: { file_path: "/tmp/example.ts" } },
  });
  expect(overview?.showActivity).toBe(true);
  expect(overview?.tasks?.tasks[0]?.subject).toBe("Task");
});

test("a turn that was already over when its input was accepted releases the conversation", async () => {
  const h = await mount(completed());
  const turnId = h.client.current!.state.turns.at(-1)!.turnId;
  const bucket = bucketKey("p", A);
  void untilTurnEnds(bucket, "another-turn");
  await h.sendStatus({ ...cachedA, revision: 8 });
  expect(h.busy).toEqual([]);
  void untilTurnEnds(bucket, turnId);
  await h.sendStatus({ ...cachedA, revision: 9 });
  expect(h.busy).toEqual([[bucket, false]]);
  endAcceptedTurn(bucket);
});

test("a Goal whose last turn was cut off asks once to continue; every other state leaves it alone", async () => {
  const { user, done } = await import("../../../scripts/session-items-fixture");
  const cut = () => [user("go"), done("", { reason: "aborted_streaming" })];
  const active = { ...cachedA, goalId: "cut-goal", paused: false };
  const h = await mount(cut());
  await h.sendStatus(active);
  await h.sendStatus({ ...active, revision: active.revision + 1 });
  expect(h.interrupted).toEqual([{ sessionId: A, goalId: "cut-goal", revision: active.revision }]);
  cleanupWorkbench();
  // Its last turn ended normally: it was parked on background work the exit took away.
  const parked = await mount(completed());
  await parked.sendStatus({ ...active, goalId: "parked-goal", interrupted: true });
  expect(parked.interrupted).toEqual([
    { sessionId: A, goalId: "parked-goal", revision: active.revision },
  ]);
  cleanupWorkbench();
  for (const [frames, goal] of [
    [cut, { ...active, goalId: "paused", paused: true, pauseReason: "user_stop" }],
    [cut, { ...active, goalId: "asking", waitingForUser: "Which?" }],
    [
      cut,
      {
        ...active,
        goalId: "background",
        progress: { rounds: 1, activeMs: 1, runningSinceMs: 1 },
      },
    ],
    [completed, { ...active, goalId: "completed" }],
  ] as const) {
    const other = await mount(frames());
    await other.sendStatus(goal);
    expect(other.goal()?.goalId).toBe(goal.goalId);
    expect(other.interrupted).toEqual([]);
    cleanupWorkbench();
  }
});
