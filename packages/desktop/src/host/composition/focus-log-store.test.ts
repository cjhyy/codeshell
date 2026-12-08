import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FocusEditReply,
  FocusItemView,
  FocusOverview,
  FocusPlan,
  FocusRunBody,
} from "../../shared/focus-log.js";
import { FOCUS_LIMITS, focusLine } from "../../shared/focus-log.js";
import { FocusLogStore } from "./focus-log-store.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const permit = () => new Int32Array(new SharedArrayBuffer(4));
const T0 = Date.UTC(2026, 11, 8, 4);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "focus-log-"));
  roots.push(root);
  let clock = T0;
  let counter = 0;
  const open = () =>
    new FocusLogStore(root, {
      now: () => ++clock,
      newId: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    });
  return { root, file: join(root, ".focus-log-v2.jsonl"), open };
}

function overview(store: FocusLogStore) {
  return store.run({ type: "read", query: { view: "overview" } }, permit()) as FocusOverview;
}

function create(store: FocusLogStore, title: string) {
  const reply = store.run({ type: "edit", edit: { op: "create", title } }, permit());
  return (reply as Extract<FocusEditReply, { status: "saved" }>).item!;
}

function runBody(item: string | null, session = "claude:s1"): FocusRunBody {
  return {
    trigger: "manual",
    by: "external",
    newItems: [],
    records: [
      {
        session,
        day: "2026-12-08",
        item,
        text: "排查了审批记录",
        title: "审批记录看不到",
        source: "claude",
        at: T0,
      },
    ],
    days: [{ day: "2026-12-08", text: "主要在排查问题。" }],
    seen: [{ session, at: T0 }],
    left: 0,
  };
}

test("reading an absent log creates nothing; a change appends one line", () => {
  const { file, open } = fixture();
  const store = open();
  expect(overview(store).items).toEqual([]);
  expect(existsSync(file)).toBe(false);
  const item = create(store, "0.12 发版");
  expect(item).toMatchObject({ title: "0.12 发版", revision: 1, closed: false });
  expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  expect(overview(open()).items.map((row) => row.title)).toEqual(["0.12 发版"]);
});

test("a stale revision changes nothing; the current one is saved", () => {
  const { file, open } = fixture();
  const store = open();
  const item = create(store, "手机 App");
  const before = readFileSync(file, "utf8");
  const rename = (expectedRevision: number) =>
    store.run(
      { type: "edit", edit: { op: "rename", item: item.id, expectedRevision, title: "手机端" } },
      permit(),
    ) as FocusEditReply;
  expect(rename(7)).toEqual({ status: "stale", item });
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(rename(1)).toMatchObject({ status: "saved", item: { title: "手机端", revision: 2 } });
});

test("a change first replays what another process appended", () => {
  const { open } = fixture();
  const first = open();
  const second = open();
  const item = create(first, "0.12 发版");
  expect(overview(second).items).toHaveLength(1);
  first.run({ type: "edit", edit: { op: "close", item: item.id, expectedRevision: 1 } }, permit());
  // `second` still holds revision 1 in memory; the lock-time replay finds 2.
  expect(
    second.run(
      { type: "edit", edit: { op: "rename", item: item.id, expectedRevision: 1, title: "x" } },
      permit(),
    ),
  ).toMatchObject({ status: "stale", item: { revision: 2, closed: true } });
  // The Focus was closed after the model answered: its record goes to Other.
  expect(second.run({ type: "run", run: runBody(item.id) }, permit())).toEqual({
    status: "saved",
    records: 1,
    newItems: 0,
  });
  const other = first.run(
    { type: "read", query: { view: "item", item: null } },
    permit(),
  ) as FocusItemView;
  expect(other.days[0]!.records.map((row) => row.session)).toEqual(["claude:s1"]);
});

