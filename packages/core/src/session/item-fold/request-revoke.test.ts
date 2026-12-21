import { expect, test } from "bun:test";
import type { FoldEvent } from "./events.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  foldStateLimits,
  listChildren,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type FoldOp,
  type FoldSnapshot,
  type FoldState,
} from "./index.js";

// Synthetic placeholder data only. A tombstone revokes every text and
// reasoning item its model request placed, however many, while the request
// itself stays a fixed-size part of the checkpoint.

type Ev = Record<string, unknown> & { type: string };
const limit = foldStateLimits.replayedIds;
const req = (messageId: string): Ev => ({ type: "stream_request_start", turnNumber: 1, messageId });
const d = (text: string, itemId?: string): Ev => ({
  type: "text_delta",
  text,
  ...(itemId ? { itemSource: { channel: "externalRuntime", itemId } } : {}),
});
const think = (text: string): Ev => ({ type: "thinking_delta", text });
const tool = (id: string): Ev => ({
  type: "tool_use_start",
  toolCall: { id, toolName: "Read", args: {} },
});
const result = (id: string): Ev => ({
  type: "tool_result",
  result: { id, toolName: "Read", result: "value" },
});
const whole = (messageId: string, text: string): Ev => ({
  type: "assistant_message",
  messageId,
  message: { role: "assistant", content: text },
});
const tomb = (messageId: string): Ev => ({ type: "tombstone", messageId });
const stop: Ev = { type: "turn_complete", reason: "aborted_streaming" };
const user = (text: string): Ev => ({
  type: "session_user_message",
  sessionId: "s",
  clientMessageId: "input-" + text,
  text,
});

function fold(events: Ev[], checkpoint = false) {
  let state: FoldState = createFoldState("s");
  const snapshot = createFoldSnapshot();
  const ops: FoldOp[] = [];
  events.forEach((e, i) => {
    const step = foldEvent(state, {
      event: { runId: "a", ...e } as unknown as FoldEvent,
      ordinal: i + 1,
    });
    ops.push(...step);
    applyFoldOps(snapshot, step);
    if (checkpoint) state = parseFoldState(serializeFoldState(state), "s");
  });
  return { snapshot, state, ops };
}
const texts = (snapshot: FoldSnapshot, turn = 0) =>
  listTurns(snapshot)[turn]!.items.filter(
    (i) => i.type === "agentMessage" || i.type === "reasoning",
  ) as { itemId: string; type: string; ordinal: number; text: { text: string } }[];

/** The draft of one request: `n` text or reasoning items of each producer shape. */
function draft(kind: string, n: number): Ev[] {
  const events: Ev[] = [];
  if (kind === "blocks") {
    const content = Array.from({ length: n }, (_, i) => ({ type: "text", text: "b" + i }));
    return [
      {
        type: "assistant_message",
        messageId: "draft",
        message: { role: "assistant", content },
        itemSource: { channel: "externalRuntime", itemId: "message" },
      },
    ];
  }
  for (let i = 0; i < n; i++) {
    if (kind === "tools") {
      if (i > 0) events.push(tool("t-" + i));
      events.push(d("x"));
    } else if (kind === "alternating") {
      if (i > 0) events.push(think("y"));
      events.push(d("x"));
    } else events.push(d("x", "fragment-" + i));
  }
  return events;
}

const placements = ["normal", "late", "first"] as const;
const kinds = ["tools", "alternating", "external", "blocks"] as const;
for (const n of [2, limit - 1, limit, limit + 1, limit + 256])
  for (const kind of kinds)
    for (const placement of placements)
      test(`a tombstone removes all ${n} ${kind} items of its request, stop ${placement}`, () => {
        const events: Ev[] = [user("go"), req("prior"), d("prior"), req("draft")];
        if (placement === "first") events.push(stop);
        events.push(...draft(kind, n));
        if (placement === "late") events.push(stop);
        const at = events.length;
        events.push(tomb("draft"));
        if (placement === "normal") events.push(stop);
        events.push(whole("draft", "final"));
        const run = fold(events);
        expect(fold(events, true).snapshot).toEqual(run.snapshot);

        const before = fold(events.slice(0, at));
        const drafted = texts(before.snapshot).filter((i) => i.text.text !== "prior");
        // `alternating` streams one answer across the thoughts that split it.
        const expected = kind === "alternating" ? 2 * n - 1 : n;
        expect(drafted).toHaveLength(kind === "alternating" ? n : expected);
        const placed = kind === "alternating" ? n : expected;

        const shown = texts(run.snapshot);
        expect(shown.map((i) => i.text.text)).toEqual(["prior", "final"]);
        const removed = run.snapshot.removed.map((r) => r.itemId).sort();
        expect(removed).toEqual(drafted.map((i) => i.itemId).sort());
        expect(removed).toHaveLength(placed);
        // The retry is a new item after the tombstone, never the draft revived.
        const retry = shown[1]!;
        expect(drafted.some((i) => i.itemId === retry.itemId)).toBe(false);
        expect(retry.ordinal).toBeGreaterThan(at);

        const turn = listTurns(run.snapshot)[0]!;
        expect(turn.status).toBe("interrupted");
        expect(turn.stats.byType.agentMessage ?? 0).toBe(2);
        expect(turn.stats.byType.reasoning ?? 0).toBe(0);
        // Tool placeholders answer to their own tombstones, not the message's.
        const tools = turn.items.filter((i) => i.type === "toolCall" || i.type === "fileRead");
        expect(tools).toHaveLength(kind === "tools" ? n - 1 : 0);
        // A fixed-size request: no list grows with the items it placed.
        expect(JSON.stringify(run.state.turns.a!.scope.request).length).toBeLessThan(256);
        expect(
          run.ops.filter((op) => op.op === "removeItems").every((op) => op.turnId === "a"),
        ).toBe(true);
      });

