/**
 * 回包信封的实际开销由受信任的传输层给出（`historyEnvelopeBytes`）。桌面与 Hub
 * 的合法 JSON-RPC id 是 256 个字符，全为控制字符时信封转义后为 1571 字节，
 * 多于读取端原先固定预留的 1024 字节。仅使用合成数据。
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  sessionItemLimits as limits,
  sessionV3,
  type SessionItem,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { HistoryRange } from "./session-history-detail.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import {
  HOST,
  MiB,
  call,
  cleanupHistoryFixtures,
  context,
  done,
  entry,
  expectedTurns,
  home,
  itemsPage,
  nothingPending,
  ok,
  plain,
  reader,
  reference,
  result,
  run,
  say,
  session,
  started,
  turnsPage,
  user,
  type Home,
} from "./session-history-pages.fixture.js";
import type { HistoryRead } from "./session-history-pages.js";
import { readSessionHistoryItems } from "./session-history-read.js";

afterEach(cleanupHistoryFixtures);

const OPEN = "session-v2/sessions/open";
const READ = "session-v2/items/read";
type Open = SessionV3Result<typeof OPEN>;
type ItemsRead = SessionV3Result<typeof READ>;
const SUMMARY = 100 * 1024;
const NARROW = 1024;
const WIDE = 1571;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** 真实的 JSON-RPC 回包：256 个控制字符的 id，信封恰为 1571 字节。 */
const wide = (result: unknown) => size({ jsonrpc: "2.0", id: "\u0001".repeat(256), result });
const at = (historyEnvelopeBytes?: unknown) => ({
  ...context,
  ...(historyEnvelopeBytes !== undefined && {
    historyEnvelopeBytes: historyEnvelopeBytes as number,
  }),
});
const BODY = "x".repeat(limits.largeField);
const command = (runId: string, n: number, text: string) => {
  const id = "call-" + String(n).padStart(2, "0");
  return [call(runId, id), result(runId, id, text)];
};

function readItems(
  f: { index: SessionHistoryIndex; h: Home },
  address: { sessionId: string; turnId: string },
  itemIds: string[],
  envelope?: unknown,
  range?: HistoryRange,
): HistoryRead<ItemsRead> {
  return readSessionHistoryItems(
    f.index,
    f.h.root,
    { hostId: HOST, ...address, itemIds, ...(range && { range }) },
    at(envelope),
  );
}
function readOk(read: HistoryRead<ItemsRead>): ItemsRead {
  if (read.status !== "ok") throw new Error("read failed: " + JSON.stringify(read));
  sessionV3[READ].result.parse(read.result);
  expect(read.bytes).toBe(size(read.result));
  return read.result;
}

test("实际信封就是 1571 字节，超过原先固定预留的 1024", () => {
  expect(wide({}) - size({})).toBe(WIDE);
  expect(wide("结果") - size("结果")).toBe(WIDE);
});

