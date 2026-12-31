import { expect, test } from "bun:test";
import { hubSessionRows } from "./rows.js";
import type { HubSessionFeed } from "./types.js";

const item = (itemId: string, ordinal: number, type = "agentMessage") => ({
  itemId,
  turnId: "t",
  ordinal,
  ordinalInFrame: 0,
  updatedOrdinal: ordinal,
  type,
  text: { text: itemId },
});
const feed = (items: object[], replies: number, patch: Partial<HubSessionFeed> = {}) =>
  ({
    hostId: "h",
    sessionId: "s",
    generation: "g",
    phase: "ready",
    turns: [
      {
        turnId: "t",
        ordinal: 1,
        status: "completed",
        firstUserItemId: "ask",
        stats: { byType: { agentMessage: replies } },
      },
    ],
    items,
    expandTurn: async () => {},
    ...patch,
  }) as unknown as HubSessionFeed;
const ids = (value: HubSessionFeed) =>
  hubSessionRows(value).map((row) =>
    row.kind === "item" ? row.item.itemId : row.kind === "missing" ? row.count : row.kind,
  );

test("every reply is a row in order, and left-out ones are offered right after the question", () => {
  const ask = item("ask", 1, "userMessage");
  const replies = [item("A", 2), item("B", 4), item("C", 6)];
  expect(ids(feed([ask, ...replies], 3))).toEqual(["ask", "A", "B", "C"]);
  expect(ids(feed([ask, replies[2]!], 3))).toEqual(["ask", 2, "C"]);
  expect(ids(feed([replies[2]!], 3))).toEqual([2, "C"]);
  // A turn the Host could not fit at all.
  expect(ids(feed([], 3))).toEqual([3]);
  // Without a way to read them there is nothing to offer.
  expect(ids(feed([ask, replies[2]!], 3, { expandTurn: undefined }))).toEqual(["ask", "C"]);
});
