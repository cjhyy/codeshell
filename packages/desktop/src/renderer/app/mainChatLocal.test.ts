import { expect, test } from "bun:test";
import { mainChatReducer, type MainChatAction, type MainChatLocalMap } from "./mainChatLocal";
import type { ActiveGoal } from "../messageTypes";

const bucket = "project::session";
const question = {
  type: "ask_user" as const,
  bucket,
  requestId: "pending-question",
  engineSessionId: "session",
  question: "Which check should run?",
  options: [{ label: "Read only", description: "Inspect without writing" }],
};
const goal: ActiveGoal = {
  goalId: "g",
  objective: "ship",
  revision: 2,
  round: 1,
  paused: false,
  waitingForUser: "which?",
};
const run = (...actions: MainChatAction[]) => actions.reduce<MainChatLocalMap>(mainChatReducer, {});

test("a replayed pending question keeps one card and never reopens its answer", () => {
  const map = run(
    question,
    { type: "ask_user_answered", bucket, requestId: question.requestId, answer: "Read only" },
    question,
    { ...question, question: "Stale question" },
  );
  expect(map[bucket]?.messages).toHaveLength(1);
  expect(map[bucket]?.messages[0]).toMatchObject({
    kind: "ask_user",
    requestId: question.requestId,
    answer: "Read only",
  });
});

test("a question withdrawn from this window reopens when it is listed again", () => {
  const withdraw = {
    type: "ask_user_answered" as const,
    bucket,
    requestId: question.requestId,
    answer: "Cancelled",
    withdrawn: true as const,
  };
  const closed = run(question, withdraw)[bucket]!.messages[0]!;
  expect(closed).toMatchObject({ answer: "Cancelled" });
  const [open, ...rest] = run(question, withdraw, question)[bucket]!.messages;
  expect(rest).toEqual([]);
  expect(open).not.toHaveProperty("answer");
  expect(open).not.toHaveProperty("withdrawn");
});

test("a republished question moves only its deadline", () => {
  const map = run(question, { ...question, expiresAt: 5 });
  expect(map[bucket]?.messages).toEqual([expect.objectContaining({ expiresAt: 5 })]);
  expect(run(question, question)[bucket]?.messages).toHaveLength(1);
});

test("a Goal read replaces the question fields only for the Goal it was asked about", () => {
  const seeded = run({ type: "goal_status", bucket, goal });
  expect(seeded[bucket]?.activeGoal?.waitingForUser).toBe("which?");
  const answered = mainChatReducer(seeded, {
    type: "goal_status",
    bucket,
    goal: { ...goal, waitingForUser: undefined },
  });
  expect(answered[bucket]?.activeGoal?.waitingForUser).toBeUndefined();
  // An answer fenced on an older revision cannot replace the current Goal.
  const stale = mainChatReducer(seeded, {
    type: "goal_reconcile",
    bucket,
    expected: { goalId: "g", revision: 1 },
    goal: null,
  });
  expect(stale).toBe(seeded);
});

test("goal updates from an older revision are ignored; pause stops the clock", () => {
  const seeded = run({ type: "goal_status", bucket, goal });
  const older = mainChatReducer(seeded, {
    type: "goal_updated",
    bucket,
    goalId: "g",
    revision: 1,
    objective: "old",
    paused: false,
  });
  expect(older).toBe(seeded);
  const paused = mainChatReducer(seeded, {
    type: "goal_updated",
    bucket,
    goalId: "g",
    revision: 3,
    objective: "ship",
    paused: true,
  });
  expect(paused[bucket]?.activeGoal).toMatchObject({ revision: 3, paused: true });
  expect(
    mainChatReducer(paused, { type: "goal_cleared", bucket, goalId: "g", revision: 3 })[bucket]
      ?.activeGoal,
  ).toBeNull();
});

test("forget drops the conversation and is a no-op for an unknown one", () => {
  const map = run(question);
  expect(mainChatReducer(map, { type: "forget", bucket: "other" })).toBe(map);
  expect(mainChatReducer(map, { type: "forget", bucket })).toEqual({});
});

test("a failed optimistic edit rolls back only while no newer edit superseded it", () => {
  const seeded = run({ type: "goal_status", bucket, goal });
  const edited = mainChatReducer(seeded, {
    type: "goal_updated",
    bucket,
    goalId: "g",
    revision: 3,
    objective: "edited",
    paused: false,
  });
  const rollback = {
    type: "goal_reconcile" as const,
    bucket,
    expected: { goalId: "g", revision: 3 },
    goal,
  };
  expect(mainChatReducer(edited, rollback)[bucket]?.activeGoal).toMatchObject({
    objective: "ship",
    revision: 2,
  });
  const newer = mainChatReducer(edited, {
    type: "goal_updated",
    bucket,
    goalId: "g",
    revision: 4,
    objective: "newer",
    paused: false,
  });
  expect(mainChatReducer(newer, rollback)).toBe(newer);
  // A delete that failed restores the Goal only while nothing else appeared.
  const deleted = mainChatReducer(seeded, {
    type: "goal_cleared",
    bucket,
    goalId: "g",
    revision: 2,
  });
  const restore = { type: "goal_reconcile" as const, bucket, expected: null, goal };
  expect(mainChatReducer(deleted, restore)[bucket]?.activeGoal).toMatchObject({ goalId: "g" });
  const replaced = mainChatReducer(deleted, {
    type: "goal_status",
    bucket,
    goal: { ...goal, goalId: "h" },
  });
  expect(mainChatReducer(replaced, restore)).toBe(replaced);
});

test("同一批到达的状态按订阅顺序应用，迟到的旧修订无法覆盖", () => {
  const current = run(
    { type: "goal_status", bucket, goal },
    { type: "goal_status", bucket, goal: { ...goal, revision: 3 } },
    { type: "goal_status", bucket, goal },
  );
  expect(current[bucket]?.activeGoal?.revision).toBe(3);
  expect(
    mainChatReducer(current, { type: "goal_status", bucket, goal: null })[bucket]?.activeGoal,
  ).toBeNull();
});
