import { describe, expect, test } from "bun:test";
import {
  FOCUS_LIMITS,
  type FocusEdit,
  type FocusEditInput,
  type FocusEvent,
  type FocusRecord,
  type FocusRunBody,
} from "@cjhyy/code-shell-pet/browser";
import {
  applyFocusEvent,
  checkFocusEdit,
  emptyFocusState,
  focusDaysView,
  FocusEditRefused,
  focusItemView,
  focusOverview,
  focusPlan,
  parseFocusEvent,
  settleFocusRun,
  type FocusState,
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

describe("what one organize run carries", () => {
  test("past the bound a plan keeps the newest marks and its read starts at the oldest one kept", () => {
    const state = emptyFocusState();
    const count = FOCUS_LIMITS.planSessions + 2;
    for (let n = 0; n < count; n += 1) state.seen.set(`claude:s${n}`, T0 - count + n);
    const plan = focusPlan(state, T0, 0);
    expect(Object.keys(plan.seen)).toHaveLength(FOCUS_LIMITS.planSessions);
    expect(plan.seen["claude:s0"]).toBeUndefined();
    expect(plan.seen["claude:s1"]).toBeUndefined();
    expect(plan.seen[`claude:s${count - 1}`]).toBe(T0 - 1);
    // The two left out are not read, and organized, again on every run.
    expect(plan.since).toBe(plan.seen["claude:s2"]);
    state.seen.delete("claude:s0");
    state.seen.delete("claude:s1");
    expect(focusPlan(state, T0, 0).since).toBe(T0 - FOCUS_LIMITS.firstLookbackMs);
  });

  test("an ignore past the bound is refused rather than ever left out of a run", () => {
    const state = emptyFocusState();
    for (let n = 0; n < FOCUS_LIMITS.planSessions; n += 1) state.ignored.add(`claude:s${n}`);
    const newId = () => A;
    expect(() => checkFocusEdit(state, { op: "ignore", session: "codex:new" }, newId)).toThrow(
      "Focus cannot ignore more sessions",
    );
    expect(checkFocusEdit(state, { op: "ignore", session: "claude:s1" }, newId)).toEqual({
      edit: { op: "ignore", session: "claude:s1" },
    });
    expect(checkFocusEdit(state, { op: "unignore", session: "claude:s1" }, newId)).toEqual({
      edit: { op: "unignore", session: "claude:s1" },
    });
    expect(focusPlan(state, T0, 0).ignored).toHaveLength(FOCUS_LIMITS.planSessions);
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

describe("Focus log lines with the wrong shape", () => {
  const created = JSON.stringify({
    v: 1,
    id: "c",
    at: T0 - 10,
    kind: "edit",
    edit: { op: "create", item: A, title: "0.12 发版" },
  });
  const line = (change: Record<string, unknown>, at = T0) =>
    JSON.stringify({ v: 1, id: `l${at}`, at, kind: "edit", edit: change });

  function replay(lines: string[]) {
    const state = emptyFocusState();
    for (const text of lines) {
      const event = parseFocusEvent(text);
      if (event) applyFocusEvent(state, event);
      else state.skipped += 1;
    }
    return state;
  }

  function everyViewWorks(state: ReturnType<typeof emptyFocusState>) {
    expect(() => {
      focusPlan(state, T0, 0);
      focusOverview(state, 0);
      focusDaysView(state);
      focusItemView(state, null);
      settleFocusRun(state, {
        trigger: "manual",
        by: "api",
        newItems: [],
        records: [],
        days: [],
        seen: [],
        left: 0,
      });
    }).not.toThrow();
  }

  test("a note that is not a string is skipped", () => {
    const state = replay([created, line({ op: "note", item: A })]);
    expect(state.skipped).toBe(1);
    expect(state.items.get(A)).toMatchObject({ note: "", revision: 1 });
    expect(focusPlan(state, T0, 0).items[0]!.note).toBe("");
    everyViewWorks(state);
  });

  test("an ignore for something that is not a session is skipped", () => {
    const state = replay([created, line({ op: "ignore", session: "not a session" })]);
    expect(state.skipped).toBe(1);
    expect(state.ignored.size).toBe(0);
    expect(focusPlan(state, T0, 0).ignored).toEqual([]);
    everyViewWorks(state);
  });

  test("bad seen marks and bad records inside a run are skipped one by one", () => {
    const text = JSON.stringify(
      run({
        newItems: [{ id: A, title: "事" }],
        records: [
          { ...record("claude:s1", "2026-12-08", A, T0) },
          { ...record("claude:s2", "2026-12-08", A, T0), at: "later" as unknown as number },
        ],
        seen: [
          { session: "../../etc", at: 9_000_000_000_000 },
          { session: "claude:s1", at: 1.5 },
          { session: "claude:s1", at: T0 },
          { session: "claude:s1", at: Number.MAX_SAFE_INTEGER + 2 },
        ],
      }),
    );
    const state = replay([text]);
    expect(state.skipped).toBe(0);
    expect([...state.seen]).toEqual([["claude:s1", T0]]);
    expect([...state.records.keys()]).toEqual(["claude:s1|2026-12-08"]);
    expect(focusPlan(state, T0, 0).seen).toEqual({ "claude:s1": T0 });
    expect(focusPlan(state, T0, 0).seen["claude:s1"]).toBe(T0);
    everyViewWorks(state);
  });

  test("a merge of a Focus into itself is skipped and nothing is orphaned", () => {
    const state = replay([
      JSON.stringify(
        run({
          newItems: [{ id: A, title: "事" }],
          records: [record("claude:s1", "2026-12-08", A, T0)],
        }),
      ),
      line({ op: "merge", item: A, into: A }),
    ]);
    expect(state.skipped).toBe(1);
    expect(state.items.has(A)).toBe(true);
    expect(state.records.get("claude:s1|2026-12-08")!.item).toBe(A);
    everyViewWorks(state);
  });

  test("a merge whose target is not a Focus id is skipped, not treated as a delete", () => {
    const state = replay([created, line({ op: "merge", item: A, into: 5 })]);
    expect(state.skipped).toBe(1);
    expect(state.items.has(A)).toBe(true);
    everyViewWorks(state);
  });

  test("a record row needs a known source and a string project", () => {
    const text = JSON.stringify(
      run({
        newItems: [{ id: A, title: "事" }],
        records: [
          record("claude:s1", "2026-12-08", A, T0),
          { ...record("claude:s2", "2026-12-08", A, T0), source: "other" as never },
          { ...record("claude:s3", "2026-12-08", A, T0), project: 7 as never },
          { ...record("claude:s4", "2026-12-08", A, T0), project: "demo" },
        ],
      }),
    );
    const state = replay([text]);
    expect([...state.records.keys()].sort()).toEqual([
      "claude:s1|2026-12-08",
      "claude:s4|2026-12-08",
    ]);
    everyViewWorks(state);
  });

  test("a run's left must be a non-negative safe integer", () => {
    for (const left of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2])
      expect(parseFocusEvent(JSON.stringify({ ...run({}), left }))).toBeUndefined();
    expect(parseFocusEvent(JSON.stringify({ ...run({}), left: 0 }))?.kind).toBe("run");
  });

  test("a rename without a title is skipped", () => {
    const state = replay([
      created,
      line({ op: "rename", item: A }),
      line({ op: "rename", item: A, title: "" }, T0 + 1),
    ]);
    expect(state.skipped).toBe(2);
    expect(state.items.get(A)!.title).toBe("0.12 发版");
    everyViewWorks(state);
  });

  test("an op this version does not know is skipped and counted", () => {
    const state = replay([created, line({ op: "archive", item: A })]);
    expect(state.skipped).toBe(1);
    expect(state.items.get(A)).toMatchObject({ closed: false, revision: 1 });
    everyViewWorks(state);
  });

  test("runs and weekly reports with the wrong channel are skipped; extra fields are fine", () => {
    for (const change of [{ trigger: "later" }, { by: 3 }, { left: "4" }])
      expect(parseFocusEvent(JSON.stringify({ ...run({}), ...change }))).toBeUndefined();
    expect(
      parseFocusEvent(
        JSON.stringify({
          v: 1,
          id: "w",
          at: 1,
          kind: "week",
          week: "2026-11-30",
          text: "x",
          by: 1,
        }),
      ),
    ).toBeUndefined();
    expect(parseFocusEvent(JSON.stringify({ ...run({}), later: "field" }))?.kind).toBe("run");
    expect(parseFocusEvent(line({ op: "close", item: A, reason: "future field" }))).toBeDefined();
    expect(parseFocusEvent(line({ op: "move", session: "claude:s1", item: null }))).toBeDefined();
    expect(parseFocusEvent(line({ op: "move", session: "claude:s1", item: "x" }))).toBeUndefined();
    expect(
      parseFocusEvent(line({ op: "drop", session: "claude:s1", day: "soon" })),
    ).toBeUndefined();
  });
});

describe("merging Focuses", () => {
  test("records and pins on the merged Focus move to the target", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s7", item: B }));
    applyFocusEvent(state, edit({ op: "merge", item: B, into: A }, T0 + 2));
    expect(state.records.get("codex:s2|2026-12-08")!.item).toBe(A);
    expect(state.pins.get("claude:s7")).toBe(A);
    expect(state.items.has(B)).toBe(false);
  });

  test("a session pinned to the target is never also kept out of it", () => {
    const state = seeded();
    // s1 belongs to B by the owner's word and is kept out of A; then A and B are one.
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    applyFocusEvent(state, edit({ op: "merge", item: A, into: B }, T0 + 2));
    expect(state.pins.get("claude:s1")).toBe(B);
    expect(state.nots.has("claude:s1")).toBe(false);
    const plan = focusPlan(state, T0 + 10, 0);
    expect(plan.pins["claude:s1"]).toBe(B);
    expect(plan.nots["claude:s1"]).toBeUndefined();
  });

  test("a merge or delete leaves no empty exclusion behind", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    applyFocusEvent(state, edit({ op: "delete", item: A }, T0 + 2));
    expect(focusPlan(state, T0 + 10, 0).nots).toEqual({});
  });

  test("the owner's pin wins over an exclusion when a run is settled", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    // Force the pinned Focus into the exclusions, as a defensive guard: no replayed log can produce this state any more.
    state.nots.set("claude:s1", new Set([B]));
    const settled = settleFocusRun(state, {
      trigger: "manual",
      by: "api",
      newItems: [],
      records: [record("claude:s1", "2026-12-09", A, T0 + DAY)],
      days: [],
      seen: [],
      left: 0,
    });
    expect(settled.records[0]!.item).toBe(B);
  });

  test("a record the model gave to a Focus merged meanwhile follows the merge", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "merge", item: A, into: B }));
    const settled = settleFocusRun(state, {
      trigger: "manual",
      by: "api",
      newItems: [],
      records: [record("claude:s9", "2026-12-09", A, T0 + DAY)],
      days: [],
      seen: [],
      left: 0,
    });
    expect(settled.records[0]!.item).toBe(B);
  });

  test("a chain of merges leads to the last Focus; a gone or closed end means Other", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "create", item: C, title: "第三件" }));
    applyFocusEvent(state, edit({ op: "merge", item: A, into: B }, T0 + 2));
    applyFocusEvent(state, edit({ op: "merge", item: B, into: C }, T0 + 3));
    const ask = () =>
      settleFocusRun(state, {
        trigger: "manual",
        by: "api",
        newItems: [],
        records: [record("claude:s9", "2026-12-09", A, T0 + DAY)],
        days: [],
        seen: [],
        left: 0,
      }).records[0]!.item;
    expect(ask()).toBe(C);
    applyFocusEvent(state, edit({ op: "close", item: C }, T0 + 4));
    expect(ask()).toBeNull();
    applyFocusEvent(state, edit({ op: "delete", item: C }, T0 + 5));
    expect(ask()).toBeNull();
  });
});

