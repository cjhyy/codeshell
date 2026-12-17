import { afterEach, expect, test } from "bun:test";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { ChangeCursors } from "./session-history-change-cursor.js";
import { HistoryCursorCodec } from "./session-history-cursor.js";
import { historyJsonBytes } from "./session-history-item-size.js";
import {
  blocks,
  call,
  cleanupHistoryFixtures,
  context,
  done,
  home,
  HOST,
  MiB,
  openPage,
  reader,
  result,
  session,
  started,
} from "./session-history-pages.fixture.js";

afterEach(cleanupHistoryFixtures);
const method = "session-v2/sessions/changes";
type Position = string | number;
function setup(events: object[]) {
  const h = home();
  const source = session(h, "changes");
  source.write(events);
  const { pages, db, statements } = reader(h);
  const { incarnation, watermark } = openPage(pages, source.id, { itemsView: "notLoaded" });
  const address = { hostId: HOST, sessionId: source.id, incarnation };
  function query(since: Position, limit = 500, historyEnvelopeBytes = 1024) {
    return pages.changes({ ...address, since, limit }, { ...context, historyEnvelopeBytes });
  }
  function read(since: Position, limit = 500, historyEnvelopeBytes = 1024) {
    const reply = query(since, limit, historyEnvelopeBytes);
    if (reply.status !== "ok") throw Error(JSON.stringify(reply));
    const page = sessionV3[method].result.parse(reply.result);
    expect(reply.bytes).toBe(historyJsonBytes(page));
    expect(reply.bytes + historyEnvelopeBytes).toBeLessThanOrEqual(MiB);
    if (page.reset) throw Error("Unexpected reset");
    expect(page.turns.length + page.items.length + page.removed.length).toBeLessThanOrEqual(limit);
    if (page.more) expect(String(page.next).length).toBeLessThanOrEqual(1024);
    return page;
  }
  return { read, query, source, watermark, db, statements, pages, address, h };
}

test("changes pages split a frame in BINARY order, including long and repeated child ids", () => {
  const id = "界".repeat(503);
  // Distinct agents and different producer ids can yield identical composite child ids.
  const events = (runId: string, agentId = runId === "a" ? "agent" : "agent:part") => [
    started(runId),
    blocks(runId, id, 12),
    { type: "agent_start", agentId, description: "child", runId },
    blocks(runId, runId === "a" ? "part:nested" : "nested", 3, agentId),
    done(runId),
  ];
  const { read, db, watermark, pages, address, h } = setup([...events("a"), ...events("b")]);
  const expected = db.all<{ turnId: string; itemId: string }>(
    "SELECT turnId,itemId FROM items ORDER BY updatedOrdinal,turnId,itemId",
  );
  expect(expected.some((row) => row.itemId.length === 512)).toBe(true);
  const rows = [];
  let since: Position = 0;
  for (let i = 0; i < 50; i++) {
    const page = read(since, [1, 3, 2][i % 3]);
    rows.push(...page.items);
    if (!i) {
      const other = session(h, "other");
      other.write(events("a"));
      const opened = openPage(pages, other.id);
      expect(
        pages.changes(
          { ...address, incarnation: opened.incarnation, sessionId: other.id, since: page.next },
          context,
        ),
      ).toMatchObject({ status: "invalid", reason: "cursor" });
    }
    since = page.next;
    if (!page.more) break;
  }
  expect(since).toBe(watermark);
  expect(rows.map(({ turnId, itemId }) => ({ turnId, itemId }))).toEqual(expected);
  const children = rows.filter((row) => row.parentItemId);
  expect(children).toHaveLength(6);
  expect(new Set(children.map((row) => row.itemId)).size).toBe(3);
  expect(read(watermark)).toEqual({
    reset: false,
    turns: [],
    items: [],
    removed: [],
    next: watermark,
    more: false,
  });
});

test("an updated, deleted or recreated anchor does not hide later rows or its own replacement", () => {
  const r = "run";
  const { read, source } = setup([started(r), call(r, "a"), call(r, "b"), call(r, "c")]);
  const first = read(0, 1);
  expect(first.items[0]?.itemId).toBe("a");
  source.write([result(r, "a", "new"), { type: "tombstone", runId: r, messageId: "b" }]);
  const after = read(first.next);
  expect(after.items.map((i) => i.itemId)).toEqual(["c", "a"]);
  expect(after.removed.map((i) => i.itemId)).toEqual(["b"]);
  const end = read(after.next);
  expect(end.next).toBe(after.next);
  source.write([call(r, "d"), call(r, "e")]);
  const second = read(end.next, 1);
  expect(second.items[0]?.itemId).toBe("d");
  source.write([{ type: "tombstone", messageId: "d", runId: r }, call(r, "b")]);
  const third = read(second.next);
  expect(third.items.map((i) => i.itemId)).toEqual(["e", "b"]);
  expect(third.removed.map((i) => i.itemId)).toEqual(["d"]);
  const anchor = read(second.next, third.turns.length + 2);
  expect(anchor.removed[0]?.itemId).toBe("d");
  source.write([call(r, "d")]);
  expect(read(anchor.next).items.map((i) => i.itemId)).toEqual(["b", "d"]);
});

