import { expect, test } from "bun:test";
import {
  EMPTY_MIMI_CHAT_STATE,
  mimiChatRetryDelay,
  mimiChatRows,
  readMimiChatChange,
  readMimiChatPage,
  receiveMimiChatChange,
  receiveMimiChatPage,
  type MimiChatLine,
} from "../src/mimi-chat";

const add = (seq: number, id: string, extra: Record<string, unknown> = {}): MimiChatLine => ({
  seq,
  op: "add",
  entry: { id, who: "mimi", kind: "text", text: id, at: 1000 + seq, ...extra },
});
const entry = (seq: number, id: string) => ({ ...add(seq, id).entry, seq, rev: seq });

test("lines pushed during the first read and the page merge into one list", () => {
  let state = receiveMimiChatChange(EMPTY_MIMI_CHAT_STATE, {
    petSessionId: "pet-1",
    lines: [add(3, "r3"), { seq: 4, op: "set", id: "r1", at: 1004, patch: { text: "改过" } }],
  });
  state = receiveMimiChatPage(state, {
    petSessionId: "pet-1",
    entries: [entry(1, "r1"), entry(2, "r2"), entry(3, "r3")],
    hasMore: false,
  });
  expect(mimiChatRows(state.view).map((row) => [row.id, row.text])).toEqual([
    ["r1", "改过"],
    ["r2", "r2"],
    ["r3", "r3"],
  ]);
});

test("another Mimi Session's page or lines start over instead of mixing two chats", () => {
  const first = receiveMimiChatPage(EMPTY_MIMI_CHAT_STATE, {
    petSessionId: "pet-1",
    entries: [entry(1, "old")],
    hasMore: false,
  });
  const pushed = receiveMimiChatChange(first, { petSessionId: "pet-2", lines: [add(1, "new")] });
  expect(pushed.petSessionId).toBe("pet-2");
  expect(mimiChatRows(pushed.view).map((row) => row.id)).toEqual(["new"]);
  const read = receiveMimiChatPage(pushed, {
    petSessionId: "pet-3",
    entries: [entry(7, "other")],
    hasMore: true,
  });
  expect(mimiChatRows(read.view).map((row) => row.id)).toEqual(["other"]);
  expect(read.view.hasMore).toBe(true);
});

test("a malformed row is left out of the page; a kind this build does not know shows as text", () => {
  const page = readMimiChatPage({
    petSessionId: "pet-1",
    hasMore: true,
    entries: [
      entry(1, "ok"),
      { ...entry(2, "no-seq"), seq: 0 },
      { id: "no-who", kind: "text", text: "x", at: 1, seq: 3, rev: 3 },
      { ...entry(4, "future"), kind: "poll" },
      "junk",
    ],
  });
  expect(page?.entries.map((row) => [row.id, row.kind])).toEqual([
    ["ok", "text"],
    ["future", "text"],
  ]);
  expect(page?.hasMore).toBe(true);
  expect(readMimiChatPage({ entries: [] })).toBeUndefined();
  expect(readMimiChatPage(null)).toBeUndefined();
});

test("a change keeps its good lines and is ignored when it is not one", () => {
  expect(
    readMimiChatChange({
      petSessionId: "pet-1",
      lines: [add(1, "a"), { seq: 2, op: "set", id: "a", at: 2, patch: {} }, { op: "add" }],
    }),
  ).toEqual({ petSessionId: "pet-1", lines: [add(1, "a")] });
  expect(readMimiChatChange({ lines: [] })).toBeUndefined();
  expect(readMimiChatChange("mimi/chat.changed")).toBeUndefined();
});

test("a failed read is retried sooner first, then at most every 30 seconds", () => {
  expect([1, 2, 3, 4, 9].map(mimiChatRetryDelay)).toEqual([2_000, 5_000, 15_000, 30_000, 30_000]);
});
