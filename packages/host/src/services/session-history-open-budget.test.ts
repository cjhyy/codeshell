import { afterEach, expect, test } from "bun:test";
import {
  sessionItemLimits as limits,
  sessionV3,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  HOST,
  MiB,
  blocks,
  cleanupHistoryFixtures,
  context,
  done,
  entry,
  everyItem,
  expectedTurns,
  home,
  itemsPage,
  nothingPending,
  ok,
  openPage,
  plain,
  reader,
  reference,
  run,
  say,
  session,
  started,
  turnsPage,
  user,
  type Pages,
} from "./session-history-pages.fixture.js";

afterEach(cleanupHistoryFixtures);

const OPEN = "session-v2/sessions/open";
type Open = SessionV3Result<typeof OPEN>;
const SUMMARY_BYTES = 100 * 1024;
const ENVELOPE_BYTES = 1024;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const rpc = (result: unknown) => size({ jsonrpc: "2.0", id: "r".repeat(256), result });
const mobile = (result: unknown) =>
  size({ type: "session.v2.reply", requestId: "\u0001".repeat(128), result });

function open(
  pages: Pages,
  sessionId: string,
  pending: Open["pending"],
  initialTurnsPage?: object,
) {
  return pages.open(
    { hostId: HOST, sessionId, ...(initialTurnsPage && { initialTurnsPage }) },
    { ...context, session: entry(sessionId), pending },
  );
}

function checkPage(result: unknown, budget: number) {
  expect(rpc(result)).toBeLessThanOrEqual(budget);
  expect(mobile(result)).toBeLessThanOrEqual(budget);
  expect(size(result) + ENVELOPE_BYTES).toBeLessThanOrEqual(budget);
}

const approvals = Array.from({ length: 45 }, (_, n) => ({
  turnId: run(22),
  itemId: String(n).padStart(400, "i"),
  requestId: String(n).padStart(400, "r"),
}));

const samples: [string, string, Open["pending"]][] = [
  ["多字节", "😀", nothingPending],
  ["换行", "a\n", nothingPending],
  ["控制字符", "\u0001", nothingPending],
  ["引号和反斜杠", '"\\', nothingPending],
  ["长审批标识", "😀", { questions: [], approvals }],
];

for (const [name, unit, pending] of samples) {
  test("摘要首屏按转义后的整包大小分页，续读与核心一致：" + name, () => {
    const h = home();
    const s = session(h, "open-page");
    const text = unit.repeat(3100);
    for (let n = 0; n < 23; n++) {
      const id = run(n);
      s.write([started(id), user(id, text), say(id, text), done(id, text)]);
    }
    const { pages } = reader(h);
    const snapshot = reference(h, s.id);
    const expected = expectedTurns(snapshot, "summary");
    expect(expected).toHaveLength(23);
    const original = plain(pending);
    const first = ok(OPEN, open(pages, s.id, pending, { limit: 20, itemsView: "summary" }));
    const implicit = ok(OPEN, open(pages, s.id, pending, { limit: 20 }));
    const defaults = ok(OPEN, open(pages, s.id, pending));
    const full = ok(OPEN, open(pages, s.id, pending, { limit: 20, itemsView: "full" }));
    const listed = turnsPage(pages, { sessionId: s.id, limit: 20 });
    for (const page of [first, implicit, defaults]) {
      checkPage(page, SUMMARY_BYTES);
      expect(page.session).toEqual(entry(s.id));
      expect(page.pending).toEqual(original);
      expect(page.turns.length).toBeGreaterThan(0);
      expect(plain(page.turns)).toEqual(expected.slice(0, page.turns.length));
      const limit = page === defaults ? limits.turnsPageDefault : 20;
      expect(page.turns.length).toBeLessThanOrEqual(limit);
      expect(Boolean(page.backwardsCursor)).toBe(page.turns.length < expected.length);
      if (page.turns.length < Math.min(limit, expected.length)) {
        const turns = expected.slice(0, page.turns.length + 1);
        expect(size({ ...page, turns }) + ENVELOPE_BYTES).toBeGreaterThan(SUMMARY_BYTES);
      }
    }
    expect(implicit.turns).toEqual(first.turns);
    if (name === "多字节") expect(first.turns).toHaveLength(20);
    else expect(first.turns.length).toBeLessThan(20);
    expect(first.backwardsCursor).toBeDefined();
    const all = [...first.turns];
    let cursor = first.backwardsCursor;
    while (cursor) {
      const next = turnsPage(pages, { sessionId: s.id, cursor, limit: 10 });
      checkPage(next, MiB);
      expect(next.data.length).toBeGreaterThan(0);
      all.push(...next.data);
      expect(all.length).toBeLessThanOrEqual(expected.length);
      cursor = next.nextCursor;
    }
    expect(plain(all)).toEqual(expected);

    checkPage(full, MiB);
    expect(full.pending).toEqual(original);
    expect(plain(full.turns)).toEqual(expectedTurns(snapshot, "full").slice(0, 20));
    expect(rpc(full)).toBeGreaterThan(SUMMARY_BYTES);
    checkPage(listed, MiB);
    expect(plain(listed.data)).toEqual(expected.slice(0, 20));
    if (name === "控制字符") expect(rpc(listed)).toBeGreaterThan(SUMMARY_BYTES);
  });
}

