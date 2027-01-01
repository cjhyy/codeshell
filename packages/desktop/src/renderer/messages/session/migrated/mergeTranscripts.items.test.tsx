// Scenarios of the old automation/mergeTranscripts.test.ts (merging a disk
// fold with a localStorage / live fold by content signatures) moved to the v3
// read path: one Host journal, id-keyed items, reopen = open/changes. Mapping:
// docs/todo/session-v2-step6-test-migration/mergeTranscripts.test.md
import { expect, test } from "bun:test";
import {
  delta,
  done,
  project,
  result,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { content, mount, turnOf } from "../../../test-utils/v3Host.fixture";

const itemsOf = (frames: Frame[]) => project(frames).open.turns.flatMap((t) => t.items ?? []);
const briefing = turnOf(
  [user("汇总新闻", "auto"), delta("今日简报：……"), done("今日简报：……")],
  "auto",
);
const followUp = turnOf(
  [user("为什么没输出", "manual"), delta("我刚才误解成……"), done("我刚才误解成……")],
  "manual",
);

test("an automation turn and a manual follow-up each show once, in order, across repeated delivery and reopen", async () => {
  const f = await mount({ s: briefing });
  await f.act(() => f.append("s", followUp));
  // The live copy is delivered again, then the view reconciles after switching back.
  for (const item of itemsOf([...briefing, ...followUp]))
    await f.act(() => f.send("s", "session-v2/item/completed", { item }));
  await f.select("s");
  const text = f.text();
  const order = ["汇总新闻", "今日简报：……", "为什么没输出", "我刚才误解成……"].map((s) =>
    text.indexOf(s),
  );
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  for (const s of ["汇总新闻", "今日简报：……", "为什么没输出", "我刚才误解成……"])
    expect(f.times(s)).toBe(1);
  expect(f.find("data-turn-id")).toHaveLength(2);
});

test("the same request repeated in two turns stays two turns with their own replies", async () => {
  const f = await mount({
    s: [
      ...turnOf([user("继续", "first"), delta("正在处理。"), done("正在处理。")], "first"),
      ...turnOf([user("继续", "second"), delta("正在处理。"), done("正在处理。")], "second"),
    ],
  });
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(f.times("继续")).toBe(2);
  expect(f.times("正在处理。")).toBe(2);
});

const goal = (round: number, extra: object = {}): Frame => ({
  type: "goal_progress",
  goalId: "g",
  revision: 1,
  status: "not_met",
  round,
  ...extra,
});
const diff: Frame = {
  type: "turn_diff",
  turnId: "run",
  cwd: "workspace",
  complete: true,
  omissions: [],
  files: [{ path: "a.ts", status: "modified", added: 3, removed: 1, diff: "" }],
};

test("files, compaction and goal rows do not accumulate across reopen; distinct rounds and waits stay", async () => {
  const frames: Frame[] = [
    user("改一下 a.ts"),
    { type: "context_compact", strategy: "summary", before: 1000, after: 200 },
    goal(1, { gaps: "缺测试" }),
    goal(2, { gaps: "缺类型" }),
    goal(1, { waiting: { sinceMs: 1_000 } }),
    goal(1, { waiting: { sinceMs: 5_000 } }),
    diff,
    delta("done"),
    done("done"),
  ];
  const f = await mount({ s: frames });
  const counts = () => ({
    compaction: f.find("data-item-type", "contextCompaction").length,
    goals: f.find("data-item-type", "goal").length,
    files: f.find("data-item-type", "fileChange").filter((n) => content(n).includes("本轮改动"))
      .length,
  });
  const first = counts();
  expect(first).toEqual({ compaction: 1, goals: 4, files: 1 });
  for (let reopen = 0; reopen < 3; reopen++) {
    for (const item of itemsOf(frames))
      await f.act(() => f.send("s", "session-v2/item/completed", { item }));
    await f.select("s");
    expect(counts()).toEqual(first);
  }
  for (const gap of ["缺测试", "缺类型"]) expect(f.times(gap)).toBe(1);
});

test("a tool whose arguments change keeps one row with the latest arguments", async () => {
  const start = (args: object): Frame => ({
    type: "tool_use_start",
    toolCall: {
      id: "call_h5XLA",
      toolName: "UpdateAutomationMemory",
      presentation: "toolCall",
      args,
    },
  });
  const f = await mount({ s: [user("记一下"), start({})] });
  await f.click("data-process");
  const settled = [user("记一下"), start({ note: "final args" }), result("call_h5XLA", "saved")];
  for (const item of itemsOf(settled).filter((i) => i.type !== "userMessage"))
    await f.act(() => f.send("s", "session-v2/item/completed", { item }));
  expect(f.find("data-item-id", "call_h5XLA")).toHaveLength(1);
});