describe("settling a run: titles and notes", () => {
  const body = (records: FocusRecord[], newItems: FocusRunBody["newItems"]): FocusRunBody => ({
    trigger: "manual",
    by: "api",
    newItems,
    records,
    days: [],
    seen: [],
    left: 0,
  });

  test("a new Focus never attaches to a closed one with the same title", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "close", item: A }));
    const settled = settleFocusRun(
      state,
      body([record("claude:s9", "2026-12-09", C, T0 + DAY)], [{ id: C, title: "0.12 发版" }]),
    );
    expect(settled.newItems).toEqual([{ id: C, title: "0.12 发版" }]);
    expect(settled.records[0]!.item).toBe(C);
  });

  test("a title that matches an open Focus attaches to that one", () => {
    const state = seeded();
    const settled = settleFocusRun(
      state,
      body([record("claude:s9", "2026-12-09", C, T0 + DAY)], [{ id: C, title: "手机 App" }]),
    );
    expect(settled.newItems).toEqual([]);
    expect(settled.records[0]!.item).toBe(B);
  });

  test("a note is cut for the plan without splitting a character in two", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "note", item: A, note: `${"n".repeat(199)}😀尾` }));
    const cut = focusPlan(state, T0 + 10, 0).items[0]!.note;
    expect(cut).toBe("n".repeat(199));
    applyFocusEvent(
      state,
      edit({ op: "note", item: A, note: `第一行\n第二行${"x".repeat(300)}` }, T0 + 2),
    );
    expect(focusPlan(state, T0 + 10, 0).items[0]!.note.startsWith("第一行\n第二行")).toBe(true);
  });
});

