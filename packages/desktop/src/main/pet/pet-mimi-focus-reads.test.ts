import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PET_FOCUS_QUERY_ACTION } from "@cjhyy/code-shell-pet/protocol";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import {
  FOCUS_LIMITS,
  focusShiftDay,
  type FocusEditReply,
  type FocusLogCall,
  type FocusRecord,
} from "../../shared/focus-log.js";
import { focusWeekdayName } from "../../shared/focus-week.js";
import type { FocusLog } from "../focus/focus-ipc.js";
import type { HostActionHandler } from "../host-action-dispatch.js";
import {
  createMimiFocusReads,
  type FocusLogRead,
  MIMI_FOCUS_DAY_JSON_MAX,
  MIMI_FOCUS_DAY_RECORDS_MAX,
  MIMI_FOCUS_LIST_MAX,
  MIMI_FOCUS_RECORDS_MAX,
} from "./pet-mimi-focus-reads.js";
import { wireMimiNoticeTools } from "./pet-mimi-notice-tools.js";

/** Tuesday 2026-12-08, 12:00 at UTC+8. */
const NOW = Date.UTC(2026, 11, 8, 4);
/** This week up to NOW, each end with its weekday. */
const THIS_WEEK = {
  from: "2026-12-07",
  fromWeekday: "Monday",
  to: "2026-12-08",
  toWeekday: "Tuesday",
};
const OFFSET = 480;
const HOUR = 60 * 60_000;
const MIMI = "s-mimi";
/** What the Focus tool accepts from the host; every answer must stay under it. */
const TOOL_RESULT_MAX = 40_000;
const permit = () => new Int32Array(new SharedArrayBuffer(4));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mimi-focus-reads-"));
  roots.push(root);
  let clock = NOW - 100 * HOUR;
  let ids = 0;
  let sessions = 0;
  const store = new FocusLogStore(root, {
    now: () => ++clock,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  const calls: FocusLogCall[] = [];
  const log: FocusLog = async (call) => {
    calls.push(call);
    return store.run(call, permit()) as never;
  };
  const create = (title: string, note = "") => {
    const reply = store.run({ type: "edit", edit: { op: "create", title } }, permit());
    const item = (reply as Extract<FocusEditReply, { status: "saved" }>).item!;
    if (note)
      store.run(
        {
          type: "edit",
          edit: { op: "note", item: item.id, expectedRevision: item.revision, note },
        },
        permit(),
      );
    return item.id;
  };
  /** Records in runs of at most 20; each in its own session unless one is given. */
  const records = (
    rows: Array<Partial<FocusRecord> & Pick<FocusRecord, "item" | "day" | "text">>,
    days: Array<{ day: string; text: string }> = [],
  ) => {
    for (let start = 0; start < Math.max(rows.length, 1); start += FOCUS_LIMITS.recordsPerRun) {
      const batch = rows.slice(start, start + FOCUS_LIMITS.recordsPerRun).map((row) => ({
        session: `claude:s${++sessions}`,
        title: "会话",
        source: "claude" as const,
        at: NOW - HOUR,
        ...row,
      }));
      store.run(
        {
          type: "run",
          run: {
            trigger: "manual",
            by: "external",
            newItems: [],
            records: batch,
            days: start === 0 ? days : [],
            seen: [],
            left: 0,
          },
        },
        permit(),
      );
    }
  };
  const reads = createMimiFocusReads({
    read: log,
    now: () => NOW,
    timezoneOffsetMin: () => OFFSET,
  });
  const query = (args: Record<string, unknown>) =>
    reads.focusQuery(args) as Promise<Record<string, any>>;
  return { root, store, log, calls, create, records, query };
}

describe("Mimi's Focus reads", () => {
  test("list: open Focuses by latest activity, each with its newest record and the start of its note", async () => {
    const f = fixture();
    const release = f.create("0.12 发版", "tag 等我点头。" + "备".repeat(300));
    const phone = f.create("手机 App");
    const quiet = f.create("没动静的事");
    const ended = f.create("已结束的事");
    f.records([
      { item: release, day: "2026-12-07", text: "合了内核", at: NOW - 30 * HOUR },
      { item: release, day: "2026-12-08", text: "核对发版清单", at: NOW - HOUR },
      { item: phone, day: "2026-12-08", text: "修导航", at: NOW - 2 * HOUR },
      { item: null, day: "2026-12-08", text: "看了 a025", at: NOW - 3 * HOUR },
      { item: ended, day: "2026-12-06", text: "收尾", at: NOW - 50 * HOUR },
    ]);
    const revision = f.store.run({ type: "read", query: { view: "overview" } }, permit()) as {
      items: Array<{ id: string; revision: number }>;
    };
    f.store.run(
      {
        type: "edit",
        edit: {
          op: "close",
          item: ended,
          expectedRevision: revision.items.find((item) => item.id === ended)!.revision,
        },
      },
      permit(),
    );
    const out = await f.query({ action: "list" });
    expect(out.now).toBe("2026-12-08T12:00:00+08:00");
    // The dates a question is about are counted for Mimi, and so is each one's weekday.
    expect(out.today).toBe("2026-12-08");
    expect(out.todayWeekday).toBe("Tuesday");
    // This week runs from its Monday to today: no day after today is in it yet.
    expect(out.thisWeek).toEqual(THIS_WEEK);
    expect(out.lastOrganizedAt).toMatch(/^2026-12-0\dT\d\d:\d\d:\d\d\+08:00$/u);
    expect(out.focuses.map((focus: { title: string }) => focus.title)).toEqual([
      "0.12 发版",
      "手机 App",
      "没动静的事",
    ]);
    expect(out.focuses[0]).toEqual({
      id: release,
      title: "0.12 发版",
      lastActiveAt: "2026-12-08T11:00:00+08:00",
      sessions: 2,
      latest: { day: "2026-12-08", weekday: "Tuesday", text: "核对发版清单" },
      note: expect.stringMatching(/^tag 等我点头。备+…$/u),
    });
    expect(out.focuses[0].note).toHaveLength(200);
    // No activity and no note: nothing made up for them.
    expect(out.focuses[2]).not.toHaveProperty("latest");
    expect(out.focuses[2]).not.toHaveProperty("note");
    expect(out.focuses[2].id).toBe(quiet);
    expect(out.ended).toBe(1);
    expect(out.notInAnyFocus).toEqual({ sessions: 1, lastActiveAt: "2026-12-08T09:00:00+08:00" });
    expect(out).not.toHaveProperty("more");
  });

  test("list: at most 30 Focuses, the rest counted", async () => {
    const f = fixture();
    for (let n = 0; n < MIMI_FOCUS_LIST_MAX + 4; n += 1) f.create(`事 ${n}`);
    const out = await f.query({ action: "list" });
    expect(out.focuses).toHaveLength(MIMI_FOCUS_LIST_MAX);
    expect(out.more).toBe(4);
    expect(out).not.toHaveProperty("notInAnyFocus");
  });

  test("get: the note and the latest 30 records, newest first, with the session each came from", async () => {
    const f = fixture();
    const item = f.create("0.12 发版", "tag 等我点头");
    mkdirSync(join(f.root, "native-kept"));
    f.records([
      ...Array.from({ length: 33 }, (_, n) => ({
        item,
        day: `2026-12-0${1 + Math.floor(n / 5)}`,
        text: `第 ${n} 条`,
        at: NOW - (40 - n) * HOUR,
      })),
      {
        item,
        day: "2026-12-08",
        text: "在 CodeShell 里核对",
        session: "codeshell:native-kept",
        source: "codeshell",
        title: "发版检查",
        project: "codeshell",
        at: NOW - HOUR / 2,
      },
      {
        item,
        day: "2026-12-08",
        text: "会话已删",
        session: "codeshell:native-gone",
        source: "codeshell",
        at: NOW - HOUR,
      },
    ]);
    const out = await f.query({ action: "get", item });
    expect(out.focus).toMatchObject({
      id: item,
      title: "0.12 发版",
      ended: false,
      note: "tag 等我点头",
    });
    expect(out.records).toHaveLength(MIMI_FOCUS_RECORDS_MAX);
    expect(out.more).toBe(true);
    // Records stand alone here, so each gives its day's weekday.
    expect(out.records[0]).toEqual({
      day: "2026-12-08",
      weekday: "Tuesday",
      at: "2026-12-08T11:30:00+08:00",
      text: "在 CodeShell 里核对",
      source: "codeshell",
      session: "发版检查",
      sessionId: "native-kept",
      project: "codeshell",
    });
    expect(out.records[1]).toMatchObject({ sessionId: "native-gone", gone: true });
    // Another app's session has no id Mimi could use.
    expect(out.records[2]).toEqual({
      day: "2026-12-07",
      weekday: "Monday",
      at: "2026-12-08T04:00:00+08:00",
      text: "第 32 条",
      source: "claude",
      session: "会话",
    });
    expect(out.records.at(-1).text).toBe("第 5 条");
    await expect(
      f.query({ action: "get", item: "ffffffff-0000-4000-8000-000000000000" }),
    ).rejects.toThrow("Focus is unavailable");
  });

  test("day: today by default, or the days up to one; each Focus named, at most 40 records", async () => {
    const f = fixture();
    const item = f.create("0.12 发版");
    f.records(
      [
        { item, day: "2026-12-08", text: "核对发版清单", at: NOW - HOUR },
        { item: null, day: "2026-12-08", text: "看了 a025", at: NOW - 2 * HOUR },
        { item, day: "2026-12-06", text: "合了内核", at: NOW - 50 * HOUR },
        { item, day: "2026-12-01", text: "更早的事", at: NOW - 170 * HOUR },
      ],
      [
        { day: "2026-12-08", text: "主要在收尾 0.12 发版。" },
        { day: "2026-12-06", text: "合了内核。" },
      ],
    );
    expect(await f.query({ action: "day" })).toEqual({
      today: "2026-12-08",
      todayWeekday: "Tuesday",
      thisWeek: THIS_WEEK,
      from: "2026-12-08",
      fromWeekday: "Tuesday",
      to: "2026-12-08",
      toWeekday: "Tuesday",
      days: [
        {
          // Once a day; its records do not repeat it.
          day: "2026-12-08",
          weekday: "Tuesday",
          summary: "主要在收尾 0.12 发版。",
          records: [
            {
              focus: "0.12 发版",
              day: "2026-12-08",
              at: "2026-12-08T11:00:00+08:00",
              text: "核对发版清单",
              source: "claude",
              session: "会话",
            },
            {
              focus: null,
              day: "2026-12-08",
              at: "2026-12-08T10:00:00+08:00",
              text: "看了 a025",
              source: "claude",
              session: "会话",
            },
          ],
        },
      ],
    });
    // Three days up to 12-07: only 12-06 has records; 12-01 is outside.
    const three = await f.query({ action: "day", day: "2026-12-07", days: 3 });
    expect(three.from).toBe("2026-12-05");
    // The first day with records is no Monday: each day says which day it is.
    expect(three).toMatchObject({ fromWeekday: "Saturday", toWeekday: "Monday" });
    expect(three.days.map((day: { day: string }) => day.day)).toEqual(["2026-12-06"]);
    expect(three.days[0].weekday).toBe("Sunday");
    expect(three.days[0].summary).toBe("合了内核。");
    expect(f.calls.at(-2)).toEqual({
      type: "read",
      query: { view: "days", before: "2026-12-08", limit: 3 },
    });
    // A day without records is an empty answer, not an error.
    expect(await f.query({ action: "day", day: "2026-11-20" })).toMatchObject({
      today: "2026-12-08",
      from: "2026-11-20",
      to: "2026-11-20",
      days: [],
    });

    const many = fixture();
    many.records(
      Array.from({ length: 50 }, (_, n) => ({
        item: null,
        day: n < 30 ? "2026-12-08" : "2026-12-07",
        text: `第 ${n} 条`,
        at: NOW - (n + 1) * 60_000,
      })),
    );
    const capped = await many.query({ action: "day", days: 2 });
    expect(capped.days[0].records).toHaveLength(30);
    expect(capped.days[1].records).toHaveLength(MIMI_FOCUS_DAY_RECORDS_MAX - 30);
    expect(capped.days[1].moreRecords).toBe(50 - MIMI_FOCUS_DAY_RECORDS_MAX);
    expect(capped.more).toBe(true);
  });

  test("day: text JSON must escape still fits; the oldest records give way, and it says so", async () => {
    const f = fixture();
    // Each `\` and `"` is two characters in JSON.
    const fill = (length: number) => '\\"'.repeat(length).slice(0, length);
    const item = f.create(fill(FOCUS_LIMITS.title));
    // Ten records a day from 12-08 back to 12-02; a higher n is older.
    const day = (n: number) => focusShiftDay("2026-12-08", -Math.floor(n / 10));
    f.records(
      Array.from({ length: 70 }, (_, n) => ({
        item,
        day: day(n),
        text: fill(FOCUS_LIMITS.record),
        title: fill(FOCUS_LIMITS.sessionTitle),
        project: fill(FOCUS_LIMITS.project),
        session: `codeshell:${"s".repeat(124)}${String(n).padStart(4, "0")}`,
        source: "codeshell",
        at: NOW - n * 60_000,
      })),
      Array.from({ length: 7 }, (_, n) => ({ day: day(n * 10), text: fill(FOCUS_LIMITS.day) })),
    );
    const answer = await f.query({ action: "day", day: "2026-12-08", days: 7 });
    // Measured with every weekday in it.
    expect(answer.todayWeekday).toBe("Tuesday");
    for (const entry of answer.days) expect(entry.weekday).toBe(focusWeekdayName(entry.day));
    expect(JSON.stringify(answer).length).toBeLessThanOrEqual(MIMI_FOCUS_DAY_JSON_MAX);
    expect(answer.more).toBe(true);
    // The newest records stay, in order, and every day keeps its summary.
    const shown: string[] = answer.days.flatMap(
      (entry: { records: Array<{ sessionId: string }> }) =>
        entry.records.map((row) => row.sessionId.slice(-4)),
    );
    expect(shown.length).toBeGreaterThan(MIMI_FOCUS_DAY_RECORDS_MAX / 2);
    expect(shown.length).toBeLessThan(MIMI_FOCUS_DAY_RECORDS_MAX);
    expect(shown).toEqual(shown.map((_, n) => String(n).padStart(4, "0")));
    expect(answer.days).toHaveLength(7);
    for (const entry of answer.days) expect(entry.summary).toBe(fill(FOCUS_LIMITS.day));
    // What was left out is counted on its own day.
    expect(
      answer.days.reduce(
        (sum: number, entry: { records: unknown[]; moreRecords?: number }) =>
          sum + entry.records.length + (entry.moreRecords ?? 0),
        0,
      ),
    ).toBe(70);
  });

  test("day: today is the owner's date by the clock and offset given, whatever the process's zone", async () => {
    const zone = process.env.TZ;
    // 2026-12-07 23:00 in New York is already 12-08 at UTC+8, where the owner is.
    process.env.TZ = "America/New_York";
    try {
      const f = fixture();
      // 12-08 is a Tuesday wherever the process is; New York's clock still says Monday.
      expect(await f.query({ action: "day" })).toMatchObject({
        today: "2026-12-08",
        todayWeekday: "Tuesday",
        thisWeek: THIS_WEEK,
        from: "2026-12-08",
        to: "2026-12-08",
        toWeekday: "Tuesday",
      });
      expect(f.calls[0]).toEqual({
        type: "read",
        query: { view: "days", before: "2026-12-09", limit: 1 },
      });
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test("week: this or last week's report by the dates counted here, whichever was written last", async () => {
    const f = fixture();
    const dates = { today: "2026-12-08", todayWeekday: "Tuesday", thisWeek: THIS_WEEK };
    // None written for it: its dates still say which week it is, this one up to today.
    expect(await f.query({ action: "week" })).toEqual({
      ...dates,
      week: THIS_WEEK,
      report: null,
    });
    f.store.run(
      { type: "week", week: { week: "2026-12-07", text: "本周的周报", by: "external" } },
      permit(),
    );
    // Last week's, written after this week's: "this week" is still this week's.
    f.store.run(
      { type: "week", week: { week: "2026-11-30", text: "上周重写的周报", by: "api" } },
      permit(),
    );
    expect(await f.query({ action: "week" })).toEqual({
      ...dates,
      week: THIS_WEEK,
      report: { writtenAt: expect.stringMatching(/\+08:00$/u), text: "本周的周报" },
    });
    // Last week is over: Monday to Sunday.
    expect(await f.query({ action: "week", week: "last" })).toEqual({
      ...dates,
      week: { from: "2026-11-30", fromWeekday: "Monday", to: "2026-12-06", toWeekday: "Sunday" },
      report: { writtenAt: expect.stringMatching(/\+08:00$/u), text: "上周重写的周报" },
    });
    expect(f.calls.at(-1)).toEqual({
      type: "read",
      query: { view: "week", week: "2026-11-30" },
    });
  });

  test("week: this week is the owner's, by the clock and offset given, whatever the process's zone", async () => {
    const zone = process.env.TZ;
    // 2026-12-07 00:30 at UTC+8 is still Sunday 12-06 in New York: the owner's week has begun.
    process.env.TZ = "America/New_York";
    try {
      const f = fixture();
      const reads = createMimiFocusReads({
        read: f.log,
        now: () => Date.UTC(2026, 11, 6, 16, 30),
        timezoneOffsetMin: () => OFFSET,
      });
      const monday = {
        from: "2026-12-07",
        fromWeekday: "Monday",
        to: "2026-12-07",
        toWeekday: "Monday",
      };
      expect(await reads.focusQuery({ action: "week" })).toMatchObject({
        today: "2026-12-07",
        todayWeekday: "Monday",
        thisWeek: monday,
        week: monday,
      });
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test("what it reads through takes reads only: Mimi's Focus tool has no way to write", () => {
    const read: FocusLogRead = async () => ({}) as never;
    // Never called: the type is what is checked, and a write does not pass it.
    const write = () =>
      // @ts-expect-error A write is not a read.
      read({ type: "edit", edit: { op: "create", title: "不能新建" } });
    expect(typeof write).toBe("function");
  });

  test("an invalid query is refused before anything is read", async () => {
    const f = fixture();
    for (const args of [{ action: "list", limit: 99 }, { action: "day", days: 8 }, {}])
      await expect(f.query(args)).rejects.toThrow("invalid Focus query");
    expect(f.calls).toEqual([]);
  });

  test("with every field at its limit, each answer stays under what the tool accepts", async () => {
    const f = fixture();
    const long = (char: string, length: number) => char.repeat(length);
    const items = Array.from({ length: MIMI_FOCUS_LIST_MAX }, (_, n) =>
      f.create(
        long("题", FOCUS_LIMITS.title - 2) + String(n).padStart(2, "0"),
        long("注", FOCUS_LIMITS.note),
      ),
    );
    const day = (n: number) => `2026-12-0${2 + (n % 7)}`;
    const full = (
      item: string,
      n: number,
    ): Partial<FocusRecord> & Pick<FocusRecord, "item" | "day" | "text"> => ({
      item,
      day: day(n),
      text: long("记", FOCUS_LIMITS.record),
      title: long("会", FOCUS_LIMITS.sessionTitle),
      project: long("p", FOCUS_LIMITS.project),
      // The longest session id there is.
      session: `codeshell:${long("s", 124)}${String(n).padStart(4, "0")}`,
      source: "codeshell",
      at: NOW - n * 60_000,
    });
    f.records(
      Array.from({ length: 70 }, (_, n) => full(items[n % 2]!, n)),
      Array.from({ length: 7 }, (_, n) => ({ day: day(n), text: long("结", FOCUS_LIMITS.day) })),
    );
    // Every other Focus gets a newest record too, on a day before the seven read below.
    f.records(
      items.slice(2).map((item, n) => ({
        ...full(item, 100 + n),
        day: "2026-12-01",
        at: NOW - 200 * HOUR - n * 60_000,
      })),
    );
    f.store.run(
      {
        type: "week",
        week: { week: "2026-12-07", text: long("周", FOCUS_LIMITS.week), by: "api" },
      },
      permit(),
    );
    const list = await f.query({ action: "list" });
    const get = await f.query({ action: "get", item: items[0] });
    const days = await f.query({ action: "day", day: "2026-12-08", days: 7 });
    const week = await f.query({ action: "week" });
    // Each answer is at its own cap, so this is the largest it gets.
    expect(list.focuses).toHaveLength(MIMI_FOCUS_LIST_MAX);
    expect(get.records).toHaveLength(MIMI_FOCUS_RECORDS_MAX);
    expect(
      days.days.reduce((sum: number, day: { records: unknown[] }) => sum + day.records.length, 0),
    ).toBe(MIMI_FOCUS_DAY_RECORDS_MAX);
    expect(days.days).toHaveLength(7);
    expect(week.report.text).toHaveLength(FOCUS_LIMITS.week);
    // Measured with their weekdays.
    expect(
      list.focuses.every(
        (focus: { latest?: { text: string; weekday?: string } }) =>
          focus.latest?.text.length === FOCUS_LIMITS.record && focus.latest.weekday,
      ),
    ).toBe(true);
    expect(get.records.every((row: { weekday?: string }) => row.weekday)).toBe(true);
    expect(days.days.every((entry: { weekday?: string }) => entry.weekday)).toBe(true);
    for (const answer of [list, get, days, week])
      expect(JSON.stringify(answer).length).toBeLessThan(TOOL_RESULT_MAX);
  });
});

describe("Mimi's Focus reads through the notice tools' host gate", () => {
  function gate() {
    const f = fixture();
    const handlers = new Map<string, HostActionHandler>();
    const tools = wireMimiNoticeTools({
      bridge: {
        setHostActionHandler: (action, handler) => {
          handlers.set(action, handler);
          return () => handlers.delete(action);
        },
      },
      isMimiSession: (id) => id === MIMI,
      ledger: {} as never,
      queryTasks: async () => ({ tasks: [] }),
      focusRead: f.log,
      controls: () => undefined,
      settingsView: () => ({}) as never,
      channels: () => [],
      sessionTitle: () => undefined,
      isOwnerConversation: () => false,
      now: () => NOW,
      timezoneOffsetMin: () => OFFSET,
    });
    return { f, tools, read: handlers.get(PET_FOCUS_QUERY_ACTION)! };
  }

  test("answers only Mimi's own Session, only in the owner's turn, checked again after the read", async () => {
    const { f, tools, read } = gate();
    expect(read).toBeDefined();
    await expect(read(MIMI, { action: "list" })).rejects.toThrow(
      "Focus is readable only in the owner's turn",
    );
    tools.turnGate.begin(MIMI, false); // a group chat's turn
    await expect(read(MIMI, { action: "list" })).rejects.toThrow("only in the owner's turn");
    tools.turnGate.begin(MIMI, true);
    await expect(read("s-work", { action: "list" })).rejects.toThrow(
      "only Mimi's Session may read Focus",
    );
    expect(f.calls).toEqual([]);
    expect(await read(MIMI, { action: "list" })).toMatchObject({ focuses: [], ended: 0 });
    // The owner's authority lapsed while the log was read: the answer is withheld.
    let checks = 0;
    tools.turnGate.begin(MIMI, true, async () => ++checks === 1);
    await expect(read(MIMI, { action: "week" })).rejects.toThrow("only in the owner's turn");
    tools.turnGate.end(MIMI);
    await expect(read(MIMI, { action: "week" })).rejects.toThrow("only in the owner's turn");
    tools.dispose();
  });

  test("an external Mimi runtime reads through the same gate", async () => {
    const { tools } = gate();
    await expect(
      tools.readNotice(MIMI, PET_FOCUS_QUERY_ACTION, { action: "week" }),
    ).rejects.toThrow("only in the owner's turn");
    tools.turnGate.begin(MIMI, true);
    expect(await tools.readNotice(MIMI, PET_FOCUS_QUERY_ACTION, { action: "week" })).toEqual({
      today: "2026-12-08",
      todayWeekday: "Tuesday",
      thisWeek: THIS_WEEK,
      week: THIS_WEEK,
      report: null,
    });
    tools.dispose();
  });
});