test("摘要首屏：默认预留下装满的页在 1571 信封里超限，传入实际开销后拆页且重组一致", () => {
  const h = home();
  const s = session(h, "open-fill");
  const text = "t".repeat(300);
  for (let n = 0; n < 90; n++) {
    const id = run(n);
    s.write([started(id), user(id, text), say(id, text), done(id, text)]);
  }
  const { pages } = reader(h);
  const expected = expectedTurns(reference(h, s.id), "summary");
  // 用标题和一条待处理审批的标识长度调节固定部分，直到默认预留下的首屏落进两种预留之间。
  const open = (pad: number, envelope?: number) =>
    pages.open(
      { hostId: HOST, sessionId: s.id, initialTurnsPage: { limit: 100 } },
      {
        ...at(envelope),
        session: { ...entry(s.id), title: "t".repeat(Math.min(pad, 512)) },
        pending: {
          questions: [],
          approvals: [
            {
              turnId: run(0),
              requestId: "r".repeat(1 + Math.min(511, Math.max(0, pad - 512))),
              itemId: "i".repeat(1 + Math.max(0, pad - 1023)),
            },
          ],
        },
      },
    );
  let pad = 0;
  let first: Open | undefined;
  for (; pad < 1534 && !first; pad++) {
    const read = open(pad);
    if (read.status === "ok" && read.bytes > SUMMARY - WIDE && read.bytes <= SUMMARY - NARROW)
      first = ok(OPEN, read);
  }
  pad--;
  if (!first) throw new Error("no fixed part filled the summary page");
  expect(first.turns.length).toBeLessThan(90);
  // 这正是要修的缺口：按 1024 预留合格的页，装进真实信封后超过 100 KiB。
  expect(wide(first)).toBeGreaterThan(SUMMARY);

  for (const same of [NARROW, 0, 1]) {
    const again = open(pad, same);
    if (again.status !== "ok") throw new Error(again.status);
    expect(again.bytes).toBe(size(first));
    expect(again.result.turns).toEqual(first.turns);
  }

  const read = open(pad, WIDE);
  if (read.status !== "ok") throw new Error(JSON.stringify(read));
  const fitted = ok(OPEN, read);
  expect(read.bytes + WIDE).toBeLessThanOrEqual(SUMMARY);
  expect(wide(fitted)).toBeLessThanOrEqual(SUMMARY);
  expect(fitted.turns.length).toBeGreaterThan(0);
  expect(fitted.turns.length).toBeLessThan(first.turns.length);
  expect(fitted.session).toEqual(first.session);
  expect(fitted.pending).toEqual(first.pending);
  expect(fitted.watermark).toBe(first.watermark);

  const all = [...fitted.turns];
  let cursor = fitted.backwardsCursor;
  expect(cursor).toBeDefined();
  const wideContext = at(WIDE);
  while (cursor) {
    const next = turnsPage(pages, { sessionId: s.id, cursor, limit: 100 }, wideContext);
    expect(next.data.length).toBeGreaterThan(0);
    expect(wide(next)).toBeLessThanOrEqual(MiB);
    all.push(...next.data);
    expect(all.length).toBeLessThanOrEqual(expected.length);
    cursor = next.nextCursor;
  }
  expect(plain(all)).toEqual(expected);
});

test("条目分页与批量读取：恰好装满 1 MiB 的一轮在 1571 信封下拆页、拆批，重组一致", () => {
  const h = home();
  const s = session(h, "items-fill");
  const turnId = run(0);
  const address = { sessionId: s.id, turnId };
  s.write([started(turnId), user(turnId, "request")]);
  for (let n = 0; n < 15; n++) s.write(command(turnId, n, BODY));
  const f = { ...reader(h), h };
  const before = itemsPage(f.pages, { ...address, limit: 200 }).data;
  expect(before).toHaveLength(16);
  // 最后一条的输出长度使数组内容落在两种预留都可区分的区间中部。
  const fixed = size(before.at(-1)) - limits.largeField;
  const target = MiB - 1475;
  s.write(command(turnId, 15, "x".repeat(target - (size(before) - 2) - 1 - fixed)));

  const narrow = itemsPage(f.pages, { ...address, limit: 200 });
  const inner = size(narrow.data) - 2;
  expect(inner).toBeGreaterThan(MiB - 1594);
  expect(inner).toBeLessThanOrEqual(MiB - 1355);
  expect(narrow.data).toHaveLength(17);
  expect(narrow.nextCursor).toBeUndefined();
  expect(wide(narrow)).toBeGreaterThan(MiB);

  const wideContext = at(WIDE);
  const head = itemsPage(f.pages, { ...address, limit: 200 }, wideContext);
  expect(head.data).toHaveLength(16);
  expect(wide(head)).toBeLessThanOrEqual(MiB);
  expect(head.nextCursor).toBeDefined();
  const tail = itemsPage(f.pages, { ...address, limit: 200, cursor: head.nextCursor }, wideContext);
  expect(tail.nextCursor).toBeUndefined();
  expect([...head.data, ...tail.data]).toEqual(narrow.data);

  const ids = narrow.data.map((item) => item.itemId);
  const batch = readOk(readItems(f, address, ids));
  expect(batch.data).toEqual(narrow.data);
  expect(wide(batch)).toBeGreaterThan(MiB);
  expect(readOk(readItems(f, address, ids, NARROW))).toEqual(batch);
  // 合计超限时明确要求拆批，不把没返回的条目记成缺项。
  expect(readItems(f, address, ids, WIDE)).toEqual({ status: "tooLarge", turnId });
  const halves = [ids.slice(0, 9), ids.slice(9)].map((part) => {
    const read = readItems(f, address, part, WIDE);
    const half = readOk(read);
    expect(size(half) + WIDE).toBeLessThanOrEqual(MiB);
    expect(wide(half)).toBeLessThanOrEqual(MiB);
    expect(half.missing).toEqual([]);
    return half.data;
  });
  expect(halves.flat()).toEqual(narrow.data);
});

