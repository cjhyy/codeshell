import { describe, expect, test } from "bun:test";
import type { FocusEdit, FocusEvent, FocusRecord, FocusRunBody } from "../../shared/focus-log.js";
import {
  applyFocusEvent,
  checkFocusEdit,
  emptyFocusState,
  focusDaysView,
  focusItemView,
  focusOverview,
  focusPlan,
  parseFocusEvent,
  settleFocusRun,
} from "./focus-log-state.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";
const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 11, 8, 4);

function record(session: string, day: string, item: string | null, at: number): FocusRecord {
  const source = session.split(":")[0] as FocusRecord["source"];
  return { session, day, item, text: `${session} 做了事`, title: session, source, at };
}

function run(body: Partial<FocusRunBody>, at = T0): FocusEvent {
  return {
    v: 1,
    id: `run-${at}`,
    at,
    kind: "run",
    trigger: "manual",
    by: "external",
    newItems: [],
    records: [],
    days: [],
    seen: [],
    left: 0,
    ...body,
  };
}

function edit(change: FocusEdit, at = T0 + 1): FocusEvent {
  return { v: 1, id: `edit-${at}`, at, kind: "edit", edit: change };
}

function seeded() {
  const state = emptyFocusState();
  applyFocusEvent(
    state,
    run({
      newItems: [
        { id: A, title: "0.12 发版" },
        { id: B, title: "手机 App" },
      ],
      records: [
        record("claude:s1", "2026-12-08", A, T0),
        record("codex:s2", "2026-12-08", B, T0 - 1000),
        record("codeshell:s3", "2026-12-07", null, T0 - DAY),
        record("claude:s1", "2026-12-07", A, T0 - DAY + 5),
      ],
      days: [{ day: "2026-12-08", text: "主要在收尾发版。" }],
      seen: [
        { session: "claude:s1", at: T0 },
        { session: "codex:s2", at: T0 - 1000 },
      ],
      left: 4,
    }),
  );
  return state;
}