describe("what the owner dropped stays dropped", () => {
  const body = (records: FocusRecord[]): FocusRunBody => ({
    trigger: "manual",
    by: "api",
    newItems: [],
    records,
    days: [],
    seen: records.map((row) => ({ session: row.session, at: row.at })),
    left: 0,
  });

  test("a batch read before the drop brings nothing back; later activity does", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-08" }, T0 + 10));
    expect(state.records.has("claude:s1|2026-12-08")).toBe(false);
    const before = settleFocusRun(state, body([record("claude:s1", "2026-12-08", A, T0 + 5)]));
    expect(before.records).toEqual([]);
    // Its mark still moves on: that activity is not read again.
    expect(before.seen).toEqual([{ session: "claude:s1", at: T0 + 5 }]);
    const later = settleFocusRun(state, body([record("claude:s1", "2026-12-08", A, T0 + 20)]));
    expect(later.records.map((row) => row.at)).toEqual([T0 + 20]);
  });

  test("replaying the log keeps the drop, whoever stored the run", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-08" }, T0 + 10));
    applyFocusEvent(
      state,
      run({ records: [record("claude:s1", "2026-12-08", A, T0 + 5)] }, T0 + 30),
    );
    expect(state.records.has("claude:s1|2026-12-08")).toBe(false);
    applyFocusEvent(
      state,
      run({ records: [record("claude:s1", "2026-12-08", A, T0 + 20)] }, T0 + 40),
    );
    expect(state.records.get("claude:s1|2026-12-08")!.at).toBe(T0 + 20);
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-08" }, T0 + 50));
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-08" }, T0 + 45));
    expect(state.drops.get("claude:s1|2026-12-08")).toBe(T0 + 50);
  });

  test("a record older than the stored one is left out; the same time still rewrites it", () => {
    const state = seeded();
    const settled = settleFocusRun(
      state,
      body([
        { ...record("claude:s1", "2026-12-08", B, T0 - 50), text: "旧计划写的" },
        { ...record("codex:s2", "2026-12-08", B, T0 - 1000), text: "同一时刻重写" },
      ]),
    );
    expect(settled.records.map((row) => row.text)).toEqual(["同一时刻重写"]);
  });

  test("a day whose records were all dropped leaves the day report until it has one again", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "drop", session: "claude:s1", day: "2026-12-08" }, T0 + 10));
    applyFocusEvent(state, edit({ op: "drop", session: "codex:s2", day: "2026-12-08" }, T0 + 11));
    expect(focusDaysView(state).days.map((day) => day.day)).toEqual(["2026-12-07"]);
    applyFocusEvent(
      state,
      run({ records: [record("claude:s1", "2026-12-08", A, T0 + 20)] }, T0 + 30),
    );
    expect(focusDaysView(state).days[0]).toMatchObject({
      day: "2026-12-08",
      text: "主要在收尾发版。",
    });
  });
});