test("轮分页：第二轮在 1024 预留下放得进、1571 下放不进时留到下一页，视图仍是 full", () => {
  const h = home();
  const s = session(h, "turns-fill");
  const first = run(0);
  s.write([started(first), user(first, "request")]);
  for (let n = 0; n < 13; n++) s.write(command(first, n, BODY));
  s.write([say(first, "done"), done(first, "done")]);
  const { pages } = reader(h);
  const list = (envelope?: number, cursor?: string) =>
    turnsPage(
      pages,
      { sessionId: s.id, itemsView: "full", sortDirection: "asc", limit: 2, cursor },
      at(envelope),
    );
  const [alone] = list().data;
  const commandBytes = size(alone!.items!.find((item) => item.type === "commandExecution"));
  const frame = size(alone) - 13 * commandBytes;
  const second = run(1);
  const target = MiB - 1547;
  const output = target - size(alone) - 1 - frame - 3 * commandBytes + limits.largeField;
  s.write([started(second), user(second, "request")]);
  s.write([...command(second, 0, BODY), ...command(second, 1, BODY)]);
  s.write(command(second, 2, "x".repeat(output)));
  s.write([say(second, "done"), done(second, "done")]);

  const narrow = list();
  const inner = size(narrow.data) - 2;
  expect(inner).toBeGreaterThan(MiB - 1739);
  expect(inner).toBeLessThanOrEqual(MiB - 1355);
  expect(narrow.data.map((turn) => [turn.turnId, turn.itemsView])).toEqual([
    [first, "full"],
    [second, "full"],
  ]);
  expect(narrow.nextCursor).toBeUndefined();
  expect(wide(narrow)).toBeGreaterThan(MiB);
  expect(list(NARROW).data).toEqual(narrow.data);

  const head = list(WIDE);
  expect(head.data.map((turn) => [turn.turnId, turn.itemsView])).toEqual([[first, "full"]]);
  expect(wide(head)).toBeLessThanOrEqual(MiB);
  expect(head.nextCursor).toBeDefined();
  const tail = list(WIDE, head.nextCursor);
  expect(wide(tail)).toBeLessThanOrEqual(MiB);
  expect(tail.nextCursor).toBeUndefined();
  expect([...head.data, ...tail.data]).toEqual(narrow.data);
});

test("范围读取：转义后会用尽剩余空间的正文按实际信封缩短，逐段续读拼回原文", () => {
  const h = home();
  const s = session(h, "range-fill");
  const turnId = run(0);
  const address = { sessionId: s.id, turnId };
  const body = "\u0001".repeat(200_000) + "尾";
  s.write([started(turnId), user(turnId, "request"), say(turnId, body), done(turnId, body)]);
  const f = { ...reader(h), h };
  const reply = itemsPage(f.pages, address).data.find((item) => item.type === "agentMessage")!;
  const range = (offset: number): HistoryRange => ({
    field: "text",
    offset,
    length: limits.readRangeBytes,
  });
  const part = (envelope: number | undefined, offset: number) => {
    const read = readItems(f, address, [reply.itemId], envelope, range(offset));
    const value = readOk(read);
    if (value.range?.status !== "ok") throw new Error(JSON.stringify(value.range));
    return { value, range: value.range, bytes: size(value) };
  };

  const narrow = part(undefined, 0);
  expect(narrow.range.end).toBe(false);
  expect(narrow.bytes).toBeLessThanOrEqual(MiB - NARROW);
  expect(narrow.bytes).toBeGreaterThan(MiB - NARROW - 8);
  expect(wide(narrow.value)).toBeGreaterThan(MiB);
  expect(part(NARROW, 0).value).toEqual(narrow.value);

  let offset = 0;
  let text = "";
  for (let pages = 0; ; pages++) {
    expect(pages).toBeLessThan(8);
    const next = part(WIDE, offset);
    expect(next.bytes + WIDE).toBeLessThanOrEqual(MiB);
    expect(wide(next.value)).toBeLessThanOrEqual(MiB);
    expect(next.range.offset).toBe(offset);
    expect(next.range.totalLength).toBe(Buffer.byteLength(body));
    expect(next.range.text.length).toBeGreaterThan(0);
    if (!pages) expect(next.range.text.length).toBeLessThan(narrow.range.text.length);
    text += next.range.text;
    offset += Buffer.byteLength(next.range.text);
    if (next.range.end) break;
  }
  expect(text).toBe(body);
});

