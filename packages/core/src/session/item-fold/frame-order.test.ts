import { expect, test } from "bun:test";
import type { SessionItem } from "../../protocol/session-v3-items.js";
import type { FoldEvent } from "./events.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listChildren,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type FoldOp,
} from "./index.js";

// Synthetic placeholder data only.
const R = "r";
const start: FoldEvent = { type: "session_started", sessionId: "s", promptTokens: 0, runId: R };
const done: FoldEvent = { type: "turn_complete", reason: "completed", runId: R };
const blocks = (itemId: string, count: number, extra: Record<string, unknown> = {}): FoldEvent =>
  ({
    type: "assistant_message",
    message: {
      role: "assistant",
      content: Array.from({ length: count }, (_, n) => ({ type: "text", text: "block " + n })),
    },
    itemSource: { channel: "fileTracker", itemId },
    runId: R,
    ...extra,
  }) as FoldEvent;
const names = (n: number, prefix = "m") =>
  Array.from({ length: n }, (_, i) => `${prefix}:block:${i}`);

function run(inputs: [FoldEvent, number][], restore = false) {
  let state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  const steps: FoldOp[][] = [];
  for (const [event, ordinal] of inputs) {
    if (restore) state = parseFoldState(serializeFoldState(state), "s");
    const ops = foldEvent(state, { event, ordinal });
    steps.push(ops);
    applyFoldOps(snapshot, ops);
  }
  return { state, snapshot, steps, ops: steps.flat() };
}
const top = (snapshot: ReturnType<typeof createFoldSnapshot>) => listTurns(snapshot)[0]!.items;
const place = (items: SessionItem[]) =>
  items.map((item) => [item.itemId, item.ordinal, item.ordinalInFrame]);

test("one frame with twelve blocks keeps the message order, not the id order", () => {
  const { snapshot } = run([
    [start, 1],
    [blocks("m", 12), 2],
    [done, 3],
  ]);
  expect(place(top(snapshot))).toEqual(names(12).map((id, n) => [id, 2, n]));
  // What `ORDER BY ordinal, itemId` did: block:10 before block:2.
  const byId = top(snapshot)
    .map((item) => item.itemId)
    .sort();
  expect(byId.indexOf("m:block:10")).toBeLessThan(byId.indexOf("m:block:2"));
});

test("children created by one frame keep their order under the agent", () => {
  const { snapshot } = run([
    [start, 1],
    [{ type: "agent_start", agentId: "a", description: "Task", runId: R } as FoldEvent, 2],
    [blocks("m", 12, { agentId: "a" }), 3],
  ]);
  expect(place(listChildren(snapshot, R, "a"))).toEqual(
    names(12, "a:m").map((id, n) => [id, 3, n]),
  );
  expect(top(snapshot).map((item) => item.itemId)).toEqual(["a"]);
});

test("the order comes from positions, whatever order the items are received in", () => {
  const { ops } = run([
    [start, 1],
    [blocks("m", 12), 2],
    [blocks("n", 3), 3],
  ]);
  const turns = ops.filter((op) => op.op === "startTurn");
  const upserts = ops.filter((op) => op.op === "upsertItem");
  const reversed = applyFoldOps(createFoldSnapshot(), [...turns, ...upserts.reverse()]);
  expect(top(reversed).map((item) => item.itemId)).toEqual([...names(12), ...names(3, "n")]);
});

test("replays, upserts, patches and clears never move an item", () => {
  const diff = (ordinal: number): [FoldEvent, number] => [
    {
      type: "turn_diff",
      turnId: R,
      cwd: "sample",
      complete: true,
      toolCallIds: [],
      trackedPaths: [],
      omissions: [],
      files: [],
      runId: R,
    } as FoldEvent,
    ordinal,
  ];
  const { snapshot, ops } = run([
    [start, 1],
    [blocks("m", 3), 2],
    diff(2),
    [blocks("m", 3), 3],
    diff(4),
    [done, 5],
  ]);
  const before = [...names(3).map((id, n) => [id, 2, n]), [`${R}:fileChange:turn`, 2, 3]];
  expect(place(top(snapshot))).toEqual(before);
  expect(snapshot.items[R]![`${R}:fileChange:turn`]!.updatedOrdinal).toBe(4);
  // The second diff is a new upsert op, issued at a later position.
  const again = ops.filter(
    (op) => op.op === "upsertItem" && op.item.itemId === `${R}:fileChange:turn`,
  );
  expect(again).toHaveLength(2);

  // A patch cannot carry a position, even when a caller forces one in.
  applyFoldOps(snapshot, [
    {
      op: "patchItem",
      turnId: R,
      itemId: "m:block:0",
      updatedOrdinal: 9,
      fields: { ordinalInFrame: 7, ordinal: 8, itemId: "moved", final: true } as never,
      clear: ["ordinalInFrame", "ordinal"] as never,
    },
  ]);
  expect(place(top(snapshot))).toEqual(before);
  expect(snapshot.items[R]!["m:block:0"]).toMatchObject({ final: true, updatedOrdinal: 9 });
});

test("live deltas that share the last published ordinal keep their stream order", () => {
  const live = (restore: boolean) =>
    run(
      [
        [start, 4],
        [{ type: "text_delta", text: "x", runId: R }, 4],
        [
          {
            type: "tool_use_start",
            toolCall: { id: "z-call", toolName: "OtherTool", args: {} },
            runId: R,
          } as FoldEvent,
          4,
        ],
        [{ type: "thinking_delta", text: "x", runId: R }, 4],
        [{ type: "text_delta", text: "x", runId: R }, 4],
        [blocks("a", 2), 4],
        [{ type: "text_delta", text: "x", runId: R, itemSource: { channel: "fileTracker" } }, 5],
      ],
      restore,
    );
  const expected = [
    [`${R}:agentMessage:0`, 4, 0],
    ["z-call", 4, 1],
    [`${R}:reasoning:0`, 4, 2],
    [`${R}:agentMessage:1`, 4, 3],
    ["a:block:0", 4, 4],
    ["a:block:1", 4, 5],
    [`${R}:agentMessage:2`, 5, 0],
  ];
  expect(place(top(live(false).snapshot))).toEqual(expected);
  expect(place(top(live(true).snapshot))).toEqual(expected);
});

test("the frame counter is two numbers however many items a frame creates", () => {
  const small = run([
    [start, 1],
    [blocks("m", 1), 2],
  ]).state;
  const large = run([
    [start, 1],
    [blocks("m", 16), 2],
  ]).state;
  expect(small.frame).toEqual({ ordinal: 2, next: 1 });
  expect(large.frame).toEqual({ ordinal: 2, next: 16 });
  expect(() => parseFoldState(JSON.stringify({ ...small, frame: undefined }))).toThrow();
  expect(() =>
    parseFoldState(JSON.stringify({ ...small, frame: { ordinal: 2, next: -1 } })),
  ).toThrow();
});