test("首轮摘要过大时可按条目读回，full 降为摘要时仍使用通用预算", () => {
  const h = home();
  const s = session(h, "oversized-summary");
  const id = run(0);
  s.write([
    started(id),
    { type: "error", runId: id, error: "\u0001".repeat(20_000) },
    blocks(id, "m", limits.itemsPageMax + 1),
  ]);
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const summary = openPage(pages, s.id);
  const full = openPage(pages, s.id, { itemsView: "full" });
  const turns = turnsPage(pages, { sessionId: s.id });
  const items = itemsPage(pages, { sessionId: s.id, turnId: id });
  checkPage(summary, SUMMARY_BYTES);
  expect(plain(summary.turns)).toEqual(expectedTurns(snapshot, "notLoaded"));
  expect(summary.backwardsCursor).toBeUndefined();
  for (const page of [full, turns, items]) {
    checkPage(page, MiB);
    expect(rpc(page)).toBeGreaterThan(SUMMARY_BYTES);
  }
  expect(plain(full.turns)).toEqual(expectedTurns(snapshot, "summary"));
  expect(turns.data).toEqual(full.turns);
  expect(plain(everyItem(pages, { sessionId: s.id, turnId: id }))).toEqual(
    expectedTurns(snapshot, "full")[0]!.items!,
  );
});

const requests = (unit: string) =>
  Array.from({ length: 64 }, (_, n) => {
    const id = unit.repeat(510) + n;
    return { turnId: id, itemId: id, requestId: id };
  });

function metadataOnly(emptyTurn: boolean) {
  const h = home();
  const s = session(h, "open-page");
  s.write([emptyTurn ? started(run(0)) : { type: "session_title", sessionId: s.id, title: "文" }]);
  return { ...reader(h), sessionId: s.id };
}

for (const emptyTurn of [false, true]) {
  test((emptyTurn ? "仅一个空轮" : "仅标题无轮") + "时固定部分超过 1 MiB 必须拒绝", () => {
    const { pages, sessionId } = metadataOnly(emptyTurn);
    const pending = { questions: requests("\u0001"), approvals: requests("\u0001") };
    const base = openPage(pages, sessionId, { itemsView: "full" });
    expect(base.turns).toHaveLength(emptyTurn ? 1 : 0);
    if (emptyTurn) expect(base.turns[0]!.items).toEqual([]);
    const oversized = { ...base, pending };
    sessionV3[OPEN].result.parse(oversized);
    expect(size(oversized)).toBeGreaterThan(MiB);
    for (const view of [undefined, "summary", "full", "notLoaded"]) {
      const read = open(pages, sessionId, pending, view ? { itemsView: view } : undefined);
      expect(read.status).toBe("tooLarge");
      expect(read).toEqual(
        emptyTurn ? { status: "tooLarge", turnId: run(0) } : { status: "tooLarge" },
      );
    }
  });
}