describe("edits the state does not allow", () => {
  const reason = (state: FocusState, change: FocusEditInput) => {
    try {
      checkFocusEdit(state, change, () => C);
      return "allowed";
    } catch (error) {
      return error instanceof FocusEditRefused ? error.reason : `threw ${String(error)}`;
    }
  };

  function crowded() {
    const state = emptyFocusState();
    const ids = Array.from(
      { length: FOCUS_LIMITS.openItems },
      (_, n) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, "0")}`,
    );
    applyFocusEvent(state, {
      v: 1,
      id: "import",
      at: T0,
      kind: "import",
      items: ids.map((id, n) => ({ id, title: `第 ${n} 件`, closed: false })),
    });
    return { state, ids };
  }

  test("each refusal carries its reason; the message stays for logs", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "close", item: B }));
    expect(reason(state, { op: "move", session: "codex:s2", item: B })).toBe("closed");
    expect(reason(state, { op: "move", session: "codex:s2", item: C })).toBe("unavailable");
    expect(reason(state, { op: "merge", item: A, expectedRevision: 1, into: B })).toBe("closed");
    expect(reason(state, { op: "merge", item: A, expectedRevision: 1, into: C })).toBe(
      "unavailable",
    );
    expect(reason(state, { op: "rename", item: C, expectedRevision: 1, title: "x" })).toBe(
      "unavailable",
    );
    expect(reason(state, { op: "drop", session: "codex:s2", day: "2026-01-01" })).toBe(
      "record-unavailable",
    );
    expect(() =>
      checkFocusEdit(state, { op: "move", session: "codex:s2", item: B }, () => C),
    ).toThrow("Focus is closed");
  });

  test("with a hundred open Focuses, creating and reopening are refused", () => {
    const { state, ids } = crowded();
    expect(reason(state, { op: "create", title: "第 101 件" })).toBe("full");
    applyFocusEvent(state, edit({ op: "close", item: ids[0]! }));
    expect(reason(state, { op: "create", title: "第 101 件" })).toBe("allowed");
    applyFocusEvent(state, edit({ op: "create", item: C, title: "第 101 件" }, T0 + 2));
    expect(reason(state, { op: "reopen", item: ids[0]!, expectedRevision: 2 })).toBe("full");
    // Reopening one that is open changes no count.
    expect(reason(state, { op: "reopen", item: ids[1]!, expectedRevision: 1 })).toBe("allowed");
    applyFocusEvent(state, edit({ op: "close", item: ids[1]! }, T0 + 3));
    expect(reason(state, { op: "reopen", item: ids[0]!, expectedRevision: 2 })).toBe("allowed");
  });

  test("with the most sessions already left out, leaving out one more is refused", () => {
    const state = emptyFocusState();
    for (let n = 0; n < FOCUS_LIMITS.planSessions; n += 1) state.ignored.add(`claude:s${n}`);
    expect(reason(state, { op: "ignore", session: "codex:new" })).toBe("ignored-full");
    // One already left out changes no count.
    expect(reason(state, { op: "ignore", session: "claude:s1" })).toBe("allowed");
  });

  test("a run past a hundred open Focuses sends its new Focus's records to Other", () => {
    const { state } = crowded();
    const settled = settleFocusRun(state, {
      trigger: "manual",
      by: "api",
      newItems: [{ id: C, title: "新的事" }],
      records: [record("claude:s9", "2026-12-09", C, T0 + DAY)],
      days: [],
      seen: [],
      left: 0,
    });
    expect(settled.newItems).toEqual([]);
    expect(settled.records[0]!.item).toBeNull();
  });
});

describe("corrections the earlier tests left out", () => {
  const settle = (
    state: FocusState,
    records: FocusRecord[],
    newItems: FocusRunBody["newItems"] = [],
  ) =>
    settleFocusRun(state, {
      trigger: "manual",
      by: "api",
      newItems,
      records,
      days: [],
      seen: [],
      left: 0,
    });

  test("moving a session back to its Focus drops that exclusion", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: A }, T0 + 2));
    expect(state.pins.get("claude:s1")).toBe(A);
    expect([...state.nots.get("claude:s1")!]).toEqual([B]);
    expect(
      focusItemView(state, A)
        .days.flatMap((day) => day.records)
        .map((row) => row.session),
    ).toEqual(["claude:s1", "claude:s1"]);
  });

  test("moving a pinned session that has no record yet keeps it out of the old pin", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s7", item: A }));
    expect(state.nots.has("claude:s7")).toBe(false);
    applyFocusEvent(state, edit({ op: "move", session: "claude:s7", item: B }, T0 + 2));
    expect(state.pins.get("claude:s7")).toBe(B);
    expect([...state.nots.get("claude:s7")!]).toEqual([A]);
  });

  test("a new Focus whose only record was pinned or ignored away is not created", () => {
    const state = seeded();
    applyFocusEvent(state, edit({ op: "move", session: "claude:s1", item: B }));
    applyFocusEvent(state, edit({ op: "ignore", session: "codex:s2" }, T0 + 2));
    const fresh = [{ id: C, title: "新的事" }];
    const pinned = settle(state, [record("claude:s1", "2026-12-09", C, T0 + DAY)], fresh);
    expect(pinned.newItems).toEqual([]);
    expect(pinned.records[0]!.item).toBe(B);
    const ignored = settle(state, [record("codex:s2", "2026-12-09", C, T0 + DAY)], fresh);
    expect(ignored.newItems).toEqual([]);
    expect(ignored.records).toEqual([]);
  });

  test("a plan carries each open Focus's three newest records, newest first, and every exclusion", () => {
    const state = emptyFocusState();
    applyFocusEvent(
      state,
      run({
        newItems: [
          { id: A, title: "0.12 发版" },
          { id: B, title: "手机 App" },
        ],
        records: [1, 2, 3, 4, 5].map((n) => ({
          ...record(`claude:r${n}`, "2026-12-08", A, T0 + n),
          text: `第 ${n} 件`,
        })),
      }),
    );
    applyFocusEvent(state, edit({ op: "move", session: "claude:r5", item: B }, T0 + 10));
    const plan = focusPlan(state, T0 + 20, 0);
    expect(plan.items.find((item) => item.id === A)!.recent).toEqual([
      "第 4 件",
      "第 3 件",
      "第 2 件",
    ]);
    expect(plan.nots).toEqual({ "claude:r5": [A] });
  });
});

describe("what a view hands out", () => {
  test("copies, with gone sessions marked", () => {
    const state = seeded();
    const gone = (session: string) => session === "codeshell:s3";
    const other = focusItemView(state, null, undefined, undefined, gone);
    expect(other.days[0]!.records[0]).toMatchObject({ session: "codeshell:s3", gone: true });
    other.days[0]!.records[0]!.text = "改掉了";
    expect(state.records.get("codeshell:s3|2026-12-07")!.text).toBe("codeshell:s3 做了事");
    const marked = focusDaysView(state, undefined, undefined, gone)
      .days.flatMap((day) => day.records)
      .filter((row) => row.gone)
      .map((row) => row.session);
    expect(marked).toEqual(["codeshell:s3"]);
    expect(focusItemView(state, A).days[0]!.records[0]).not.toHaveProperty("gone");
  });

  test("a record whose folder is not a string is skipped on replay, the rest stay", () => {
    const state = emptyFocusState();
    const event = parseFocusEvent(
      JSON.stringify(
        run({
          records: [
            { ...record("claude:s1", "2026-12-08", null, T0), cwd: "/work/app" },
            { ...record("claude:s2", "2026-12-08", null, T0), cwd: 7 as never },
          ],
        }),
      ),
    );
    applyFocusEvent(state, event!);
    expect([...state.records.values()].map((row) => [row.session, row.cwd])).toEqual([
      ["claude:s1", "/work/app"],
    ]);
  });

  test("a folder the writer would refuse is left out on replay, and its record stays", () => {
    const state = emptyFocusState();
    const event = parseFocusEvent(
      JSON.stringify(
        run({
          records: [
            { ...record("claude:s1", "2026-12-08", null, T0), cwd: "work/app" },
            { ...record("codex:s2", "2026-12-08", null, T0), cwd: "/work/a\u0007b" },
            { ...record("codeshell:s3", "2026-12-08", null, T0), cwd: "/work/app" },
            { ...record("claude:s4", "2026-12-08", null, T0), cwd: "/work/app" },
          ],
        }),
      ),
    );
    applyFocusEvent(state, event!);
    expect(
      [...state.records.values()].map((row) => [row.session, "cwd" in row ? row.cwd : "none"]),
    ).toEqual([
      ["claude:s1", "none"],
      ["codex:s2", "none"],
      ["codeshell:s3", "none"],
      ["claude:s4", "/work/app"],
    ]);
  });
});