describe("Focus log replay", () => {
  test("only lines this version understands become events", () => {
    expect(parseFocusEvent(JSON.stringify(run({})))?.kind).toBe("run");
    for (const line of [
      "{not json",
      "[]",
      JSON.stringify({ ...run({}), v: 2 }),
      JSON.stringify({ ...run({}), kind: "snapshot" }),
      JSON.stringify({ ...run({}), records: "many" }),
      JSON.stringify({ v: 1, id: "e", at: 1, kind: "edit" }),
    ])
      expect(parseFocusEvent(line)).toBeUndefined();
  });

  test("a run adds its Focuses, records, day reports and marks", () => {
    const state = seeded();
    const overview = focusOverview(state, 2048);
    expect(overview.items.map((item) => [item.title, item.sessions, item.last?.day])).toEqual([
      ["0.12 发版", 1, "2026-12-08"],
      ["手机 App", 1, "2026-12-08"],
    ]);
    expect(overview.other).toEqual({ lastAt: T0 - DAY, sessions: 1 });
    expect(overview.status).toEqual({
      lastRunAt: T0,
      trigger: "manual",
      by: "external",
      left: 4,
      skipped: 0,
      bytes: 2048,
      full: false,
    });
    expect(focusItemView(state, A).days.map((day) => day.day)).toEqual([
      "2026-12-08",
      "2026-12-07",
    ]);
    const days = focusDaysView(state, undefined, 1);
    expect(days.more).toBe(true);
    expect(days.days[0]).toMatchObject({ day: "2026-12-08", text: "主要在收尾发版。" });
    expect(days.days[0]!.records.map((row) => row.session)).toEqual(["claude:s1", "codex:s2"]);
    expect(focusDaysView(state, "2026-12-08").days.map((day) => day.day)).toEqual(["2026-12-07"]);
  });

  test("the same session and day is overwritten; an older mark never wins", () => {
    const state = seeded();
    applyFocusEvent(
      state,
      run(
        {
          records: [{ ...record("claude:s1", "2026-12-08", B, T0 + 50), text: "改到手机端了" }],
          seen: [{ session: "claude:s1", at: T0 - 9000 }],
        },
        T0 + 60,
      ),
    );
    expect(focusItemView(state, B).days[0]!.records.map((row) => row.text)).toEqual([
      "改到手机端了",
      "codex:s2 做了事",
    ]);
    expect(state.seen.get("claude:s1")).toBe(T0);
  });

  test("moving a session pins it and remembers where it came from", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    expect(focusItemView(state, A).days).toEqual([]);
    expect(state.pins.get("claude:s1")).toBe(B);
    expect([...state.nots.get("claude:s1")!]).toEqual([A]);
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: null }, T0 + 2));
    expect(state.pins.has("claude:s1")).toBe(false);
    expect([...state.nots.get("claude:s1")!].sort()).toEqual([A, B].sort());
    expect(focusItemView(state, null).days.flatMap((day) => day.records).length).toBe(3);
  });

  test("deleting sends records to Other; merging carries records, pins and exclusions", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "codeshell:s3", item: A }));
    applyFocusEvent(state, edit({ op: "move", session: "codex:s2", item: null }, T0 + 2));
    applyFocusEvent(state, edit({ op: "merge", item: B, into: A }, T0 + 3));
    expect(state.items.has(B)).toBe(false);
    expect([...state.nots.get("codex:s2")!]).toEqual([A]);
    expect(state.items.get(A)!.revision).toBe(2);
    applyFocusEvent(state, edit({ op: "delete", item: A }, T0 + 4));
    expect(state.pins.size).toBe(0);
    expect([...state.records.values()].every((row) => row.item === null)).toBe(true);
  });

  test("rename, note, close, reopen, ignore and drop change one thing each", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "rename", item: A, title: "0.12 正式版" }));
    applyFocusEvent(state, edit({ op: "note", item: A, note: "tag 等我点头" }, T0 + 2));
    applyFocusEvent(state, edit({ op: "close", item: A }, T0 + 3));
    expect(state.items.get(A)).toMatchObject({
      title: "0.12 正式版",
      note: "tag 等我点头",
      closed: true,
      revision: 4,
    });
    expect(focusOverview(state, 0).items.map((item) => item.id)).toEqual([B, A]);
    applyFocusEvent(state, edit({ op: "reopen", item: A }, T0 + 4));
    applyFocusEvent(state, edit({ op: "ignore", session: "codex:s2" }, T0 + 5));
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-07" }, T0 + 6));
    expect(focusOverview(state, 0).ignored).toEqual(["codex:s2"]);
    expect(focusItemView(state, A).days.map((day) => day.day)).toEqual(["2026-12-08"]);
    applyFocusEvent(state, edit({ op: "unignore", session: "codex:s2" }, T0 + 7));
    expect(state.ignored.size).toBe(0);
  });

  test("imported items and weekly reports replay too", () => {
    const state = emptyFocusState();
    applyFocusEvent(state, {
      v: 1,
      id: "i",
      at: 5,
      kind: "import",
      items: [
        { id: A, title: "旧事项", closed: true },
        { id: "bad", title: "x", closed: false },
      ],
    });
    applyFocusEvent(state, {
      v: 1,
      id: "w",
      at: 6,
      kind: "week",
      week: "2026-11-30",
      text: "# 周报",
      by: "api",
    });
    expect([...state.items.values()]).toEqual([
      { id: A, title: "旧事项", note: "", closed: true, revision: 1, createdAt: 5, updatedAt: 5 },
    ]);
    expect(state.weeks.get("2026-11-30")?.text).toBe("# 周报");
  });
});

describe("Focus plan", () => {
  test("it lists open Focuses, corrections and only marks inside the lookback window", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "note", item: A, note: "n".repeat(300) }));
    applyFocusEvent(state, edit({ op: "close", item: B }, T0 + 2));
    applyFocusEvent(state, edit({ op: "move", session: "codeshell:s3", item: A }, T0 + 3));
    applyFocusEvent(state, edit({ op: "ignore", session: "codex:s9" }, T0 + 4));
    state.seen.set("claude:old", T0 - 20 * DAY);
    const plan = focusPlan(state, T0 + 10, 9 * 1024 * 1024);
    expect(plan.full).toBe(true);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({ id: A, title: "0.12 发版" });
    expect(plan.items[0]!.note).toHaveLength(200);
    expect(plan.items[0]!.recent).toHaveLength(3);
    expect(plan.pins).toEqual({ "codeshell:s3": A });
    expect(plan.ignored).toEqual(["codex:s9"]);
    expect(Object.keys(plan.seen).sort()).toEqual(["claude:s1", "codex:s2"]);
    expect(plan.records["claude:s1|2026-12-08"]).toBe("claude:s1 做了事");
    expect(plan.days).toEqual({ "2026-12-08": "主要在收尾发版。" });
  });

  test("the first run looks back 7 days and later runs never reach past that", () => {
    expect(focusPlan(emptyFocusState(), T0, 0).since).toBe(T0 - 7 * DAY);
    const state = seeded();
    // The next day: still the first run's horizon, not a further week back.
    expect(focusPlan(state, T0 + DAY, 0).since).toBe(T0 - 7 * DAY);
    // Three weeks on: the last 14 days.
    expect(focusPlan(state, T0 + 21 * DAY, 0).since).toBe(T0 + 7 * DAY);
    // A second run does not move the anchor.
    applyFocusEvent(state, run({}, T0 + 3 * DAY));
    expect(focusPlan(state, T0 + 4 * DAY, 0).since).toBe(T0 - 7 * DAY);
  });
});

