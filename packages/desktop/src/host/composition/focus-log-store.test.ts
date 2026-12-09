import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLockOnPath } from "@cjhyy/code-shell-core/internal";
import type {
  FocusDaysView,
  FocusEditReply,
  FocusItemView,
  FocusOverview,
  FocusPlan,
  FocusRunBody,
  FocusWeekReply,
  FocusWeekView,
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

/** A permit Main has already withdrawn. */
function withdrawn() {
  const value = permit();
  Atomics.store(value, 0, -1);
  return value;
}

const oldId = (index: number) => `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`;

function writeLegacy(root: string, items: unknown[]) {
  writeFileSync(join(root, ".focus-v1.json"), JSON.stringify({ schema: 1, items }));
}

const titles = (view: FocusOverview) => view.items.map((row) => row.title).sort();

/** The kind of every line in the log; a line that is not JSON shows as null. */
function kinds(file: string) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return (JSON.parse(line) as { kind?: unknown }).kind ?? null;
      } catch {
        return null;
      }
    });
}

/** The old items the first stored change imported. */
function imported(file: string) {
  const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as {
    kind: string;
    items: Array<{ id: string; title: string; closed: boolean }>;
  };
  expect(first.kind).toBe("import");
  return first.items;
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
    items: [],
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
    items: [id(1), id(2), id(3)],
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

test("the replay that decides a change happens after the lock is taken", () => {
  const { root, open } = fixture();
  const other = open();
  const item = create(other, "0.12 发版");
  const store = new FocusLogStore(root, {
    lock: () => {
      // Another process got the lock just before this one and closed the Focus.
      other.run(
        { type: "edit", edit: { op: "close", item: item.id, expectedRevision: 1 } },
        permit(),
      );
      return () => undefined;
    },
  });
  expect(overview(store).items[0]).toMatchObject({ revision: 1, closed: false });
  expect(
    store.run(
      { type: "edit", edit: { op: "rename", item: item.id, expectedRevision: 1, title: "x" } },
      permit(),
    ),
  ).toMatchObject({ status: "stale", item: { revision: 2, closed: true } });
});

test("a change refuses to append when the log grew after its replay", () => {
  const { root, file, open } = fixture();
  create(open(), "已有的事");
  let clock = T0;
  let intrude = false;
  const store = new FocusLogStore(root, {
    now: () => {
      // A writer that skipped the lock appends between the replay and the write.
      if (intrude) {
        intrude = false;
        const edit = { op: "ignore", session: "claude:s9" };
        appendFileSync(file, `${JSON.stringify({ v: 1, id: "x", at: T0, kind: "edit", edit })}\n`);
      }
      return ++clock;
    },
  });
  overview(store);
  intrude = true;
  const call = permit();
  expect(() =>
    store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, call),
  ).toThrow("Focus log changed while it was locked");
  expect(Atomics.load(call, 0)).toBe(0);
  expect(kinds(file)).toEqual(["edit", "edit"]);
  expect(overview(store)).toEqual(overview(open()));
  expect(overview(store).ignored).toEqual(["claude:s9"]);
});

