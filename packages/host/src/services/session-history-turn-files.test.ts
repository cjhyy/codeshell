import { readPublishedOutputStream } from "@cjhyy/code-shell-core/internal";
import { afterEach, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { sessionV3, type SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  home,
  session,
  reader,
  started,
  user,
  done,
  HOST,
  context,
  itemsPage,
  openPage,
  MiB,
} from "./session-history-pages.fixture.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import { readSessionHistoryItems } from "./session-history-read.js";

afterEach(cleanupHistoryFixtures);
const cwd = "/fixture/repo",
  path = cwd + "/源.ts",
  sessionId = "files",
  turnId = "one",
  id = turnId + ":fileChange:turn";
const at = { hostId: HOST, sessionId },
  address = { ...at, turnId, itemIds: [id] };
const file = (path: string, diff: string) => ({
  path,
  diff,
  status: "modified",
  added: 1,
  removed: 2,
});
const change = (time: number, extra: object = {}) => ({
  type: "turn_diff",
  runId: turnId,
  turnId,
  cwd,
  capturedAt: time,
  files: [file(path, "old")],
  complete: true,
  trackedPaths: [path],
  toolCallIds: ["t"],
  omissions: [],
  ...extra,
});
const schema = sessionV3["session-v2/items/read"];
function testSession() {
  const h = home(),
    s = session(h, sessionId);
  s.write([started(turnId), user(turnId, "go")]);
  let current = reader(h);
  function read(extra: object = {}, envelope = 1024) {
    const reply = readSessionHistoryItems(
      current.index,
      h.root,
      { ...address, ...extra },
      { ...context, historyEnvelopeBytes: envelope },
    );
    if (reply.status !== "ok") throw Error(reply.status);
    expect(Buffer.byteLength(JSON.stringify(reply.result))).toBe(reply.bytes);
    expect(reply.bytes + envelope).toBeLessThanOrEqual(MiB);
    return schema.result.parse(reply.result);
  }
  function sequence(time: number) {
    let seq: number | undefined;
    readPublishedOutputStream(h.root, sessionId, {}, ({ event, through }) => {
      if (event.type === "turn_diff" && event.capturedAt === time) seq = through.sequence;
    });
    if (seq === undefined) throw Error("missing published capture");
    return seq;
  }
  return {
    s,
    read,
    sequence,
    get pages() {
      return current.pages;
    },
    reopen(rebuild: boolean) {
      current.index.close();
      if (rebuild) unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
      current = reader(h);
    },
    diff: (path: string, offset = 0) =>
      read({ range: { field: "diff", path, offset, length: 64 } }).range,
    open: () => openPage(current.pages, sessionId, { itemsView: "full" }),
  };
}
test("SQLite restart and rebuild replace effective diff selectors, preserve position and advance the journal past ignored captures", () => {
  const f = testSession(),
    large = "界".repeat(25000);
  f.s.write([
    change(10, { files: [file(path, large + "a")] }),
    done(turnId),
    started("two"),
    user("two", "new"),
  ]);
  const first = f.open(),
    card = f.read().data[0]!;
  expect(f.diff(path, 75000)).toMatchObject({ text: "a" });
  f.reopen(false);
  const refresh = (t: number, extra: object) =>
    change(t, { ...extra, runId: "two", timestamp: 900 + t });
  f.s.write([
    refresh(30, { files: [file(path, large + "b")] }),
    refresh(12, {}),
    refresh(42, { turnId: "unknown", files: [] }),
  ]);
  const latest = f.read().data[0]!;
  expect(latest).toMatchObject({
    ordinal: card.ordinal,
    ordinalInFrame: card.ordinalInFrame,
    updatedOrdinal: f.sequence(30),
    capturedAt: 30,
  });
  expect(f.diff(path, 75000)).toMatchObject({ text: "b" });
  const next = f.open();
  expect(next.watermark).toBeGreaterThan(first.watermark);
  expect(next.watermark).toBe(f.sequence(42));
  expect(next.turns[0]!.stats.changedFiles).toBeUndefined();
  expect(next.turns[1]!.stats.changedFiles).toMatchObject({ count: 1, names: [path] });
  f.reopen(true);
  expect(f.open().turns).toEqual(next.turns);
  expect(f.diff(path, 75000)).toMatchObject({ text: "b" });
  f.s.write([refresh(40, { files: [] }), refresh(35, {})]);
  for (const rebuild of [false, true]) {
    f.reopen(rebuild);
    expect(f.diff(path)).toEqual({ status: "missing" });
    expect(f.read().data[0]).toMatchObject({
      ordinal: card.ordinal,
      updatedOrdinal: f.sequence(40),
      files: [],
    });
    expect(f.open().turns[1]!.stats.changedFiles).toEqual({
      count: 0,
      names: [],
      added: 0,
      removed: 0,
    });
  }
});
test("large execution evidence uses complete escaped rows, controlled continuation and no patch bodies on listings or changes", () => {
  const f = testSession(),
    before = f.open();
  const trackedPaths = Array.from({ length: 512 }, (_, i) => cwd + "/" + i + '界😀"\\'.repeat(400));
  const omissions = trackedPaths.slice(1).map((path) => ({ path, reason: "file limit" }));
  const toolCallIds = Array.from({ length: 4096 }, (_, i) => "tool-" + i);
  f.s.write([
    change(8, {
      files: [file(trackedPaths[0]!, "private patch")],
      trackedPaths,
      omissions,
      complete: false,
      toolCallIds,
    }),
  ]);
  const first = f.open().turns[0]!.items!.at(-1)!;
  expect(first).toMatchObject({
    fileWindow: { offset: 0, total: 512 + 512 + 4096 },
    omitted: 511,
    complete: false,
  });
  const changes = f.pages.changes(
    { ...at, since: before.watermark, incarnation: before.incarnation },
    context,
  );
  if (changes.status !== "ok" || changes.result.reset) throw Error("lost change");
  expect(changes.result.items).toEqual([first]);
  for (const deferOutput of [true, false]) {
    const row = itemsPage(f.pages, { sessionId, turnId, deferOutput }).data.at(-1)!;
    expect(row).toEqual(first);
    expect(JSON.stringify(row)).not.toContain("private patch");
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(65536);
  }
  const rows = (item: SessionItemOf<"fileChange">) => [
    ...(item.files ?? []),
    ...(item.omissions ?? []),
    ...(item.trackedPaths ?? []),
    ...(item.toolCallIds ?? []),
  ];
  const collected: unknown[] = [];
  while (collected.length < 512 + 512 + 4096) {
    const page = f.read(
      { filePage: { offset: collected.length, updatedOrdinal: first.updatedOrdinal } },
      MiB - 96 * 1024,
    ).data[0]!;
    if (page.type !== "fileChange") throw Error("wrong type");
    expect(page.fileWindow).toEqual({ offset: collected.length, total: 512 + 512 + 4096 });
    expect(rows(page).length).toBeGreaterThan(0);
    collected.push(...rows(page));
  }
  expect(collected).toEqual([
    { path: trackedPaths[0], status: "modified", added: 1, removed: 2, diffDeferred: true },
    ...omissions,
    ...trackedPaths,
    ...toolCallIds,
  ]);
  expect(f.diff(trackedPaths[0]!)).toMatchObject({ text: "private patch" });
  f.s.write([change(10, { files: [] })]);
  expect(() => f.read({ filePage: { offset: 2, updatedOrdinal: first.updatedOrdinal } })).toThrow(
    "invalid",
  );
  expect(
    schema.params.safeParse({
      ...address,
      filePage: { offset: 0, updatedOrdinal: 2 },
      range: { field: "diff", path, offset: 0, length: 5 },
    }).success,
  ).toBe(false);
});
test("even an undated execution capture without a call reference defers the patch on every public listing", () => {
  const f = testSession(),
    before = f.open();
  f.s.write([change(0, { capturedAt: undefined, trackedPaths: [], toolCallIds: [] })]);
  const resumed = f.pages.changes(
    { ...at, since: before.watermark, incarnation: before.incarnation },
    context,
  );
  if (resumed.status !== "ok" || resumed.result.reset) throw Error("lost update");
  for (const card of [
    resumed.result.items[0],
    f.open().turns[0]!.items!.at(-1),
    itemsPage(f.pages, { sessionId, turnId }).data.at(-1),
  ]) {
    expect(card).toMatchObject({ files: [{ path, diffDeferred: true }] });
    expect(JSON.stringify(card)).not.toContain('"old"');
  }
  expect(f.diff(path)).toMatchObject({ text: "old" });
});
test("a window cut inside 512 files is marked, retains complete paths and never addresses the replaced file at that slot", () => {
  const f = testSession();
  const trackedPaths = Array.from({ length: 512 }, (_, i) => cwd + "/目录/文件-" + i);
  const target = trackedPaths.at(-1)!;
  const files = trackedPaths.map((p, i) => file(p, i === 511 ? "末尾补丁" : "a".repeat(600)));
  f.s.write([change(20, { trackedPaths, files })]);
  const first = f.open().turns[0]!.items!.at(-1)!;
  if (first.type !== "fileChange") throw Error("no capture");
  expect(first).toMatchObject({ filesTruncated: true, fileWindow: { offset: 0, total: 1025 } });
  expect(first.files?.length).toBe(128);
  expect(
    f.read({ filePage: { offset: 511, updatedOrdinal: first.updatedOrdinal } }).data[0],
  ).toMatchObject({ files: [{ path: target, diffDeferred: true }] });
  expect(f.diff(target)).toMatchObject({ text: "末尾补丁" });
  f.s.write([
    change(30, { files: [file(target, "替换后的补丁")], trackedPaths: [target] }),
    change(25, { trackedPaths, files }),
  ]);
  expect(f.diff(target)).toMatchObject({ text: "替换后的补丁" });
  expect(f.diff(trackedPaths[0]!)).toEqual({ status: "missing" });
  expect(f.open().turns[0]!.stats.changedFiles).toEqual({
    names: [target],
    count: 1,
    added: 1,
    removed: 2,
  });
});