function small() {
  const h = home();
  const s = session(h, "small");
  const turnId = run(0);
  s.write([started(turnId), user(turnId, "request")]);
  s.write(command(turnId, 0, BODY));
  s.write([say(turnId, "done"), done(turnId, "done")]);
  const f = { ...reader(h), h };
  const address = { sessionId: s.id, turnId };
  const items = itemsPage(f.pages, address).data;
  const tool = items.find((item) => item.type === "commandExecution")!;
  const openAt = (envelope?: unknown, initialTurnsPage?: object) =>
    f.pages.open(
      { hostId: HOST, sessionId: s.id, ...(initialTurnsPage && { initialTurnsPage }) },
      { ...at(envelope), session: entry(s.id), pending: nothingPending },
    );
  /** 五种读取：首屏、轮、条目、批读、范围。 */
  const every = (envelope: unknown): HistoryRead<unknown>[] => [
    openAt(envelope),
    f.pages.turns({ hostId: HOST, sessionId: s.id }, at(envelope)),
    f.pages.items({ hostId: HOST, ...address }, at(envelope)),
    readItems(f, address, [tool.itemId], envelope),
    readItems(f, address, [tool.itemId], envelope, { field: "result", offset: 0, length: 16 }),
  ];
  return { ...f, s, turnId, address, items, tool, openAt, every };
}

test("空间不足时单条先缩成预览，连预览也放不下就明确超限，不返回空页", () => {
  const f = small();
  const tight = MiB - 3000;
  const shown = (item: SessionItem) => (item as { result: { text: string } }).result.text.length;
  expect(shown(f.tool)).toBe(limits.largeField);

  const read = readOk(readItems(f, f.address, [f.tool.itemId], tight));
  expect(size(read) + tight).toBeLessThanOrEqual(MiB);
  expect(read.data[0]).toMatchObject({
    itemId: f.tool.itemId,
    result: { truncated: true, totalLength: limits.largeField },
  });
  expect(shown(read.data[0]!)).toBeLessThan(limits.largeField);

  const tightContext = at(tight);
  const listed = itemsPage(f.pages, { ...f.address, limit: 200 }, tightContext);
  expect(size(listed) + tight).toBeLessThanOrEqual(MiB);
  expect(listed.data.length).toBeGreaterThan(0);
  const rest = [...listed.data];
  for (let cursor = listed.nextCursor; cursor; ) {
    const next = itemsPage(f.pages, { ...f.address, limit: 200, cursor }, tightContext);
    expect(next.data.length).toBeGreaterThan(0);
    expect(size(next) + tight).toBeLessThanOrEqual(MiB);
    rest.push(...next.data);
    cursor = next.nextCursor;
  }
  expect(rest.map((item) => item.itemId)).toEqual(f.items.map((item) => item.itemId));

  // 摘要首屏只有 100 KiB：同一个信封在轮分页还够用，在首屏已经放不下。
  expect(f.openAt(SUMMARY)).toEqual({ status: "tooLarge", turnId: f.turnId });
  expect(f.openAt(SUMMARY, { itemsView: "summary" })).toMatchObject({ status: "tooLarge" });
  expect(f.openAt(SUMMARY, { itemsView: "notLoaded" }).status).toBe("ok");
  expect(f.pages.turns({ hostId: HOST, sessionId: f.s.id }, at(SUMMARY)).status).toBe("ok");

  // 只剩 100 字节时，32 字节的缺项回包仍然放得下，不因保守估算被拒。
  expect(readOk(readItems(f, f.address, ["absent"], MiB - 100))).toEqual({
    data: [],
    missing: ["absent"],
  });
  for (const envelope of [MiB - 20, MiB, MiB + 1, Number.MAX_SAFE_INTEGER]) {
    const [open, turns, items, batch, range] = f.every(envelope);
    expect(open).toEqual({ status: "tooLarge", turnId: f.turnId });
    expect(turns).toEqual({ status: "tooLarge", turnId: f.turnId });
    expect(items).toEqual({
      status: "tooLarge",
      turnId: f.turnId,
      itemId: f.items[0]!.itemId,
    });
    expect(batch).toEqual({ status: "tooLarge", turnId: f.turnId, itemId: f.tool.itemId });
    expect(range).toEqual({ status: "tooLarge", turnId: f.turnId, itemId: f.tool.itemId });
    expect(readItems(f, f.address, ["absent"], envelope)).toEqual({
      status: "tooLarge",
      turnId: f.turnId,
    });
    expect(readItems(f, f.address, [f.tool.itemId, "absent"], envelope)).toMatchObject({
      status: "tooLarge",
    });
  }
});