test("a change refuses to append to a log swapped for a same-size copy after its replay", () => {
  const { root, file, open } = fixture();
  create(open(), "已有的事");
  let clock = T0;
  let swap = false;
  const store = new FocusLogStore(root, {
    now: () => {
      // Same bytes, new file: only its identity tells it apart.
      if (swap) {
        swap = false;
        copyFileSync(file, `${file}.copy`);
        renameSync(`${file}.copy`, file);
      }
      return ++clock;
    },
  });
  overview(store);
  swap = true;
  const before = readFileSync(file, "utf8");
  const call = permit();
  expect(() =>
    store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, call),
  ).toThrow("Focus log changed while it was locked");
  expect(Atomics.load(call, 0)).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("a call withdrawn while it waits for the lock stops waiting and writes nothing", () => {
  const { root, file, open } = fixture();
  create(open(), "已有的事");
  const before = readFileSync(file, "utf8");
  const call = permit();
  let acquired = 0;
  let released = 0;
  const store = new FocusLogStore(root, {
    lock: (_target, checkWait) => {
      checkWait?.();
      // Still waiting for another process when Main withdraws the call.
      Atomics.store(call, 0, -1);
      checkWait?.();
      acquired += 1;
      return () => {
        released += 1;
      };
    },
  });
  expect(() =>
    store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, call),
  ).toThrow("Document write was revoked");
  expect([acquired, released]).toEqual([0, 0]);
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("waiting on the real lock ends as soon as the call is withdrawn", () => {
  const { file, open } = fixture();
  const store = open();
  create(store, "已有的事");
  const before = readFileSync(file, "utf8");
  // Another process is in the middle of a change.
  const release = acquireLockOnPath(file);
  try {
    expect(() =>
      store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, withdrawn()),
    ).toThrow("Document write was revoked");
  } finally {
    release();
  }
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("a whole event missing only its newline is read the same way by every process", () => {
  const { file, open } = fixture();
  const writer = open();
  create(writer, "A");
  // The last writer died after the closing brace, before its newline.
  const edit = { op: "create", item: "bbbbbbbb-0000-4000-8000-00000000000b", title: "B" };
  appendFileSync(file, JSON.stringify({ v: 1, id: "b", at: T0 + 50, kind: "edit", edit }));
  expect(titles(overview(writer))).toEqual(["A"]);
  create(writer, "C");
  const fresh = overview(open());
  expect(titles(fresh)).toEqual(["A", "B", "C"]);
  expect(overview(writer)).toEqual(fresh);
});

test("a withdrawn change leaves a torn tail for the next writer to end", () => {
  const { file, open } = fixture();
  const store = open();
  create(store, "已有的事");
  appendFileSync(file, '{"v":1,"id":"torn","at":2,"kind":"ed');
  const before = readFileSync(file, "utf8");
  expect(() =>
    store.run({ type: "edit", edit: { op: "create", title: "不会写入" } }, withdrawn()),
  ).toThrow("Document write was revoked");
  expect(readFileSync(file, "utf8")).toBe(before);
  create(store, "之后的事");
  expect(kinds(file)).toEqual(["edit", null, "edit"]);
});

test("a first change torn by a crash keeps the old items, and the next change imports them", () => {
  const { root, file, open } = fixture();
  const old = oldId(1);
  writeLegacy(root, [{ id: old, title: "旧事项", completed: false }]);
  const store = open();
  expect(overview(store).items.map((row) => row.id)).toEqual([old]);
  // The first change died after writing half of its import line.
  const line = JSON.stringify({
    v: 1,
    id: "00000000-0000-4000-8000-0000000000aa",
    at: T0,
    kind: "import",
    items: [{ id: old, title: "旧事项", closed: false }],
  });
  const half = line.slice(0, Math.floor(line.length / 2));
  appendFileSync(file, half);
  expect(overview(open()).items.map((row) => row.id)).toEqual([old]);
  expect(overview(store).items.map((row) => row.id)).toEqual([old]);
  create(store, "新的一件事");
  expect(readFileSync(file, "utf8").split("\n")[0]).toBe(half);
  expect(kinds(file)).toEqual([null, "import", "edit"]);
  const fresh = overview(open());
  expect(titles(fresh)).toEqual(["新的一件事", "旧事项"]);
  expect(fresh.status.skipped).toBe(1);
  expect(overview(store)).toEqual(fresh);
});

test("a log holding only a newer version's line shows no old items and imports nothing", () => {
  const { root, file, open } = fixture();
  writeLegacy(root, [{ id: oldId(1), title: "旧事项" }]);
  writeFileSync(file, `${JSON.stringify({ v: 99, id: "x", at: 1, kind: "future" })}\n`);
  const store = open();
  expect(overview(store)).toMatchObject({ items: [], status: { skipped: 1 } });
  create(store, "新的");
  expect(kinds(file)).toEqual(["future", "edit"]);
  expect(titles(overview(open()))).toEqual(["新的"]);
});

test("an old store that shows up after the first stored change stays hidden", () => {
  const { root, open } = fixture();
  const store = open();
  create(store, "新的");
  writeLegacy(root, [{ id: oldId(1), title: "旧事项" }]);
  expect(titles(overview(store))).toEqual(["新的"]);
  expect(titles(overview(open()))).toEqual(["新的"]);
});

test("old items are imported once even when another process stores the first change", () => {
  const { root, file, open } = fixture();
  const old = oldId(1);
  writeLegacy(root, [{ id: old, title: "旧事项" }]);
  // The log exists but holds nothing yet (a plan or release from any instance creates it).
  writeFileSync(file, "");
  const mine = open();
  const theirs = open();
  expect(overview(mine).items).toHaveLength(1);
  theirs.run({ type: "edit", edit: { op: "delete", item: old, expectedRevision: 1 } }, permit());
  create(mine, "新的");
  expect(kinds(file)).toEqual(["import", "edit", "edit"]);
  expect(titles(overview(open()))).toEqual(["新的"]);
  expect(overview(mine)).toEqual(overview(open()));
});

test("the import keeps each well-formed id once", () => {
  const { root, file, open } = fixture();
  writeLegacy(root, [
    { id: oldId(1), title: "第一" },
    { id: "not-an-id", title: "坏的" },
    { id: oldId(1), title: "重复的" },
    { id: oldId(2).toUpperCase(), title: "大写的" },
    { id: oldId(3), title: "第三", completed: true },
  ]);
  open().run({ type: "edit", edit: { op: "ignore", session: "claude:s1" } }, permit());
  expect(imported(file)).toEqual([
    { id: oldId(1), title: "第一", closed: false },
    { id: oldId(3), title: "第三", closed: true },
  ]);
});

test("an old store over the old limit imports its first 256 items and changes still work", () => {
  const { root, file, open } = fixture();
  const ids = Array.from({ length: 300 }, (_, index) => oldId(index));
  writeLegacy(
    root,
    ids.map((id) => ({ id, title: "很长的旧标题".repeat(20), completed: false })),
  );
  const store = open();
  expect(overview(store).items).toHaveLength(256);
  for (const session of ["claude:s1", "claude:s2"])
    store.run({ type: "edit", edit: { op: "ignore", session } }, permit());
  expect(imported(file).map((row) => row.id)).toEqual(ids.slice(0, 256));
  expect(kinds(file)).toEqual(["import", "edit", "edit"]);
  expect(overview(open()).items).toHaveLength(256);
});

test("the largest old store fits one import line and every item is replayed", () => {
  const { root, file, open } = fixture();
  // 256 items, each with a real UUID and a title of 60 three-byte characters.
  writeLegacy(
    root,
    Array.from({ length: 256 }, (_, index) => ({
      id: `3f2a9c1e-7b4d-4e8f-9a6b-${index.toString(16).padStart(12, "0")}`,
      title: "题".repeat(FOCUS_LIMITS.title),
      completed: false,
    })),
  );
  const store = open();
  store.run({ type: "edit", edit: { op: "ignore", session: "claude:s1" } }, permit());
  const line = readFileSync(file, "utf8").split("\n")[0]!;
  expect(Buffer.byteLength(`${line}\n`)).toBeLessThanOrEqual(FOCUS_LIMITS.lineBytes);
  expect(imported(file)).toHaveLength(256);
  const fresh = overview(open());
  expect(fresh.items).toHaveLength(256);
  expect(fresh.items.every((row) => row.title === "题".repeat(FOCUS_LIMITS.title))).toBe(true);
  expect(overview(store)).toEqual(fresh);
});

test("an old store over 1 MB is treated as absent", () => {
  const { root, file, open } = fixture();
  writeFileSync(
    join(root, ".focus-v1.json"),
    JSON.stringify({
      schema: 1,
      items: [{ id: oldId(1), title: "旧事项" }],
      padding: "x".repeat(1024 * 1024),
    }),
  );
  const store = open();
  expect(overview(store).items).toEqual([]);
  create(store, "新的");
  expect(kinds(file)).toEqual(["edit"]);
});

test("a replaced or shortened log is replayed from the start", () => {
  const { file, open } = fixture();
  const store = open();
  create(store, "原来的一");
  create(store, "原来的二");
  expect(overview(store).items).toHaveLength(2);
  // Another file is renamed over the log.
  const elsewhere = fixture();
  const writer = elsewhere.open();
  for (const title of ["换过的一", "换过的二", "换过的三"]) create(writer, title);
  renameSync(elsewhere.file, file);
  expect(titles(overview(store))).toEqual(["换过的一", "换过的三", "换过的二"]);
  expect(overview(store)).toEqual(overview(open()));
  create(store, "之后的事");
  expect(overview(store)).toEqual(overview(open()));
  // The same file cut short in place.
  writeFileSync(file, `${readFileSync(file, "utf8").split("\n")[0]}\n`);
  expect(titles(overview(store))).toEqual(["换过的一"]);
  expect(overview(store)).toEqual(overview(open()));
});

test("a line over 64 KB is skipped, counted and kept as it is", () => {
  const { file, open } = fixture();
  const store = open();
  create(store, "正常的事");
  const edit = {
    op: "create",
    item: "cccccccc-0000-4000-8000-00000000000c",
    title: "长".repeat(30_000),
  };
  const huge = JSON.stringify({ v: 1, id: "huge", at: T0, kind: "edit", edit });
  expect(Buffer.byteLength(huge)).toBeGreaterThan(FOCUS_LIMITS.lineBytes);
  appendFileSync(file, `${huge}\n`);
  expect(overview(store)).toMatchObject({ items: [{ title: "正常的事" }], status: { skipped: 1 } });
  create(store, "之后的事");
  expect(readFileSync(file, "utf8").split("\n")[1]).toBe(huge);
  const fresh = overview(open());
  expect(titles(fresh)).toEqual(["之后的事", "正常的事"]);
  expect(fresh.status.skipped).toBe(1);
});

test("a lone line over 64 KB is a stored change, so old items stay hidden", () => {
  const { root, file, open } = fixture();
  writeLegacy(root, [{ id: oldId(1), title: "旧事项" }]);
  const edit = { op: "create", title: "长".repeat(30_000) };
  const huge = JSON.stringify({ v: 2, id: "huge", at: T0, kind: "edit", edit });
  expect(Buffer.byteLength(huge)).toBeGreaterThan(FOCUS_LIMITS.lineBytes);
  writeFileSync(file, `${huge}\n`);
  const store = open();
  expect(overview(store)).toMatchObject({ items: [], status: { skipped: 1 } });
  expect(overview(open())).toEqual(overview(store));
  create(store, "新的");
  expect(titles(overview(open()))).toEqual(["新的"]);
});

test("a lease has run out at the exact moment it ends", () => {
  const { root } = fixture();
  let clock = T0;
  const store = new FocusLogStore(root, { now: () => clock });
  const claim = (owner: string) =>
    store.run({ type: "plan", now: clock, claim: { owner, ttlMs: 60_000 } }, permit()) as FocusPlan;
  expect(claim("aaaaaaaa-0000-4000-8000-00000000000a").busy).toBeUndefined();
  clock = T0 + 59_999;
  expect(claim("bbbbbbbb-0000-4000-8000-00000000000b").busy).toBe(true);
  clock = T0 + 60_000;
  expect(claim("bbbbbbbb-0000-4000-8000-00000000000b").busy).toBeUndefined();
});

test("a withdrawn claim or release leaves the lease as it was", () => {
  const { root } = fixture();
  const store = new FocusLogStore(root, { now: () => T0 });
  const lease = join(root, ".focus-organize-lease.json");
  const owner = "aaaaaaaa-0000-4000-8000-00000000000a";
  const claim = { owner, ttlMs: 60_000 };
  expect(() => store.run({ type: "plan", now: T0, claim }, withdrawn())).toThrow(
    "Document write was revoked",
  );
  expect(existsSync(lease)).toBe(false);
  store.run({ type: "plan", now: T0, claim }, permit());
  const held = readFileSync(lease, "utf8");
  expect(() => store.run({ type: "release", owner }, withdrawn())).toThrow(
    "Document write was revoked",
  );
  expect(readFileSync(lease, "utf8")).toBe(held);
});

test("a lease that cannot be put in place leaves no temporary file behind", () => {
  const { root } = fixture();
  const store = new FocusLogStore(root);
  // Something that is not a file sits where the lease goes, so the rename fails.
  mkdirSync(join(root, ".focus-organize-lease.json"));
  const claim = { owner: "aaaaaaaa-0000-4000-8000-00000000000a", ttlMs: 60_000 };
  expect(() => store.run({ type: "plan", now: T0, claim }, permit())).toThrow();
  expect(readdirSync(root).filter((name) => name.startsWith(".focus-organize-lease"))).toEqual([
    ".focus-organize-lease.json",
  ]);
});

test("claiming or releasing a lease neither seals the log's torn tail nor needs it writable", () => {
  const { root, file, open } = fixture();
  const store = open();
  create(store, "已有的事");
  appendFileSync(file, '{"v":1,"id":"torn","at":2,"kind":"ed');
  const torn = readFileSync(file, "utf8");
  const lease = join(root, ".focus-organize-lease.json");
  const owner = "aaaaaaaa-0000-4000-8000-00000000000a";
  chmodSync(file, 0o400);
  try {
    const claimed = store.run(
      { type: "plan", now: T0, claim: { owner, ttlMs: 60_000 } },
      permit(),
    ) as FocusPlan;
    expect(claimed.busy).toBeUndefined();
    expect(existsSync(lease)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(torn);
    expect(store.run({ type: "release", owner }, permit())).toEqual({ status: "released" });
    expect(existsSync(lease)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(torn);
  } finally {
    chmodSync(file, 0o600);
  }
  // A change still ends the torn line before it writes.
  create(store, "之后的事");
  expect(kinds(file)).toEqual(["edit", null, "edit"]);
});

test("a refused change says why and stores nothing", () => {
  const { file, open } = fixture();
  const store = open();
  const item = create(store, "0.12 发版");
  store.run({ type: "edit", edit: { op: "close", item: item.id, expectedRevision: 1 } }, permit());
  const before = readFileSync(file, "utf8");
  const edit = (change: unknown) => store.run({ type: "edit", edit: change }, permit());
  expect(edit({ op: "move", session: "claude:s1", item: item.id })).toEqual({
    status: "refused",
    reason: "closed",
  });
  expect(edit({ op: "drop", session: "claude:s1", day: "2026-12-08" })).toEqual({
    status: "refused",
    reason: "record-unavailable",
  });
  expect(
    edit({
      op: "rename",
      item: "bbbbbbbb-0000-4000-8000-000000000002",
      expectedRevision: 1,
      title: "x",
    }),
  ).toEqual({ status: "refused", reason: "unavailable" });
  expect(readFileSync(file, "utf8")).toBe(before);
  // A malformed change is still an error: the window never sends one.
  expect(() => edit({ op: "nope" })).toThrow("Invalid Focus edit");
});

test("a stored run names the Focuses its records went to", () => {
  const { open } = fixture();
  const store = open();
  const item = create(store, "0.12 发版");
  expect(store.run({ type: "run", run: runBody(item.id) }, permit())).toEqual({
    status: "saved",
    records: 1,
    newItems: 0,
    items: [item.id],
  });
});

test("a read marks the CodeShell sessions whose folder is gone, and only those", () => {
  const { root, open } = fixture();
  const store = open();
  mkdirSync(join(root, "here"));
  const row = (session: string, source: "codeshell" | "claude") => ({
    session,
    day: "2026-12-08",
    item: null,
    text: "做了事",
    title: session,
    source,
    at: T0,
  });
  store.run(
    {
      type: "run",
      run: {
        ...runBody(null),
        records: [
          row("codeshell:here", "codeshell"),
          row("codeshell:gone", "codeshell"),
          row("claude:elsewhere", "claude"),
        ],
        seen: [],
      },
    },
    permit(),
  );
  const marked = (view: FocusItemView | FocusDaysView) =>
    view.days
      .flatMap((day) => day.records)
      .filter((record) => record.gone)
      .map((record) => record.session);
  const other = store.run(
    { type: "read", query: { view: "item", item: null } },
    permit(),
  ) as FocusItemView;
  const days = store.run({ type: "read", query: { view: "days" } }, permit()) as FocusDaysView;
  expect(marked(other)).toEqual(["codeshell:gone"]);
  expect(marked(days)).toEqual(["codeshell:gone"]);
});

test("a dropped record does not come back from a batch read before the drop", () => {
  const { open } = fixture();
  const store = open();
  store.run({ type: "run", run: runBody(null) }, permit());
  expect(
    store.run(
      { type: "edit", edit: { op: "drop", session: "claude:s1", day: "2026-12-08" } },
      permit(),
    ),
  ).toEqual({ status: "saved" });
  // The same batch again, as an organize run that read the session before the drop.
  expect(store.run({ type: "run", run: runBody(null) }, permit())).toMatchObject({ records: 0 });
  const days = open().run({ type: "read", query: { view: "days" } }, permit()) as FocusDaysView;
  expect(days.days).toEqual([]);
});

test("each week report is its own line; the view shows the one written last, of any week", () => {
  const { open, file } = fixture();
  const store = open();
  const week = (monday: string, text: string, by: "external" | "api" = "external") =>
    store.run({ type: "week", week: { week: monday, text, by } }, permit()) as FocusWeekReply;
  const newest = (from = store) =>
    (from.run({ type: "read", query: { view: "week" } }, permit()) as FocusWeekView).report;
  expect(newest()).toBeUndefined();
  const saved = week("2026-11-30", "上周的周报", "api");
  expect(saved).toMatchObject({
    status: "saved",
    report: { week: "2026-11-30", text: "上周的周报", by: "api" },
  });
  expect(newest()).toEqual(saved.report);
  week("2026-12-07", "本周第一版");
  week("2026-12-07", "本周第二版");
  expect(newest()).toMatchObject({ week: "2026-12-07", text: "本周第二版" });
  // Last week written again: the report generated last is the one shown.
  week("2026-11-30", "上周重写");
  expect(newest()).toMatchObject({ week: "2026-11-30", text: "上周重写" });
  // Another process replays the same; nothing was rewritten.
  expect(newest(open())).toMatchObject({ week: "2026-11-30", text: "上周重写" });
  const kinds = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).kind);
  expect(kinds).toEqual(["week", "week", "week", "week"]);
  // A week that does not start on a Monday is refused before anything is written.
  expect(() => week("2026-12-08", "周二开始的")).toThrow("Invalid Focus week");
  expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(4);
  // One week read by its Monday: its newest report, whichever week was written last.
  const of = (monday: string) =>
    (open().run({ type: "read", query: { view: "week", week: monday } }, permit()) as FocusWeekView)
      .report;
  expect(of("2026-12-07")).toMatchObject({ week: "2026-12-07", text: "本周第二版" });
  expect(of("2026-11-30")).toMatchObject({ week: "2026-11-30", text: "上周重写" });
  expect(of("2026-11-23")).toBeUndefined();
});