test("the lock is taken on the log file and released, also when the change fails", () => {
  const { root, file } = fixture();
  const held: string[] = [];
  let released = 0;
  const store = new FocusLogStore(root, {
    lock: (target) => {
      held.push(target);
      return () => {
        released += 1;
      };
    },
  });
  create(store, "一件事");
  expect(() =>
    store.run({ type: "edit", edit: { op: "move", session: "claude:s1", item: null } }, permit()),
  ).not.toThrow();
  const revoked = permit();
  Atomics.store(revoked, 0, -1);
  expect(() =>
    store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, revoked),
  ).toThrow("revoked");
  expect(held).toEqual([file, file, file]);
  expect(released).toBe(3);
  expect(overview(store).items.map((row) => row.title)).toEqual(["一件事"]);
});

test("a torn last line and lines from a newer version are skipped, never rewritten", () => {
  const { file, open } = fixture();
  const store = open();
  create(store, "保留的事");
  appendFileSync(file, `${JSON.stringify({ v: 2, id: "x", at: 1, kind: "future" })}\n`);
  appendFileSync(file, '{"v":1,"id":"torn","at":2,"kind":"ed');
  expect(overview(store).status.skipped).toBe(1);
  create(store, "之后的事");
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  expect(lines).toHaveLength(4);
  expect(lines[2]).toBe('{"v":1,"id":"torn","at":2,"kind":"ed');
  const fresh = overview(open());
  expect(fresh.items.map((row) => row.title).sort()).toEqual(["之后的事", "保留的事"]);
  expect(fresh.status.skipped).toBe(2);
  expect(overview(store).status.skipped).toBe(2);
});

test("old Focus items show at once and are stored with the first change", () => {
  const { root, file, open } = fixture();
  const legacy = join(root, ".focus-v1.json");
  const old = "aaaaaaaa-0000-4000-8000-000000000001";
  writeFileSync(
    legacy,
    JSON.stringify({
      schema: 1,
      items: [
        { id: old, title: "旧事项", completed: true, taskKeys: ["session:one"] },
        { id: "not-an-id", title: "坏的" },
      ],
    }),
  );
  const before = readFileSync(legacy, "utf8");
  const store = open();
  expect(overview(store).items.map((row) => [row.id, row.title, row.closed])).toEqual([
    [old, "旧事项", true],
  ]);
  expect(existsSync(file)).toBe(false);
  store.run({ type: "edit", edit: { op: "reopen", item: old, expectedRevision: 1 } }, permit());
  const lines = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines.map((line) => line.kind)).toEqual(["import", "edit"]);
  expect(overview(open()).items).toMatchObject([{ id: old, closed: false, revision: 2 }]);
  expect(readFileSync(legacy, "utf8")).toBe(before);
});

test("old Focus titles are cleaned the same way as new ones", () => {
  const { root, file, open } = fixture();
  const ids = [1, 2, 3].map((n) => `aaaaaaaa-0000-4000-8000-00000000000${n}`);
  const multiline = "第一行\n\t第二行";
  const emoji = "a".repeat(FOCUS_LIMITS.title - 2) + "😀" + "尾巴";
  writeFileSync(
    join(root, ".focus-v1.json"),
    JSON.stringify({
      schema: 1,
      items: [
        { id: ids[0], title: multiline, completed: true },
        { id: ids[1], title: emoji },
        { id: ids[2], title: "  \n " },
      ],
    }),
  );
  const store = open();
  const titles = overview(store)
    .items.map((row) => [row.id, row.title])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  expect(titles).toEqual([
    [ids[0], focusLine(multiline, FOCUS_LIMITS.title)],
    [ids[1], focusLine(emoji, FOCUS_LIMITS.title)],
  ]);
  expect(titles[0]![1]).not.toMatch(/[\n\t]/);
  expect(titles[1]![1]).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
  );
  store.run({ type: "edit", edit: { op: "reopen", item: ids[0]!, expectedRevision: 1 } }, permit());
  const lines = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines[0].kind).toBe("import");
  expect(lines[0].items.map((row: { title: string }) => row.title)).toEqual([
    focusLine(multiline, FOCUS_LIMITS.title),
    focusLine(emoji, FOCUS_LIMITS.title),
  ]);
});

