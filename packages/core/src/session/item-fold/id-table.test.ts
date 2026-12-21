import { expect, test } from "bun:test";
import type { SessionItem } from "../../protocol/session-v3-items.js";
import { applyHistoryArchiveOps } from "../output-history-archive.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type FoldOp,
  type FoldSnapshot,
} from "./index.js";

function message(turnId: string, itemId: string): SessionItem {
  return {
    type: "agentMessage",
    turnId,
    itemId,
    ordinal: 1,
    ordinalInFrame: 0,
    updatedOrdinal: 1,
    source: { channel: "native" },
    status: "inProgress",
    text: { text: "a" },
  };
}

const append = (turnId: string, itemId: string): Extract<FoldOp, { op: "appendItem" }> => ({
  op: "appendItem",
  turnId,
  itemId,
  field: "text",
  offset: 1,
  delta: "b",
  updatedOrdinal: 2,
});

test("upsert keeps prototype names as independent turn and item IDs after JSON recovery", () => {
  const snapshot: FoldSnapshot = JSON.parse(JSON.stringify(createFoldSnapshot()));
  for (const id of ["__proto__", "constructor", "prototype", "toString"]) {
    const item = message(id, id);
    applyFoldOps(snapshot, [{ op: "upsertItem", item }]);
    expect(Object.hasOwn(snapshot.items, id)).toBe(true);
    expect(Object.hasOwn(snapshot.items[id]!, id)).toBe(true);
    expect(snapshot.items[id]![id]).toEqual(item);
  }
  expect(Object.getPrototypeOf(Object.prototype)).toBeNull();
});

test("patch cannot write through an inherited turn or borrow an inherited receipt", () => {
  const inherited = { reply: message("__proto__", "reply") };
  const snapshot = createFoldSnapshot();
  snapshot.items = Object.create(inherited);
  snapshot.items.live = { reply: message("live", "reply") };
  const patch = {
    op: "patchItem",
    itemId: "reply",
    updatedOrdinal: 2,
    fields: { final: true },
  } as const;
  applyFoldOps(snapshot, [
    { ...patch, turnId: "__proto__" },
    { ...patch, turnId: "live", receiptFrom: { turnId: "__proto__", itemId: "reply" } },
  ]);
  expect(inherited.reply.updatedOrdinal).toBe(1);
  expect(snapshot.items.live.reply.updatedOrdinal).toBe(1);
  expect(Object.hasOwn(snapshot.items, "__proto__")).toBe(false);
});

test("append ignores inherited items but preserves own __proto__ text across replay", () => {
  const snapshot = createFoldSnapshot();
  snapshot.items.live = Object.create({ reply: message("live", "reply") });
  applyFoldOps(snapshot, [append("live", "reply")]);
  expect(Object.hasOwn(snapshot.items.live, "reply")).toBe(false);
  snapshot.items.live = JSON.parse(JSON.stringify({ ["__proto__"]: message("live", "__proto__") }));
  const op = append("live", "__proto__");
  applyFoldOps(snapshot, [op, op]);
  expect(snapshot.items.live["__proto__"]).toMatchObject({
    text: { text: "ab" },
    updatedOrdinal: 2,
  });
});

test("turn completion resolves only owned runs and agents after a checkpoint", () => {
  const runId = "__proto__";
  const state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  applyFoldOps(
    snapshot,
    foldEvent(state, {
      ordinal: 1,
      event: { type: "text_delta", runId, agentId: "constructor", text: "child" },
    }),
  );
  const stored = serializeFoldState(state);
  const resumed = parseFoldState(stored, "s");
  expect(serializeFoldState(resumed)).toBe(stored);
  applyFoldOps(
    snapshot,
    foldEvent(resumed, {
      ordinal: 2,
      event: { type: "turn_complete", runId, reason: "completed", text: "done" },
    }),
  );
  expect(listTurns(snapshot)).toMatchObject([{ turnId: runId, status: "completed" }]);
  expect(Object.hasOwn(resumed.agents, "constructor")).toBe(true);
  expect(Object.hasOwn(Object.prototype, "closed")).toBe(false);
});

test("cut archive appends cannot update a prototype in place of a turn", () => {
  const inherited = { reply: message("__proto__", "reply") };
  const snapshot = createFoldSnapshot();
  snapshot.items = Object.create(inherited);
  const op = { ...append("__proto__", "reply"), cut: { totalLength: 10 } };
  applyHistoryArchiveOps(snapshot, [op]);
  expect(inherited.reply.updatedOrdinal).toBe(1);
  snapshot.items = JSON.parse(JSON.stringify({ ["__proto__"]: inherited }));
  applyHistoryArchiveOps(snapshot, [op]);
  expect(snapshot.items["__proto__"]!.reply).toMatchObject({
    text: { text: "ab", truncated: true, totalLength: 10 },
    updatedOrdinal: 2,
  });
});
