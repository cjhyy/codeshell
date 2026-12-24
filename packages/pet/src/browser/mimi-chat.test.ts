import { describe, expect, test } from "bun:test";
import {
  EMPTY_MIMI_CHAT_VIEW,
  MIMI_CHAT_TEXT_MAX,
  applyMimiChatLines,
  applyMimiChatPatch,
  mergeMimiChatPage,
  mimiChatRows,
  normalizeMimiChatEntryInput,
  normalizeMimiChatPatch,
  parseMimiChatLine,
  type MimiChatEntry,
  type MimiChatLine,
} from "./mimi-chat";

function add(seq: number, id: string, extra: Partial<MimiChatEntry> = {}): MimiChatLine {
  return { seq, op: "add", entry: { id, who: "mimi", kind: "text", text: id, at: seq, ...extra } };
}

function set(seq: number, id: string, patch: Record<string, unknown>): MimiChatLine {
  return { seq, op: "set", id, at: seq, patch: normalizeMimiChatPatch(patch)! };
}

function entry(seq: number, id: string, extra: Partial<MimiChatEntry> = {}): MimiChatEntry {
  return { id, who: "mimi", kind: "text", text: id, at: seq, seq, rev: seq, ...extra };
}

const ids = (view: typeof EMPTY_MIMI_CHAT_VIEW) => mimiChatRows(view).map((row) => row.id);

describe("parseMimiChatLine", () => {
  test("reads add and set lines and rejects anything else", () => {
    expect(parseMimiChatLine(JSON.stringify(add(1, "a")))).toEqual(add(1, "a"));
    expect(parseMimiChatLine(JSON.stringify(set(2, "a", { input: "merged" })))).toEqual(
      set(2, "a", { input: "merged" }),
    );
    expect(parseMimiChatLine('{"seq":1,"op":"add","entry":{"id":"a"')).toBeUndefined();
    expect(parseMimiChatLine(JSON.stringify({ seq: 1, op: "drop", id: "a" }))).toBeUndefined();
    expect(parseMimiChatLine(JSON.stringify({ ...add(0, "a") }))).toBeUndefined();
    expect(
      parseMimiChatLine(
        JSON.stringify({
          seq: 3,
          op: "add",
          entry: { id: "a", who: "x", kind: "text", text: "", at: 1 },
        }),
      ),
    ).toBeUndefined();
    expect(
      parseMimiChatLine(JSON.stringify({ seq: 3, op: "set", id: "a", at: 1, patch: {} })),
    ).toBeUndefined();
  });

  test("an added row needs its time; unknown fields are dropped", () => {
    const line = {
      seq: 1,
      op: "add",
      entry: { id: "a", who: "you", kind: "text", text: "hi", extra: 1 },
    };
    expect(parseMimiChatLine(JSON.stringify(line))).toBeUndefined();
    const parsed = parseMimiChatLine(JSON.stringify({ ...line, entry: { ...line.entry, at: 5 } }));
    expect(parsed).toEqual({
      seq: 1,
      op: "add",
      entry: { id: "a", who: "you", kind: "text", text: "hi", at: 5 },
    });
  });

  test("keeps long text bounded", () => {
    const input = normalizeMimiChatEntryInput({
      id: "a",
      who: "mimi",
      kind: "text",
      text: "x".repeat(MIMI_CHAT_TEXT_MAX + 10),
    });
    expect(input?.text.length).toBe(MIMI_CHAT_TEXT_MAX + 1);
  });
});

describe("applyMimiChatPatch", () => {
  test("merges fields, removes null ones and skips lines it already reflects", () => {
    const base = entry(1, "a", { input: "queued", error: "x" });
    const next = applyMimiChatPatch(base, { input: null, text: "new", edited: true }, 4);
    expect(next).toEqual({
      ...base,
      text: "new",
      edited: true,
      rev: 4,
      input: undefined,
      error: "x",
    } as never);
    expect("input" in next).toBe(false);
    expect(applyMimiChatPatch(next, { text: "old" }, 3)).toBe(next);
    expect(applyMimiChatPatch(next, { text: null }, 5).text).toBe("");
  });
});

describe("applyMimiChatLines", () => {
  test("adds rows once and applies patches in seq order", () => {
    const view = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, [
      set(3, "a", { text: "second" }),
      add(1, "a"),
      add(2, "b"),
      add(1, "a", { text: "duplicate" }),
    ]);
    expect(mimiChatRows(view).map((row) => [row.id, row.text, row.rev])).toEqual([
      ["a", "second", 3],
      ["b", "b", 2],
    ]);
  });

  test("holds a patch for a row that is not loaded until the row arrives", () => {
    const held = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, [
      set(9, "old", { delivery: { channel: "wechat", state: "sent" } }),
    ]);
    expect(held.entries.size).toBe(0);
    const loaded = mergeMimiChatPage(held, { entries: [entry(2, "old")], hasMore: false });
    expect(loaded.entries.get("old")?.delivery?.state).toBe("sent");
    expect(loaded.held.size).toBe(0);
  });
});

describe("mergeMimiChatPage", () => {
  test("keeps whichever copy of a row has seen more lines", () => {
    const live = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, [
      add(5, "a"),
      set(6, "a", { text: "live" }),
    ]);
    const merged = mergeMimiChatPage(live, { entries: [entry(5, "a")], hasMore: true });
    expect(merged.entries.get("a")?.text).toBe("live");
    const newer = mergeMimiChatPage(live, {
      entries: [{ ...entry(5, "a"), text: "disk", rev: 7 }],
      hasMore: true,
    });
    expect(newer.entries.get("a")?.text).toBe("disk");
  });

  test("tracks the oldest loaded seq and whether older rows exist", () => {
    const first = mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, {
      entries: [entry(5, "c"), entry(6, "d")],
      hasMore: true,
    });
    expect([first.oldestSeq, first.hasMore]).toEqual([5, true]);
    const older = mergeMimiChatPage(first, {
      entries: [entry(1, "a"), entry(2, "b")],
      hasMore: false,
    });
    expect([older.oldestSeq, older.hasMore]).toEqual([1, false]);
    expect(ids(older)).toEqual(["a", "b", "c", "d"]);
    const empty = mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, { entries: [], hasMore: false });
    expect([empty.oldestSeq, empty.hasMore]).toEqual([undefined, false]);
  });

  test("restarts from a latest page that leaves a hole after what it holds", () => {
    const before = mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, {
      entries: [entry(1, "a")],
      hasMore: false,
    });
    const after = mergeMimiChatPage(before, { entries: [entry(40, "z")], hasMore: true });
    expect(ids(after)).toEqual(["z"]);
    expect([after.oldestSeq, after.hasMore]).toEqual([40, true]);
    const contiguous = mergeMimiChatPage(before, {
      entries: [entry(1, "a"), entry(2, "b")],
      hasMore: false,
    });
    expect(ids(contiguous)).toEqual(["a", "b"]);
  });
});

describe("mimiChatRows", () => {
  test("orders by seq and places a divider right before its row", () => {
    const view = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, [
      add(1, "you-1", { who: "you" }),
      add(2, "reply-1"),
      add(3, "you-2", { who: "you" }),
      add(4, "divider-1", { who: "system", kind: "divider", before: "you-2" }),
      add(5, "divider-lost", { who: "system", kind: "divider", before: "not-loaded" }),
      add(6, "reply-2"),
    ]);
    expect(ids(view)).toEqual([
      "you-1",
      "reply-1",
      "divider-1",
      "you-2",
      "divider-lost",
      "reply-2",
    ]);
  });
});
