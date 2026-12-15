import { expect, test } from "bun:test";
import {
  EMPTY_MIMI_CHAT_STATE,
  mimiChatRetryDelay,
  mimiChatRows,
  readMimiChatChange,
  readMimiChatPage,
  receiveMimiChatChange,
  receiveMimiChatPage,
  receiveLatestMimiChat,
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

test("malformed rows are omitted and unknown rows retain their cursor without becoming speech", () => {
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
  expect(page?.entries[1]?.hidden).toBe(true);
  expect(page?.hasMore).toBe(true);
  expect(readMimiChatPage({ entries: [] })).toBeUndefined();
  expect(readMimiChatPage(null)).toBeUndefined();
  expect(
    readMimiChatPage({ petSessionId: "pet", entries: [{ id: "unreadable" }], hasMore: false }),
  ).toBeUndefined();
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

test("unchanged latest pages reuse rows and only a confirmed empty latest page clears them", () => {
  const page = { petSessionId: "pet", entries: [entry(1, "seen")], hasMore: false };
  const current = receiveLatestMimiChat(EMPTY_MIMI_CHAT_STATE, page, false);
  expect(receiveLatestMimiChat(current, { ...page, entries: [entry(1, "seen")] }, false)).toBe(
    current,
  );
  const empty = { ...page, entries: [] };
  expect(receiveMimiChatPage(current, empty).view.entries.size).toBe(1);
  expect(receiveLatestMimiChat(current, empty, false).view.entries.size).toBe(0);
});
test("a late empty page cannot remove a push or replace a newer Mimi session", () => {
  const current = receiveMimiChatChange(EMPTY_MIMI_CHAT_STATE, {
    petSessionId: "now",
    lines: [add(1, "new")],
  });
  const empty = { petSessionId: "now", entries: [], hasMore: false };
  expect(receiveLatestMimiChat(current, empty, true).view.entries.has("new")).toBe(true);
  expect(
    receiveLatestMimiChat(
      current,
      { ...empty, petSessionId: "old", entries: [entry(1, "old")] },
      true,
    ),
  ).toBe(current);
});

test("a concurrent push cannot hide missed progress behind the pre-reconnect paging cursor", () => {
  const petSessionId = "pet";
  const first = receiveLatestMimiChat(
    EMPTY_MIMI_CHAT_STATE,
    {
      petSessionId,
      entries: [entry(1, "owner")],
      hasMore: false,
    },
    false,
  );
  const pushed = receiveMimiChatChange(first, {
    petSessionId,
    lines: [add(5, "next")],
  });
  const latest = receiveLatestMimiChat(
    pushed,
    {
      petSessionId,
      entries: [entry(4, "final")],
      hasMore: true,
    },
    true,
  );
  expect(latest.view.hasMore).toBe(true);
  expect(latest.view.oldestSeq).toBe(4);
  const older = receiveMimiChatPage(latest, {
    petSessionId,
    entries: [entry(1, "owner"), entry(2, "progress"), entry(3, "progress2")],
    hasMore: false,
  });
  expect(mimiChatRows(older.view).map((row) => row.id)).toEqual([
    "owner",
    "progress",
    "progress2",
    "final",
    "next",
  ]);
  expect(older.view.hasMore).toBe(false);
});

test("an empty page cannot offer a cursor, and an exhausted current cursor retires only its own footer", () => {
  const petSessionId = "pet";
  const empty = { petSessionId, entries: [], hasMore: false };
  expect(readMimiChatPage({ ...empty, hasMore: true })).toBeUndefined();
  const view = receiveLatestMimiChat(
    EMPTY_MIMI_CHAT_STATE,
    { petSessionId, entries: [entry(4, "final")], hasMore: true },
    false,
  );
  expect(receiveMimiChatPage(view, empty, 3)).toBe(view);
  expect(receiveMimiChatPage(view, { ...empty, petSessionId: "other" }, 4)).toBe(view);
  const exhausted = receiveMimiChatPage(view, empty, 4);
  expect(exhausted.view.hasMore).toBe(false);
  expect(exhausted.view.entries).toBe(view.view.entries);
});