test("空页也核对预算：放得下时是不带游标的空数组，放不下时明确超限", () => {
  const f = small();
  const none = { hostId: HOST, sessionId: f.s.id, parentItemId: "no-such-parent" };
  for (const envelope of [undefined, NARROW, WIDE]) {
    const read = f.pages.items(none, at(envelope));
    expect(read).toEqual({ status: "ok", result: { data: [] }, bytes: 11 });
    const missing = readOk(readItems(f, f.address, ["absent"], envelope));
    expect(missing).toEqual({ data: [], missing: ["absent"] });
  }
  for (const envelope of [MiB - 5, MiB, Number.MAX_SAFE_INTEGER])
    expect(f.pages.items(none, at(envelope))).toEqual({ status: "tooLarge" });

  // 只有会话记录、没有任何轮的首屏和轮分页。
  const h = home();
  const quiet = session(h, "quiet");
  quiet.write([{ type: "session_title", title: "Synthetic" }]);
  const { pages } = reader(h);
  const open = (envelope?: number) =>
    pages.open(
      { hostId: HOST, sessionId: quiet.id },
      { ...at(envelope), session: entry(quiet.id), pending: nothingPending },
    );
  const turns = (envelope?: number) =>
    pages.turns({ hostId: HOST, sessionId: quiet.id }, at(envelope));
  for (const envelope of [undefined, WIDE]) {
    expect(ok(OPEN, open(envelope))).toMatchObject({ turns: [], pending: nothingPending });
    expect(turns(envelope)).toEqual({ status: "ok", result: { data: [] }, bytes: 11 });
  }
  for (const envelope of [SUMMARY, MiB]) expect(open(envelope)).toEqual({ status: "tooLarge" });
  expect(turns(MiB)).toEqual({ status: "tooLarge" });
  const fixed = ok(OPEN, open());
  const exact = SUMMARY - size(fixed);
  expect(open(exact)).toEqual({ status: "ok", result: fixed, bytes: size(fixed) });
  expect(open(exact + 1)).toEqual({ status: "tooLarge" });
});

for (const remaining of [10, 11, 12, 120, 330, 331, 332]) {
  test(`扣除信封剩余 ${remaining} 字节时，空列表只计正文，首行放不下仍拒绝`, () => {
    const h = home();
    const s = session(h, "quiet");
    s.write([{ type: "session_title", title: "Synthetic" }]);
    const { pages } = reader(h);
    const address = { hostId: HOST, sessionId: s.id };
    const budget = at(MiB - remaining);
    const turns = pages.turns(address, budget);
    const items = pages.items(address, budget);

    const turnId = run(0);
    const itemId = "first";
    s.write([started(turnId), { ...user(turnId, "request"), clientMessageId: itemId }]);
    expect(pages.turns(address, budget)).toEqual({ status: "tooLarge", turnId });
    expect(pages.items(address, budget)).toEqual({ status: "tooLarge", turnId, itemId });

    const none = { ...address, parentItemId: "no-such-parent" };
    const empty =
      remaining < 11
        ? { status: "tooLarge" as const }
        : { status: "ok" as const, bytes: 11, result: { data: [] } };
    expect([
      turns,
      items,
      pages.items(none, budget),
      pages.items({ ...none, turnId }, budget),
    ]).toStrictEqual([empty, empty, empty, empty]);
  });
}

test("非法的信封值在投影前拒绝，公开参数里也带不进来", () => {
  const f = small();
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    for (const bad of [-1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, "1571", null, {}, true])
      for (const read of f.every(bad))
        expect(read).toEqual({ status: "invalid", reason: "context" });
    const smuggled = { hostId: HOST, sessionId: f.s.id, historyEnvelopeBytes: 0 };
    const refused = { status: "invalid", reason: "params" } as const;
    expect(
      f.pages.open(smuggled, { ...context, session: entry(f.s.id), pending: nothingPending }),
    ).toEqual(refused);
    expect(f.pages.turns(smuggled, context)).toEqual(refused);
    expect(f.pages.items(smuggled, context)).toEqual(refused);
    expect(
      readSessionHistoryItems(
        f.index,
        f.h.root,
        { ...smuggled, turnId: f.turnId, itemIds: [f.tool.itemId] },
        context,
      ),
    ).toEqual(refused);
    expect(project).not.toHaveBeenCalled();
    for (const read of f.every(WIDE)) expect(read.status).toBe("ok");
    expect(project).toHaveBeenCalledTimes(5);
  } finally {
    project.mockRestore();
  }
});
