import { afterEach, expect, test } from "bun:test";
import { project, type Frame } from "../../../../../scripts/session-items-fixture";
import { bucketKey } from "../../../transcripts";
import {
  cleanupWorkbench,
  mount as openWorkbench,
  A,
  B,
  project_,
  cachedA,
  cachedB,
  streaming,
  completed,
  props,
  content,
  all,
} from "../../../test-utils/workbenchGoal.fixture";
afterEach(cleanupWorkbench);
const mount = (frames: Frame[]) => openWorkbench(frames, false);
const goalFrame = (fields: Record<string, unknown>, type = "goal_set"): Frame =>
  ({ type, ...fields }) as Frame;

const goalItems = (node: any) =>
  all(node).filter((el) => props(el)["data-item-type"] === "goal").length;

// old 11.1 "a successful empty Goal read clears the cached Goal bar after the feed opens" (DIFFERS)
test("11.1 no Goal bar before the first read; an empty read keeps it absent while the chat keeps its Goal history", async () => {
  const h = await mount([
    ...streaming(),
    goalFrame(cachedA),
    goalFrame({ goalId: cachedA.goalId, revision: 8 }, "goal_cleared"),
  ]);
  expect(h.subscribes()).toEqual([A]);
  expect(content(h.node)).toContain("Owned transcript s");
  // Observed: without the persisted projection nothing is shown until the read returns.
  expect(h.bar()).toBeNull();
  expect(goalItems(h.node)).toBe(2);
  await h.sendStatus(null);
  expect(h.bar()).toBeNull();
  expect(h.goal()).toBeNull();
  expect(content(h.node)).toContain("Owned transcript s");
  expect(h.client.current?.state.incarnation).toBe("stream");
});

test("11.2 只有当前状态恢复暂停控制，翻历史不会重建旧 Goal", async () => {
  const h = await mount([...completed(), goalFrame(cachedA)]);
  expect(h.bar()).toBeNull();
  await h.sendStatus(cachedA);
  expect(h.bar()?.text).toContain(cachedA.objective);
  expect(await h.togglePause()).toBe(false);
  await h.sendStatus(null);
  expect(h.bar()).toBeNull();
  expect(goalItems(h.node)).toBe(1);
});
for (const same of [false, true])
  for (const oldFirst of [false, true]) {
    test("11.3–6 新流保留最新 Goal 和修订 " + same + " " + oldFirst, async () => {
      const h = await mount([...streaming(), goalFrame(cachedA)]);
      await h.sendStatus(cachedA);
      const old = h.subscription();
      await h.cut();
      const newer = {
        ...cachedA,
        goalId: same ? cachedA.goalId : "new-goal",
        revision: same ? 8 : 1,
        paused: false,
        objective: "After restart",
      };
      await h.reconnect({ frames: [...streaming(), goalFrame(newer)], incarnation: "replaced" });
      if (oldFirst) await h.sendStatus(null, A, old);
      await h.sendStatus(newer);
      if (!oldFirst) await h.sendStatus(cachedA, A, old);
      expect(h.goal()).toMatchObject(newer);
      expect(h.bar()?.text).toContain(newer.objective);
      expect(await h.togglePause()).toBe(true);
      expect(goalItems(h.node)).toBe(1);
      expect(h.subscribes()).toEqual([A, A]);
    });
  }
for (const offline of [false, true])
  test("11.7 切换会话只接受当前会话状态 " + offline, async () => {
    const h = await mount(streaming());
    const old = h.subscription();
    if (offline) await h.cut();
    await h.select(B);
    if (offline) await h.reconnect();
    await h.sendStatus(cachedA, A, old);
    expect(h.bar()).toBeNull();
    await h.sendStatus(cachedB);
    expect(h.bar()?.text).toContain(cachedB.objective);
    expect(h.subscribes()).toEqual([A, B]);
  });
for (const frames of [streaming, completed])
  test("11.8–9 重连时缺少状态保持原值，过期通知无效，明确空值才清除 " + frames.name, async () => {
    const h = await mount(frames());
    await h.sendStatus(cachedA);
    const first = h.subscription();
    await h.cut();
    await h.reconnect();
    await h.sendStatus(undefined);
    expect(h.goal()).toMatchObject(cachedA);
    const second = h.subscription();
    await h.cut();
    await h.reconnect();
    await h.sendStatus(null, A, first);
    await h.sendStatus(null, A, second);
    expect(h.goal()).toMatchObject(cachedA);
    for (let i = 0; i < 3; i++) await h.sendStatus(null);
    expect(h.bar()).toBeNull();
    expect(h.subscribes()).toEqual([A, A, A]);
    expect(h.errors).toEqual([]);
  });
test("撤权后旧订阅的 Goal 无法重新显示", async () => {
  const h = await mount(streaming());
  await h.notify("session-v2/session/unsubscribed", { sessionId: A, reason: "revoked" });
  await h.sendStatus(cachedA);
  expect(h.bar()).toBeNull();
});
test("a Goal read pending across a live completion cannot make the Session busy again", async () => {
  const h = await mount(streaming());
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), true]);
  const turn = project(completed()).open.turns[0]!;
  const { items, ...row } = turn;
  for (const item of items!) await h.notify("session-v2/item/completed", { item });
  await h.notify("session-v2/turn/completed", { turn: row });
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), false]);
  const marks = h.busy.length;
  await h.sendStatus(cachedA);
  await h.settle();
  expect(h.busy).toHaveLength(marks);
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), false]);
});

// The Goal record itself (not the bar) is the Host's folded item: the
// control state the workbench can rely on without any read.
test("the Session's own Goal rows follow the Host: newest identity, revision and pause", async () => {
  const h = await mount([
    ...streaming(),
    goalFrame(cachedA),
    goalFrame({ ...cachedA, revision: 8, paused: false }, "goal_updated"),
  ]);
  const goals = h.client.current!.state.items.filter(
    (i) => i.type === "goal" && !i.parentItemId,
  ) as any[];
  expect(goals.at(-1)).toMatchObject({
    goalId: cachedA.goalId,
    revision: 8,
    event: "updated",
    objective: { text: cachedA.objective },
    paused: false,
  });
  expect(goalItems(h.node)).toBe(2);
});

// AppQuickChat "restores busy when the remount snapshot contains an unfinished turn" and the
// other snapshot busy cases (see App-main-chat.test.md): busy now follows the Host's turn.
test("opening a Session whose last turn is still in progress marks it busy", async () => {
  const h = await mount(streaming());
  expect(h.busy).toContainEqual([bucketKey(project_, A), true]);
});

test("opening a Session whose last turn completed never marks it busy", async () => {
  const h = await mount(completed());
  expect(h.busy.filter(([, value]) => value)).toEqual([]);
});
