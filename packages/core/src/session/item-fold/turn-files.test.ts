import { expect, test } from "bun:test";
import { sessionItem, type SessionItemOf } from "../../protocol/session-v3-items.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  foldStateLimits,
  parseFoldState,
  serializeFoldState,
  type FoldEvent,
} from "./index.js";

const cwd = "/sample/repo",
  path = cwd + "/a.ts";
const source = {
  kind: "git",
  scope: "turn-files",
  worktree: cwd,
  repository: "/sample/main",
  branch: "topic",
  commit: "a".repeat(40),
};
const file = { path, status: "modified", added: 2, removed: 1, diff: "+once" };
const change = (fields: object = {}) => ({
  type: "turn_diff",
  cwd,
  files: [file],
  trackedPaths: [path],
  toolCallIds: ["edit"],
  omissions: [],
  complete: true,
  turnId: "first",
  runId: "first",
  captureSource: source,
  ...fields,
});
function replay(split: boolean) {
  let state = createFoldState("s"),
    ordinal = 0;
  const view = createFoldSnapshot();
  function send(event: object) {
    if (split) state = parseFoldState(serializeFoldState(state));
    const ops = foldEvent(state, { ordinal: ++ordinal, event: event as FoldEvent });
    applyFoldOps(view, ops);
    return ops;
  }
  const start = (runId: string) =>
    send({ type: "session_started", sessionId: "s", promptTokens: 0, runId });
  start("first");
  const current = (id = "first") =>
    sessionItem.parse(view.items[id]![id + ":fileChange:turn"]) as SessionItemOf<"fileChange">;
  return { view, send, current, start, state: () => state };
}