test("a run is stored whole and the plan reflects it", () => {
  const { open } = fixture();
  const store = open();
  const item = create(store, "0.12 发版");
  const week = 7 * 24 * 60 * 60_000;
  expect((store.run({ type: "plan", now: T0 }, permit()) as FocusPlan).since).toBe(T0 - week);
  store.run({ type: "run", run: runBody(item.id) }, permit());
  const plan = open().run({ type: "plan", now: T0 + 1000 }, permit()) as FocusPlan;
  expect(plan.since).toBeGreaterThan(T0 - week);
  expect(plan.since).toBeLessThan(T0 - week + 100);
  expect(plan.seen).toEqual({ "claude:s1": T0 });
  expect(plan.items[0]).toMatchObject({ id: item.id, recent: ["排查了审批记录"] });
  expect(plan.days).toEqual({ "2026-12-08": "主要在排查问题。" });
});

test("an over-long note is refused; the largest valid run still fits in one line", () => {
  const { file, open } = fixture();
  const store = open();
  const item = create(store, "大笔记");
  const before = readFileSync(file, "utf8");
  expect(() =>
    store.run(
      {
        type: "edit",
        edit: { op: "note", item: item.id, expectedRevision: 1, note: "字".repeat(4_001) },
      },
      permit(),
    ),
  ).toThrow("Invalid Focus note");
  expect(readFileSync(file, "utf8")).toBe(before);
  const id = (index: number) => `99999999-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const largest: FocusRunBody = {
    trigger: "schedule",
    by: "api",
    newItems: [1, 2, 3].map((index) => ({ id: id(index), title: "题".repeat(59) + index })),
    records: Array.from({ length: 20 }, (_, index) => ({
      session: `codeshell:${"s".repeat(126)}${String(index).padStart(2, "0")}`,
      day: "2026-12-08",
      item: id((index % 3) + 1),
      text: "做".repeat(160),
      title: "标".repeat(160),
      project: "项".repeat(80),
      source: "codeshell" as const,
      at: T0,
    })),
    days: Array.from({ length: 7 }, (_, index) => ({
      day: `2026-12-0${index + 1}`,
      text: "结".repeat(600),
    })),
    seen: Array.from({ length: 20 }, (_, index) => ({
      session: `codeshell:${"s".repeat(126)}${String(index).padStart(2, "0")}`,
      at: T0,
    })),
    left: 99_999,
  };
  expect(store.run({ type: "run", run: largest }, permit())).toEqual({
    status: "saved",
    records: 20,
    newItems: 3,
  });
  const last = readFileSync(file, "utf8").trim().split("\n").at(-1)!;
  expect(Buffer.byteLength(last)).toBeLessThan(64 * 1024);
});

test("only one organize run holds the lease until it is released or expires", () => {
  const { root, open } = fixture();
  let clock = T0;
  const store = new FocusLogStore(root, { now: () => clock });
  const mine = "aaaaaaaa-0000-4000-8000-00000000000a";
  const theirs = "bbbbbbbb-0000-4000-8000-00000000000b";
  const plan = (owner: string) =>
    store.run({ type: "plan", now: clock, claim: { owner, ttlMs: 60_000 } }, permit()) as FocusPlan;
  expect(plan(mine).busy).toBeUndefined();
  expect(plan(theirs).busy).toBe(true);
  // Another process sees the same lease; the holder may renew it.
  const other = open().run(
    { type: "plan", now: clock, claim: { owner: theirs, ttlMs: 60_000 } },
    permit(),
  ) as FocusPlan;
  expect(other.busy).toBe(true);
  expect(plan(mine).busy).toBeUndefined();
  // Releasing someone else's lease does nothing.
  store.run({ type: "release", owner: theirs }, permit());
  expect(plan(theirs).busy).toBe(true);
  store.run({ type: "release", owner: mine }, permit());
  expect(plan(theirs).busy).toBeUndefined();
  // A holder that died is ignored once its lease has run out.
  clock += 60_001;
  expect(plan(mine).busy).toBeUndefined();
  // Looking without claiming never takes the lease.
  expect((store.run({ type: "plan", now: clock }, permit()) as FocusPlan).busy).toBeUndefined();
});
