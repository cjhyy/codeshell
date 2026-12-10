import { parsePetFocusQuery } from "@cjhyy/code-shell-pet/protocol";
import {
  focusLine,
  focusShiftDay,
  type FocusLogCall,
  type FocusLogResult,
  type FocusRecordView,
} from "../../shared/focus-log.js";
import {
  focusWeekdayName,
  focusWeekStartOf,
  type FocusWeekChoice,
} from "../../shared/focus-week.js";
import { hostTimezoneOffsetMin } from "./pet-notice-policy.js";
import { localIsoTime } from "./pet-notice-reply-interpreter.js";

/**
 * What Mimi's read-only Focus tool sees (design §9): the open Focuses, one
 * Focus's note and latest records, the day reports and this or last week's
 * report, read from the log on the Host's storage thread when she asks.
 * Every answer is bounded; no session folder ever leaves main. Times are
 * owner-local ISO, and the dates a question is about (today, this week) are
 * counted here, never left to the model; so is every date's weekday.
 */

/** Open Focuses in one `list`. */
export const MIMI_FOCUS_LIST_MAX = 30;
/** Records in one `get`. */
export const MIMI_FOCUS_RECORDS_MAX = 30;
/** Records in one `day`, over all its days, newest day first. */
export const MIMI_FOCUS_DAY_RECORDS_MAX = 40;
/**
 * A `day` answer's JSON, below the 40,000 characters the tool accepts. JSON
 * doubles a `\` or `"`, so 40 records at their limits can pass that; the
 * oldest records give way first.
 */
export const MIMI_FOCUS_DAY_JSON_MAX = 36_000;
const LIST_NOTE_MAX = 200;
const SESSION_TITLE_MAX = 80;

/** A read of the Focus log and nothing else: Mimi's Focus tool is given no way to write it. */
export type FocusLogRead = <C extends Extract<FocusLogCall, { type: "read" }>>(
  call: C,
) => Promise<FocusLogResult<C>>;

export interface MimiFocusReadsDeps {
  /** Reads of the log on the Host's storage thread. */
  read: FocusLogRead;
  now?: () => number;
  timezoneOffsetMin?: (ms: number) => number;
}

