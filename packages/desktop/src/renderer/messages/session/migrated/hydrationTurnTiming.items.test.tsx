// Scenarios of the old automation/hydration-turn-timing.test.ts (choosing
// whose `turnTiming` survives a disk-vs-live merge) moved to the v3 read path,
// where the turn row carries the Host's status and timing. Mapping:
// docs/todo/session-v2-step6-test-migration/hydration-turn-timing.test.md
import { expect, test } from "bun:test";
import {
  delta,
  done,
  project,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { content, mount, props, turnOf } from "../../../test-utils/v3Host.fixture";

const at = (frame: Frame, timestamp: number): Frame => ({ ...frame, timestamp });
const read = (ts: number) =>
  at(
    {
      type: "tool_use_start",
      toolCall: { id: "read", toolName: "Read", presentation: "fileRead", args: {} },
    },
    ts,
  );
const readDone = (ts: number) =>
  at({ type: "tool_result", result: { id: "read", toolName: "Read", result: "ok" } }, ts);
const started: Frame[] = [
  at(user("question", "client"), 100_000),
  read(101_000),
  readDone(105_000),
];
const completed: Frame[] = [
  ...started,
  at(delta("answer"), 111_000),
  at(done("answer", { durationMs: 12_345, completedAt: 112_000 }), 112_000),
];
const turnRow = (frames: Frame[]) => {
  const { items: _items, itemsView: _view, ...turn } = project(frames).open.turns[0]!;
  return turn;
};
const label = (f: Awaited<ReturnType<typeof mount>>) => content(f.find("data-turn-id", "run")[0]);
const status = (f: Awaited<ReturnType<typeof mount>>, id = "run") =>
  props(f.find("data-turn-id", id)[0])["data-turn-status"];

test("the completed turn's timing is shown on open and survives a reconcile", async () => {
  const f = await mount({ s: completed });
  expect(status(f)).toBe("completed");
  expect(label(f)).toContain("本轮用时 12s");
  await f.select("s");
  expect(label(f)).toContain("本轮用时 12s");
  expect(f.find("data-item-type", "userMessage")).toHaveLength(1);
});

test("a live completion fills the terminal timing of a turn first opened while running", async () => {
  const f = await mount({ s: started });
  expect(status(f)).toBe("inProgress");
  await f.act(() => f.append("s", completed.slice(started.length)));
  expect(status(f)).toBe("completed");
  expect(label(f)).toContain("本轮用时 12s");
  expect(f.find("data-item-type", "userMessage")).toHaveLength(1);
});

test("a stale started-only turn row cannot reopen the completed turn", async () => {
  const f = await mount({ s: completed });
  await f.act(() => f.send("s", "session-v2/turn/started", { turn: turnRow(started) }));
  expect(status(f)).toBe("completed");
  expect(label(f)).toContain("本轮用时 12s");
});

test("a newer run is its own turn with its own timing; the earlier run keeps its terminal", async () => {
  const f = await mount({ s: completed });
  await f.act(() =>
    f.append(
      "s",
      turnOf([at(user("question", "client-2"), 120_000), at(delta("more"), 121_000)], "run-2"),
    ),
  );
  expect(status(f)).toBe("completed");
  expect(status(f, "run-2")).toBe("inProgress");
  expect(label(f)).toContain("本轮用时 12s");
});