for (const split of [false, true]) {
  test(
    "a continuation refreshes only the capture owner, without granting unknown or retired owners / " +
      split,
    () => {
      const f = replay(split);
      f.send(change({ capturedAt: 10 }));
      const first = f.current();
      f.send({ type: "steer_injected", runId: "first", id: "steer", text: "extra" });
      f.send({ type: "turn_complete", runId: "first", reason: "completed" });
      f.start("next");
      f.send(change({ turnId: "next", runId: "next", capturedAt: 20 }));
      const latest = structuredClone(f.current("next"));
      f.send(change({ runId: "next", capturedAt: 30, files: [] }));
      expect(f.current()).toMatchObject({
        ordinal: first.ordinal,
        ordinalInFrame: first.ordinalInFrame,
        updatedOrdinal: 7,
        files: [],
      });
      expect(f.view.turns.first!.stats.changedFiles).toEqual({
        names: [],
        count: 0,
        added: 0,
        removed: 0,
      });
      for (const turnId of ["steer", "unseen", "toString", "__proto__"])
        expect(f.send(change({ turnId, runId: "next" }))).toEqual([]);
      expect(f.send(change({ turnId: "next", agentId: "orphan", files: [] }))).toEqual([]);
      expect(f.current("next")).toEqual(latest);
      for (let n = 0; n <= foldStateLimits.closedTurns; n++) f.start("extra-" + n);
      expect(f.state().turns.first).toBeUndefined();
      expect(f.send(change({ capturedAt: 500 }))).toEqual([]);
      expect(f.current().files).toEqual([]);
      expect(
        f.view.turns["extra-" + foldStateLimits.closedTurns]!.stats.changedFiles,
      ).toBeUndefined();
    },
  );
  test(
    "capture clock survives zero, delayed delivery, fallback, ties and replay / " + split,
    () => {
      const f = replay(split);
      f.send(change({ capturedAt: 0, timestamp: 450 }));
      f.send(change({ timestamp: 40, files: [] }));
      const zero = f.current();
      expect(f.send(change({ capturedAt: 20, timestamp: 600 }))).toEqual([]);
      expect(f.send(change({ timestamp: 39 }))).toEqual([]);
      expect(f.current()).toEqual(zero);
      const same = change({ capturedAt: 40, timestamp: 61 });
      f.send(same);
      f.send(same);
      expect(f.current()).toMatchObject({
        ordinal: 2,
        files: [{ diff: { text: "+once" } }],
        capturedAt: 40,
      });
      expect(f.view.turns.first!.stats.changedFiles).toEqual({
        names: [path],
        count: 1,
        added: 2,
        removed: 1,
      });
      expect(f.send(change({ files: [] }))).toEqual([]);
      expect(f.send(change({ capturedAt: -10, timestamp: 800, files: [] }))).toEqual([]);
    },
  );
}
test("omissions are independent of net files, source is display-only and tracked scope includes reversals", () => {
  const f = replay(true),
    other = cwd + "/撤销",
    missing = cwd + "/missing";
  f.send(
    change({
      capturedAt: 22,
      captureSource: { ...source, private: "no" },
      trackedPaths: [other, path, missing],
      complete: false,
      omissions: [{ path: missing, reason: "limit", extra: "no" }],
    }),
  );
  const card = f.current();
  expect(card.captureSource).toEqual(source);
  expect(card.trackedPaths).toEqual([other, path, missing]);
  expect(card.toolCallIds).toEqual(["edit"]);
  expect(card.omissions).toEqual([{ path: missing, reason: "limit" }]);
  expect(card.omitted).toBe(1);
  expect(card.complete).toBe(false);
  expect(f.view.turns.first!.stats.changedFiles?.count).toBe(1);
  expect(JSON.stringify(f.state())).not.toContain("limit");
  expect(
    sessionItem.safeParse({ ...card, captureSource: { ...source, commit: "bad" } }).success,
  ).toBe(false);
});
test("damaged paths, invalid sources and out-of-scope identities cannot claim a valid capture", () => {
  const f = replay(false);
  for (const captureSource of [
    { ...source, branch: "bad\nname" },
    { ...source, commit: "bad" },
    { ...source, worktree: "/sample/another" },
    { ...source, scope: "bogus" },
  ]) {
    f.send(change({ captureSource }));
    expect(f.current().captureSource?.kind).toBe("unavailable");
  }
  f.send(change({ trackedPaths: [path, "/sample/repo-copy/b"] }));
  expect(f.current().captureSource).toEqual({ kind: "unavailable", reason: "outside" });
  f.send(change({ complete: true, omissions: [{ path, reason: "missing" }] }));
  expect(f.current().complete).toBe(false);
  const long = path + "a".repeat(4096);
  f.send(change({ files: [{ ...file, path: long }], trackedPaths: [long] }));
  expect(JSON.stringify(f.current())).not.toContain(long.slice(0, 4096));
  expect(f.current().complete).toBe(false);
  expect(f.current().files).toEqual([]);
});
test("statistics retain the exact two POSIX paths even with a literal backslash", () => {
  const f = replay(true);
  const names = [cwd + "/a\\b", cwd + "/a/b"];
  f.send(change({ files: names.map((path) => ({ ...file, path })), trackedPaths: names }));
  expect(f.view.turns.first!.stats.changedFiles).toEqual({ count: 2, names, added: 4, removed: 2 });
});
test("the v3 contract confines capture evidence to the owning turn and rejects impossible pages", () => {
  const f = replay(false);
  f.send(change({ capturedAt: 10 }));
  const item = f.current();
  for (const fields of [
    { scope: "tool" },
    { scope: "work" },
    { parentItemId: "child" },
    { source: { channel: "native", agentId: "child" } },
    { fileWindow: { offset: 1, total: 1 } },
    { fileWindow: { offset: 0, total: 4 } },
    { complete: true, omissions: [{ path, reason: "limit" }] },
    { capturedAt: -1 },
    { toolCallIds: ["a".repeat(513)] },
    { trackedPaths: ["/outside/../file"] },
    { captureSource: { ...source, extra: "invalid" } },
  ])
    expect(sessionItem.safeParse({ ...item, ...fields }).success).toBe(false);
});