export function createMimiFocusReads(deps: MimiFocusReadsDeps) {
  const now = deps.now ?? Date.now;
  const offset = deps.timezoneOffsetMin ?? hostTimezoneOffsetMin;
  const iso = (ms: number) => localIsoTime(ms, offset(ms));
  /** The owner's date now, by the same clock and offset as every time in an answer. */
  const today = () => iso(now()).slice(0, 10);
  /** Two dates, each with its weekday. */
  const range = (from: string, to: string) => ({
    from,
    fromWeekday: focusWeekdayName(from),
    to,
    toWeekday: focusWeekdayName(to),
  });
  /**
   * A week's dates from its Monday, counted as the Focus tab counts them: this
   * week runs to `day` (today), since no later day is in it yet; last week runs
   * to its Sunday.
   */
  const weekOf = (choice: FocusWeekChoice, day = today()) => {
    const from = focusWeekStartOf(day, choice);
    return range(from, choice === "this" ? day : focusShiftDay(from, 6));
  };
  /** What "today" and "this week" are, for a question about them, from one reading of the clock. */
  const calendar = (day = today()) => ({
    today: day,
    todayWeekday: focusWeekdayName(day),
    thisWeek: weekOf("this", day),
  });

  /**
   * A record as Mimi reads it: what was done, when, and in which session. One
   * that stands alone gives its weekday; under a day, the day gives it.
   */
  const record = (row: FocusRecordView, alone = false) => ({
    day: row.day,
    ...(alone ? { weekday: focusWeekdayName(row.day) } : {}),
    at: iso(row.at),
    text: row.text,
    source: row.source,
    session: focusLine(row.title, SESSION_TITLE_MAX),
    // A CodeShell session can be looked up with Sessions; another app's cannot.
    ...(row.source === "codeshell" ? { sessionId: row.session.slice("codeshell:".length) } : {}),
    ...(row.project ? { project: row.project } : {}),
    ...(row.gone ? { gone: true } : {}),
  });

  async function list() {
    const overview = await deps.read({ type: "read", query: { view: "overview" } });
    // The overview lists the open Focuses first, latest activity first.
    const open = overview.items.filter((item) => !item.closed);
    return {
      now: iso(now()),
      ...calendar(),
      ...(overview.status.lastRunAt !== undefined
        ? { lastOrganizedAt: iso(overview.status.lastRunAt) }
        : {}),
      focuses: open.slice(0, MIMI_FOCUS_LIST_MAX).map((item) => {
        const note = focusLine(item.note, LIST_NOTE_MAX);
        return {
          id: item.id,
          title: item.title,
          lastActiveAt: iso(item.lastAt),
          sessions: item.sessions,
          ...(item.last
            ? {
                latest: {
                  day: item.last.day,
                  weekday: focusWeekdayName(item.last.day),
                  text: item.last.text,
                },
              }
            : {}),
          ...(note ? { note } : {}),
        };
      }),
      ...(open.length > MIMI_FOCUS_LIST_MAX ? { more: open.length - MIMI_FOCUS_LIST_MAX } : {}),
      ended: overview.items.length - open.length,
      ...(overview.other.sessions
        ? {
            notInAnyFocus: {
              sessions: overview.other.sessions,
              lastActiveAt: iso(overview.other.lastAt),
            },
          }
        : {}),
    };
  }

  async function get(item: string) {
    // Each day holds at least one record, so the newest 30 days hold the newest 30 records.
    const view = await deps.read({
      type: "read",
      query: { view: "item", item, limit: MIMI_FOCUS_RECORDS_MAX },
    });
    const focus = view.item!;
    // Newest day first, newest first within a day, as the view hands them out.
    const records = view.days.flatMap((day) => day.records);
    return {
      focus: {
        id: focus.id,
        title: focus.title,
        ended: focus.closed,
        note: focus.note,
        createdAt: iso(focus.createdAt),
        updatedAt: iso(focus.updatedAt),
      },
      records: records.slice(0, MIMI_FOCUS_RECORDS_MAX).map((row) => record(row, true)),
      ...(records.length > MIMI_FOCUS_RECORDS_MAX || view.more ? { more: true } : {}),
    };
  }

  /** `count` days up to `asked`, today when absent. */
  async function days(asked: string | undefined, count: number) {
    const dates = calendar();
    const last = asked ?? dates.today;
    const first = focusShiftDay(last, 1 - count);
    const [view, overview] = await Promise.all([
      deps.read({
        type: "read",
        query: { view: "days", before: focusShiftDay(last, 1), limit: count },
      }),
      deps.read({ type: "read", query: { view: "overview" } }),
    ]);
    const titles = new Map(overview.items.map((item) => [item.id, item.title] as const));
    let left = MIMI_FOCUS_DAY_RECORDS_MAX;
    const kept = view.days
      .filter((day) => day.day >= first)
      .map((day) => {
        const shown = day.records.slice(0, left);
        left -= shown.length;
        return { day, shown };
      });
    const answer = () => {
      const listed = kept.map(({ day, shown }) => ({
        day: day.day,
        weekday: focusWeekdayName(day.day),
        ...(day.text ? { summary: day.text } : {}),
        records: shown.map((row) => ({
          focus: row.item === null ? null : (titles.get(row.item) ?? null),
          ...record(row),
        })),
        ...(day.records.length > shown.length
          ? { moreRecords: day.records.length - shown.length }
          : {}),
      }));
      return {
        ...dates,
        ...range(first, last),
        days: listed,
        // Some records were left out: fewer days show more of each.
        ...(listed.some((day) => day.moreRecords) ? { more: true } : {}),
      };
    };
    let result = answer();
    // Measured as the tool sends it. The oldest record gives way first: the last day's last one.
    let at = kept.length - 1;
    while (JSON.stringify(result).length > MIMI_FOCUS_DAY_JSON_MAX && at >= 0) {
      const day = kept[at]!;
      if (day.shown.length) {
        day.shown = day.shown.slice(0, -1);
        result = answer();
      } else at -= 1;
    }
    return result;
  }

  async function week(choice: FocusWeekChoice) {
    const day = today();
    const asked = weekOf(choice, day);
    const { report } = await deps.read({
      type: "read",
      query: { view: "week", week: asked.from },
    });
    return {
      ...calendar(day),
      week: asked,
      // None written for that week: its days are still there to read.
      report: report ? { writtenAt: iso(report.at), text: report.text } : null,
    };
  }

  return {
    /** `PET_FOCUS_QUERY_ACTION`: args already shaped by the tool, re-validated here. */
    async focusQuery(args: Record<string, unknown>): Promise<unknown> {
      const query = parsePetFocusQuery(args);
      if (!query) throw new Error("invalid Focus query");
      if (query.action === "list") return list();
      if (query.action === "get") return get(query.item);
      if (query.action === "day") return days(query.day, query.days);
      return week(query.week);
    },
  };
}

export type MimiFocusReads = ReturnType<typeof createMimiFocusReads>;