test("只有标题时，64 个多字节提问仅超过默认和显式摘要的首屏预算", () => {
  const { pages, sessionId } = metadataOnly(false);
  const pending = { questions: requests("文"), approvals: [] };
  const original = plain(pending);
  const full = ok(OPEN, open(pages, sessionId, pending, { itemsView: "full" }));
  const bare = ok(OPEN, open(pages, sessionId, pending, { itemsView: "notLoaded" }));
  checkPage(full, MiB);
  expect(bare).toEqual(full);
  expect(full.pending).toEqual(original);
  expect(full.turns).toEqual([]);
  expect(full.backwardsCursor).toBeUndefined();
  expect(size(full)).toBeGreaterThan(SUMMARY_BYTES);
  for (const first of [undefined, { itemsView: "summary" }]) {
    const read = open(pages, sessionId, pending, first);
    expect(read.status).toBe("tooLarge");
    expect(read).toEqual({ status: "tooLarge" });
  }
});

// 用合法标识补齐到指定的 JSON 字节数，覆盖仅差一个字节的边界。
function fillPending(base: Open, budget: number) {
  const pending = { questions: requests(""), approvals: requests("") };
  let left = budget - ENVELOPE_BYTES - size({ ...base, pending });
  for (const request of [...pending.questions, ...pending.approvals]) {
    for (const field of ["requestId", "itemId", "turnId"] as const) {
      const extra = Math.min(500 * 6, left);
      request[field] += "\u0001".repeat(Math.floor(extra / 6)) + "x".repeat(extra % 6);
      left -= extra;
    }
  }
  expect(left).toBe(0);
  sessionV3[OPEN].result.parse({ ...base, pending });
  expect(size({ ...base, pending }) + ENVELOPE_BYTES).toBe(budget);
  return pending;
}

test("无轮时不预扣游标，固定部分刚好装满时成功，多一字节报超限", () => {
  const { pages, sessionId } = metadataOnly(false);
  const base = openPage(pages, sessionId);
  const pending = fillPending(base, SUMMARY_BYTES);
  const exact = ok(OPEN, open(pages, sessionId, pending));
  expect(exact).toEqual({ ...base, pending });
  pending.questions[0]!.requestId += "x";
  const over = open(pages, sessionId, pending);
  expect(over.status).toBe("tooLarge");
});

test("空轮仍需为 items 数组留空间，连 notLoaded 都放不下时返回轮标识", () => {
  const { pages, sessionId } = metadataOnly(true);
  const first = { itemsView: "full" };
  const base = openPage(pages, sessionId, first);
  const pending = fillPending(base, MiB);
  expect(ok(OPEN, open(pages, sessionId, pending, first))).toEqual({ ...base, pending });
  pending.questions[0]!.requestId += "x";
  const reduced = ok(OPEN, open(pages, sessionId, pending, first));
  const bare = openPage(pages, sessionId, { itemsView: "notLoaded" });
  expect(reduced).toEqual({ ...bare, pending });
  const over = open(pages, sessionId, fillPending(bare, MiB + 1), first);
  expect(over.status).toBe("tooLarge");
  expect(over).toEqual({ status: "tooLarge", turnId: run(0) });
});

test("首屏只为实际需要的续读游标留空间，预算不足不返回空页", () => {
  const h = home();
  const s = session(h, "cursor");
  s.write([started(run(0)), started(run(1))]);
  const { pages } = reader(h);
  const first = { itemsView: "summary", limit: 1 };
  const base = openPage(pages, s.id, first);
  const pending = fillPending(base, SUMMARY_BYTES);
  const exact = ok(OPEN, open(pages, s.id, pending, first));
  checkPage(exact, SUMMARY_BYTES);
  expect(exact.turns).toEqual(base.turns);
  expect(exact.backwardsCursor).toBeDefined();
  const rest = turnsPage(pages, { sessionId: s.id, cursor: exact.backwardsCursor });
  expect(rest.data.map((turn) => turn.turnId)).toEqual([run(0)]);
  const bare = openPage(pages, s.id, { itemsView: "notLoaded", limit: 1 });
  const over = open(pages, s.id, fillPending(bare, SUMMARY_BYTES + 1), first);
  expect(over.status).toBe("tooLarge");
  expect(over).toEqual({ status: "tooLarge", turnId: run(1) });
});

test("查询抛出的数据库异常原样传递", () => {
  const { pages, db, sessionId } = metadataOnly(true);
  openPage(pages, sessionId);
  const failure = new Error("合成的数据库错误");
  db.all = () => {
    throw failure;
  };
  let caught;
  try {
    open(pages, sessionId, nothingPending);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
});