test("only the completed turn changes, and an event without rows still advances the head", () => {
  const r = "run";
  const { read, source, watermark } = setup([started(r)]);
  source.write([done(r)]);
  const ended = read(watermark);
  expect(ended).toMatchObject({
    more: false,
    items: [],
    removed: [],
    turns: [{ status: "completed" }],
  });
  source.write([{ type: "session_title", title: "title", sessionId: source.id, runId: r }]);
  expect(read(ended.next)).toEqual({
    reset: false,
    turns: [],
    items: [],
    removed: [],
    more: false,
    next: Number(ended.next) + 1,
  });
});

test("500 public rows fit, 501 reset even with limit one and when an already sent row moves", () => {
  const r = "run";
  const { read, query, source, watermark } = setup([
    started(r),
    call(r, "first"),
    blocks(r, "many", 498),
  ]);
  const exact = read(0);
  expect(exact.items).toHaveLength(499);
  expect(exact.turns).toHaveLength(1);
  const one = read(0, 1);
  expect(one.items[0]?.itemId).toBe("first");
  expect(read(one.next).next).toBe(watermark);
  source.write([result(r, "first", "moved")]);
  expect(query(one.next, 1)).toMatchObject({ status: "ok", result: { reset: true } });
  expect(read(0).items).toHaveLength(499);
  source.write([call(r, "last")]);
  expect(query(0, 1)).toMatchObject({ status: "ok", result: { reset: true } });
  expect(read(watermark).items.map((i) => i.itemId)).toEqual(["first", "last"]);
});

test("charge escaped UTF-8 rows across pages and the actual envelope per response", () => {
  const r = "run";
  const { read, query, db, source, watermark } = setup([started(r), blocks(r, "parts", 4)]);
  const base = read(0);
  const rows = [...base.turns, ...base.items];
  // Align synthetic projected texts to an exact byte boundary. Include multibyte
  // characters and six-byte JSON escapes. Private columns cannot affect the charge.
  const set = (n: number, text: string) => {
    const item = base.items[n]!;
    db.run("UPDATE items SET json=? WHERE turnId=? AND itemId=?", [
      JSON.stringify({ ...item, text: { text } }),
      r,
      item.itemId,
    ]);
  };
  const original = (i: number) => historyJsonBytes({ text: "block " + i });
  const body = '中\\"\n' + "\u0001".repeat(58000);
  for (let i = 0; i < 3; i++) set(i, body);
  const left =
    MiB -
    rows.reduce((n, row) => n + historyJsonBytes(row), 0) -
    3 * (historyJsonBytes({ text: body }) - original(0)) +
    original(3) -
    historyJsonBytes({ text: "" });
  expect(left).toBeGreaterThan(0);
  const last = "x".repeat(left);
  set(3, last);
  const first = read(0);
  expect(first.more).toBe(true);
  const second = read(first.next);
  expect(second.next).toBe(watermark);
  expect(
    [...first.turns, ...first.items, ...second.items].reduce(
      (n, row) => n + historyJsonBytes(row),
      0,
    ),
  ).toBe(MiB);
  const tiny = read(0, 1);
  const envelope = MiB - historyJsonBytes(tiny);
  expect(read(0, 1, envelope).more).toBe(true);
  expect(query(0, 1, envelope + 1)).toEqual({ status: "tooLarge" });
  set(3, last + "!");
  expect(query(0, 1)).toMatchObject({ status: "ok", result: { reset: true, watermark } });
  set(3, last);
  source.write([call(r, "later")]);
  expect(query(tiny.next, 1)).toMatchObject({ status: "ok", result: { reset: true } });
});

test("evicted authentic change cursors expire and never recover from guessed keys", () => {
  const cursors = new ChangeCursors(new HistoryCursorCodec());
  const scope = { hostId: HOST, sessionId: "s", method: "changes", access: "reader" } as const;
  const seal = () =>
    cursors.seal(scope, "one", {
      after: { kind: "items", ordinal: 1, turnId: "t", itemId: "i" },
      entries: 1,
      bytes: 12,
      checked: 1,
    });
  const first = seal();
  expect(cursors.open(scope, "two", first).status).toBe("expired");
  expect(cursors.open({ ...scope, access: "other" }, "one", first).status).toBe("invalid");
  for (let i = 0; i < 2048; i++) seal();
  expect(cursors.open(scope, "one", first).status).toBe("expired");
});

test("same-frame continuation follows SQLite BINARY across supplementary characters", () => {
  const r = "run";
  const { read, watermark } = setup([started(r), call(r, "😀"), call(r, "\ue000"), done(r)]);
  const first = read(watermark - 1, 2);
  expect(first.turns).toHaveLength(1);
  expect(first.items.map((i) => i.itemId)).toEqual(["\ue000"]);
  expect(read(first.next, 1).items.map((i) => i.itemId)).toEqual(["😀"]);
});