test("native items are named; producer ids add a position bound to their layer", () => {
  const native = fold([user("go"), req("m"), think("t"), d("x"), tomb("m")]).ops;
  expect(native.filter((op) => op.op === "removeItems")).toEqual([
    { op: "removeItems", turnId: "a", itemIds: ["a:reasoning:0", "a:agentMessage:0"], ordinal: 5 },
  ]);
  const external = fold([user("go"), req("prior"), d("p"), req("m"), d("x", "one"), tomb("m")]);
  expect(external.ops.filter((op) => op.op === "removeItems")).toEqual([
    {
      op: "removeItems",
      turnId: "a",
      itemIds: [],
      ordinal: 6,
      since: { ordinal: 4, ordinalInFrame: 0 },
    },
  ]);
  expect(texts(external.snapshot).map((i) => i.text.text)).toEqual(["p"]);
});

test("a tombstone keeps the earlier request, tools, steers, results and other layers", () => {
  const child = (e: Ev): Ev => ({ ...e, agentId: "agent" });
  const events: Ev[] = [
    user("go"),
    req("prior"),
    d("kept before"),
    req("m"),
    { type: "agent_start", agentId: "agent", description: "child", runId: "a" },
    child(req("m")),
    child(d("child text", "child-1")),
    d("draft one", "one"),
    tool("ran"),
    result("ran"),
    { type: "steer_injected", id: "steer", text: "steer" },
    think("thought"),
    d("draft two"),
    tool("pending"),
    tomb("pending"),
    tomb("m"),
    whole("m", "final"),
    stop,
  ];
  const { snapshot } = fold(events);
  const top = listTurns(snapshot)[0]!;
  expect(top.items.map((i) => [i.type, i.itemId])).toEqual([
    ["userMessage", "input-go"],
    ["agentMessage", "a:agentMessage:0"],
    ["subAgent", "agent"],
    ["toolCall", "ran"],
    ["userMessage", "steer"],
    ["agentMessage", "a:agentMessage:2"],
  ]);
  expect(texts(snapshot).map((i) => i.text.text)).toEqual(["kept before", "final"]);
  const agent = top.items.find((i) => i.type === "subAgent")!;
  expect(
    listChildren(snapshot, "a", agent.itemId).map((i) => (i as { text?: { text: string } }).text),
  ).toEqual([{ text: "child text" }]);
  expect(snapshot.removed.map((r) => r.itemId)).toEqual([
    "pending",
    "a:reasoning:0",
    "a:agentMessage:1",
    "one",
  ]);
  expect(top.stats.byType).toEqual({ userMessage: 2, agentMessage: 2, subAgent: 1, toolCall: 1 });

  // The child's own revocation stays inside the child.
  const inner = fold([...events.slice(0, 7), child(tomb("m")), d("top"), stop]).snapshot;
  const parent = listTurns(inner)[0]!.items.find((i) => i.type === "subAgent")!;
  expect(listChildren(inner, "a", parent.itemId)).toEqual([]);
  expect(texts(inner).map((i) => i.text.text)).toEqual(["kept before", "top"]);
  expect(parent).toMatchObject({ childCount: 0 });
});

test("a second tombstone of the same request revokes only what came after the first", () => {
  const { snapshot } = fold([
    user("go"),
    req("m"),
    d("first", "one"),
    tomb("m"),
    d("second", "two"),
    { type: "steer_injected", id: "steer", text: "steer" },
    d("third"),
    tomb("m"),
    whole("m", "final"),
    stop,
  ]);
  expect(texts(snapshot).map((i) => i.text.text)).toEqual(["final"]);
  expect(snapshot.removed.map((r) => r.itemId)).toEqual(["one", "a:agentMessage:0", "two"]);
  expect(listTurns(snapshot)[0]!.stats.byType.agentMessage).toBe(1);
});

test("late items after the stop stay revocable, bounded, and released with the turn", () => {
  const late: Ev[] = [user("go"), req("m"), stop];
  for (let i = 0; i < 3 * limit; i++) late.push(d("x", "late-" + i), tool("t" + i));
  const { state, snapshot } = fold([...late, tomb("m")], true);
  expect(texts(snapshot)).toEqual([]);
  expect(snapshot.removed).toHaveLength(3 * limit + 0);
  expect(JSON.stringify(state.turns.a!.scope.request).length).toBeLessThan(256);
  // Closed turns still retire in order; nothing pins a held request.
  const many: Ev[] = [];
  for (let n = 0; n < foldStateLimits.closedTurns + 4; n++)
    many.push(
      { ...user("q" + n), runId: "r" + n },
      { ...req("m"), runId: "r" + n },
      { ...d("x", "x" + n), runId: "r" + n },
      { ...stop, runId: "r" + n },
    );
  const retired = fold(many, true).state;
  expect(retired.turns.r0).toBeUndefined();
  expect(Object.keys(retired.turns).length).toBeLessThanOrEqual(foldStateLimits.closedTurns + 1);
});

test("a whole message of the revoked request after the tombstone is the only answer", () => {
  // The answer streamed before thoughts is the first item of its request.
  const events = [user("go"), req("m"), d("draft")];
  for (let i = 0; i < limit + 1; i++) events.push(think("t"), d("x"));
  const { snapshot } = fold([...events, stop, tomb("m"), whole("m", "final")]);
  const [answer] = texts(snapshot);
  expect(texts(snapshot)).toHaveLength(1);
  expect(answer).toMatchObject({ itemId: "a:agentMessage:1", text: { text: "final" } });
});
