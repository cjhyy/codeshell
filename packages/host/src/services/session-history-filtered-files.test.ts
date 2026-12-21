import { afterEach, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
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
  openPage,
} from "./session-history-pages.fixture.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import { readSessionHistoryItems } from "./session-history-read.js";

afterEach(cleanupHistoryFixtures);
const cwd = "/sample",
  sessionId = "filters",
  turnId = "original",
  itemId = turnId + ":fileChange:turn";
const first = cwd + "/one/a",
  second = cwd + "/two/a",
  bad = cwd + "/a\tb";
const prefix = "界".repeat(23000);
const file = (path: string, tail: string) => ({
  path,
  diff: prefix + tail,
  status: "modified",
  added: 2,
  removed: 1,
});
const change = (capturedAt: number, files: unknown[]) => ({
  type: "turn_diff",
  cwd,
  turnId,
  runId: turnId,
  capturedAt,
  files,
  trackedPaths: [first, bad, second],
  toolCallIds: ["call"],
  omissions: [
    { path: bad, reason: "bad" },
    { path: cwd + "/three", reason: "limit" },
  ],
  complete: true,
  captureSource: {
    kind: "git",
    scope: "turn-files",
    branch: null,
    worktree: cwd,
    repository: cwd,
    commit: "a".repeat(40),
  },
});
function setup() {
  const h = home(),
    s = session(h, sessionId);
  let db = reader(h);
  s.write([started(turnId), user(turnId, "request")]);
  function range(path: string, offset = 69000) {
    const response = readSessionHistoryItems(
      db.index,
      h.root,
      {
        hostId: HOST,
        sessionId,
        turnId,
        itemIds: [itemId],
        range: { field: "diff", path, offset, length: 64 },
      },
      context,
    );
    if (response.status !== "ok") throw Error(response.status);
    return response.result.range;
  }
  function open() {
    const turn = openPage(db.pages, sessionId, { itemsView: "full" }).turns[0]!;
    const row = turn.items!.find((i) => i.itemId === itemId);
    if (row?.type !== "fileChange") throw Error("missing item");
    return { row, stats: turn.stats.changedFiles };
  }
  return {
    open,
    range,
    s,
    rebuild() {
      db.index.close();
      unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
      db = reader(h);
    },
  };
}
test("invalid files in the first and middle positions cannot hide or redirect same-basename patches", () => {
  const f = setup(),
    input = change(1, [
      file(bad, "hidden"),
      file(first, "甲"),
      null,
      file(cwd + "/bad\u202e", "hidden"),
      file(second, "乙"),
    ]);
  f.s.write([input, input]);
  const before = f.open();
  expect(before.stats).toEqual({ count: 2, names: [first, second], added: 4, removed: 2 });
  expect(before.row).toMatchObject({
    complete: false,
    filesTruncated: true,
    trackedPaths: [first, second],
    captureSource: { kind: "unavailable" },
    omissions: [{ path: cwd + "/three", reason: "limit" }],
  });
  expect(JSON.stringify(before)).not.toContain("hidden");
  expect(f.range(first)).toMatchObject({ text: "甲" });
  expect(f.range(second)).toMatchObject({ text: "乙" });
  expect(f.range(bad, 0)).toEqual({ status: "missing" });
  f.s.write([change(3, [file(second, "新")]), input, done(turnId)]);
  const after = f.open();
  expect(after.row.ordinal).toBe(before.row.ordinal);
  expect(after.stats!.names).toEqual([second]);
  f.rebuild();
  expect(f.open()).toEqual(after);
  expect(f.range(first)).toEqual({ status: "missing" });
  expect(f.range(second)).toMatchObject({ text: "新" });
});
test("ambiguous paths and overflowing counts do not grant a selector or suppress later valid files", () => {
  const f = setup();
  f.s.write([
    change(5, [
      file(first, "a"),
      file(cwd + "/keep", "b"),
      file(first, "c"),
      { ...file(cwd + "/over", "x"), added: Number.MAX_SAFE_INTEGER },
      file(second, "d"),
    ]),
  ]);
  expect(f.open().stats).toEqual({
    count: 2,
    names: [cwd + "/keep", second],
    added: 4,
    removed: 2,
  });
  expect(f.range(first)).toEqual({ status: "missing" });
  expect(f.range(second)).toMatchObject({ text: "d" });
});
