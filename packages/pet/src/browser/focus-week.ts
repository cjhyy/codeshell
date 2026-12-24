/**
 * Focus week reports: which week, and how generating one goes. A week is the
 * owner's local calendar week, Monday 00:00 to the next Monday 00:00. It is
 * counted in calendar days, never in hours: a week with a daylight-saving
 * change is 167 or 169 hours long.
 */
import {
  focusDay,
  focusShiftDay,
  focusWeekday,
  type FocusChannel,
  type FocusExternalFailure,
  type FocusOrganizeFailure,
} from "./focus-log.js";

/** The week `now` is in, or the one before it. */
export type FocusWeekChoice = "this" | "last";

/** The Monday that starts the week of the calendar day `today`, or of the week before. */
export function focusWeekStartOf(today: string, choice: FocusWeekChoice = "this"): string {
  const back = ((focusWeekday(today) + 6) % 7) + (choice === "last" ? 7 : 0);
  return focusShiftDay(today, -back);
}

/** The Monday that starts the local week of `now`, or of the week before. */
export function focusWeekStart(now: number, choice: FocusWeekChoice = "this"): string {
  return focusWeekStartOf(focusDay(now), choice);
}

/** In `focusWeekday`'s order: Sunday first. */
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/**
 * A calendar day's weekday in English ("Saturday"), from the date alone: no
 * clock or time zone takes part, so it is never a day off. Given beside a
 * date so a model never has to work one out.
 */
export function focusWeekdayName(day: string): (typeof WEEKDAY_NAMES)[number] {
  return WEEKDAY_NAMES[focusWeekday(day)]!;
}

/** Why a week report was not written: the same reasons an organize run gives. */
export type FocusWeekFailure = Extract<
  FocusOrganizeFailure,
  | "settings-unreadable"
  | "no-model"
  | "model-unavailable"
  | "invalid-answer"
  | "timeout"
  | "provider"
  | "storage"
>;

export type FocusWeekResult =
  /** Stored as the newest report of `week`. */
  | { status: "done"; at: number; week: string }
  /** The week has no record, so no model was asked. */
  | { status: "empty"; at: number; week: string }
  | {
      status: "failed";
      at: number;
      week: string;
      code: FocusWeekFailure;
      /**
       * What the failing part reported, for the log. A window shows it only as an
       * external runtime's own words (`external: "reported"`); everything else it
       * says in its own language, by `code` and `external`.
       */
      detail?: string;
      /** Which kind of model failed: for `invalid-answer`, `timeout` and `provider`. */
      by?: FocusChannel;
      /** For `provider` by an external model: its question's own reason, when it has one. */
      external?: FocusExternalFailure;
    };

export type FocusWeekStatus =
  | { state: "idle"; last?: FocusWeekResult }
  | { state: "running"; week: string; startedAt: number; last?: FocusWeekResult };

/** A window's week request: start one (or join the one running), or ask how it is going. */
export type FocusWeekRequest = "status" | { action: "start"; week: FocusWeekChoice };

export function focusWeekRequest(input: unknown): FocusWeekRequest {
  if (input === "status") return input;
  const value = input as Record<string, unknown> | null | undefined;
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => key === "action" || key === "week") &&
    value.action === "start" &&
    (value.week === "this" || value.week === "last")
  )
    return { action: "start", week: value.week };
  throw Error("Invalid Focus week request");
}