describe("Focus edits against the newest state", () => {
  test("a stale revision is reported, missing targets are refused", () => {
    const state = seeded();
    const id = () => C;
    expect(checkFocusEdit(state, { op: "create", title: "新的事" }, id)).toEqual({
      edit: { op: "create", item: C, title: "新的事" },
      item: C,
    });
    expect(
      checkFocusEdit(state, { op: "rename", item: A, expectedRevision: 9, title: "x" }, id),
    ).toEqual({ stale: state.items.get(A)! });
    expect(checkFocusEdit(state, { op: "close", item: A, expectedRevision: 1 }, id)).toEqual({
      edit: { op: "close", item: A },
      item: A,
    });
    expect(() =>
      checkFocusEdit(state, { op: "merge", item: A, expectedRevision: 1, into: C }, id),
    ).toThrow("Focus is unavailable");
    expect(() =>
      checkFocusEdit(state, { op: "drop", session: "codex:s2", day: "2026-01-01" }, id),
    ).toThrow("Focus record is unavailable");
    applyFocusEvent(state, edit({ op: "close", item: B }));
    expect(() => checkFocusEdit(state, { op: "move", session: "codex:s2", item: B }, id)).toThrow(
      "Focus is closed",
    );
  });
});

describe("a run checked just before it is stored", () => {
  const body = (records: FocusRecord[], newItems: FocusRunBody["newItems"] = []): FocusRunBody => ({
    trigger: "schedule",
    by: "api",
    newItems,
    records,
    days: [],
    seen: records.map((row) => ({ session: row.session, at: row.at })),
    left: 0,
  });

  test("the owner's corrections win over the model", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    applyFocusEvent(state, edit({ op: "move", session: "codex:s2", item: null }, T0 + 2));
    const settled = settleFocusRun(
      state,
      body([
        record("claude:s1", "2026-12-09", A, T0 + DAY),
        record("codex:s2", "2026-12-09", B, T0 + DAY),
        record("codex:s2", "2026-12-10", A, T0 + 2 * DAY),
      ]),
    );
    expect(settled.records.map((row) => row.item)).toEqual([B, null, A]);
  });

  test("closed, removed and ignored targets take nothing new", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "close", item: A }));
    applyFocusEvent(state, edit({ op: "ignore", session: "codex:s2" }, T0 + 2));
    const settled = settleFocusRun(
      state,
      body([
        record("claude:s1", "2026-12-09", A, T0 + DAY),
        record("codeshell:s3", "2026-12-09", C, T0 + DAY),
        record("codex:s2", "2026-12-09", B, T0 + DAY),
      ]),
    );
    expect(settled.records.map((row) => [row.session, row.item])).toEqual([
      ["claude:s1", null],
      ["codeshell:s3", null],
    ]);
    expect(settled.seen.map((mark) => mark.session)).toEqual(["claude:s1", "codeshell:s3"]);
  });

  test("a new Focus with an open title is that Focus; unused new ones are dropped", () => {
    const state = seeded();
    const settled = settleFocusRun(
      state,
      body(
        [
          record("claude:s4", "2026-12-09", C, T0 + DAY),
          record("claude:s5", "2026-12-09", null, T0 + DAY),
        ],
        [
          { id: C, title: "手机 App" },
          { id: "dddddddd-0000-4000-8000-000000000004", title: "没人用" },
        ],
      ),
    );
    expect(settled.newItems).toEqual([]);
    expect(settled.records.map((row) => row.item)).toEqual([B, null]);
    const fresh = settleFocusRun(
      state,
      body([record("claude:s4", "2026-12-09", C, T0 + DAY)], [{ id: C, title: "新的事" }]),
    );
    expect(fresh.newItems).toEqual([{ id: C, title: "新的事" }]);
    expect(fresh.records[0]!.item).toBe(C);
  });
});
