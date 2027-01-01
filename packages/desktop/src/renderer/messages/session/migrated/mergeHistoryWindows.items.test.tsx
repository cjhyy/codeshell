// Scenarios of the old app/mergeHistoryWindows.test.ts (merging a saved
// renderer cache window with the canonical disk window) moved to the v3 read
// path: one Host journal, folded by the real core fold, read through
// SessionClient and rendered by SessionMessages. Mapping:
// docs/todo/session-v2-step6-test-migration/mergeHistoryWindows.test.md
import { expect, test } from "bun:test";
import { delta, done, result, tool, user } from "../../../../../scripts/session-items-fixture";
import { content, mount, props, turnOf } from "../../../test-utils/v3Host.fixture";

const turnText = (f: Awaited<ReturnType<typeof mount>>, runId: string) =>
  content(f.find("data-turn-id", runId)[0]);
const statuses = (f: Awaited<ReturnType<typeof mount>>) =>
  f.find("data-turn-id").map((n) => [props(n)["data-turn-id"], props(n)["data-turn-status"]]);

const interrupted = [
  ...turnOf(
    [
      user("Old request", "old"),
      delta("Partial old answer"),
      done("", { reason: "aborted_streaming", durationMs: 1_000 }),
    ],
    "old",
  ),
  ...turnOf(
    [user("Next request", "next"), delta("Final next answer"), done("Final next answer")],
    "next",
  ),
];

test("an interrupted reply stays in its own turn after a later turn and after reopening", async () => {
  for (let restart = 0; restart < 2; restart++) {
    const f = await mount({ s: interrupted });
    expect(statuses(f)).toEqual([
      ["old", "interrupted"],
      ["next", "completed"],
    ]);
    expect(turnText(f, "old")).toContain("Partial old answer");
    expect(turnText(f, "old")).not.toContain("Final next answer");
    expect(f.times("Partial old answer")).toBe(1);
    expect(f.times("Final next answer")).toBe(1);
    // The terminal row carries the turn's own measured duration.
    expect(content(f.find("data-terminal", "interrupted")[0])).toContain("1s");
  }
});

test("identical replies in separate turns stay separate", async () => {
  const frames = ["one", "two", "three"].flatMap((id) =>
    turnOf([user("Continue", id), delta("Same reply"), done("Same reply")], id),
  );
  const f = await mount({ s: frames });
  expect(statuses(f).map(([id]) => id)).toEqual(["one", "two", "three"]);
  for (const id of ["one", "two", "three"]) expect(turnText(f, id)).toContain("Same reply");
  expect(f.times("Same reply")).toBe(3);
});

test("a final answer replaces the streamed partial; no partial is revived", async () => {
  const f = await mount({
    s: [
      user("Question", "one"),
      delta("Complete"),
      done("Complete canonical answer"),
      ...turnOf([user("Second", "two")], "two"),
    ],
  });
  expect(f.times("Complete canonical answer")).toBe(1);
  expect(f.times("Complete")).toBe(1);
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(1);
});

test("a stopped turn keeps every text in place, with the steps between them folded", async () => {
  const f = await mount({
    s: [
      user("Read it", "one"),
      delta("Working"),
      tool("shared-call", "fileRead", { path: "a" }),
      result("shared-call", "contents"),
      delta("Tool finished"),
      done("", { reason: "aborted_tools" }),
      ...turnOf([user("Next", "two"), delta("final"), done("final")], "two"),
    ],
  });
  expect(turnText(f, "run")).toMatch(/Working.*读取 1 次.*Tool finished/s);
  expect(turnText(f, "run")).toContain("Tool finished");
  await f.click("data-process", "run");
  const turn = turnText(f, "run");
  const order = ["Read it", "Working", "Tool finished", "已停止"].map((s) => turn.indexOf(s));
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(f.find("data-item-id", "shared-call")).toHaveLength(1);
  expect(turnText(f, "two")).not.toContain("已停止");
});

test("DIFFERS: turns before a compaction stay visible; the compaction is its own row", async () => {
  const f = await mount({
    s: [
      ...turnOf(
        [user("one", "one"), delta("compacted-old-answer"), done("compacted-old-answer")],
        "one",
      ),
      ...turnOf(
        [
          user("two", "two"),
          { type: "context_compact", strategy: "compacted", before: 200, after: 100 },
          delta("final"),
          done("final"),
        ],
        "two",
      ),
    ],
  });
  // Old: the canonical window had no pre-compaction reply, and the cache could not refill it.
  // Observed: the Host journal keeps every turn; the compaction is an item in its own turn.
  expect(f.times("compacted-old-answer")).toBe(1);
  expect(f.find("data-item-type", "contextCompaction")).toHaveLength(1);
  expect(turnText(f, "one")).not.toContain("compacted-old-answer".repeat(2));
});
