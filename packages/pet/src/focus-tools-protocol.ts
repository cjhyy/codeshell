/**
 * Wire contract of Mimi's read-only Focus tool: what she may ask the host
 * about the owner's Focuses (the things they follow, what each session did
 * each day, the day and week reports). Shared by the worker-side tool and the
 * Desktop host, which re-validates every query and decides authority from
 * the authenticated turn, never from these fields.
 *
 * One synchronous host loopback (`requestHostAction`):
 * {@link PET_FOCUS_QUERY_ACTION} with {@link PetFocusQuery}. There is no
 * change: Mimi cannot edit a note, create a Focus or start organizing.
 */

export const PET_FOCUS_QUERY_ACTION = "pet.focus.query";

export const PET_FOCUS_ACTIONS = ["list", "get", "day", "week"] as const;
export type PetFocusAction = (typeof PET_FOCUS_ACTIONS)[number];

/** One `day` read covers at most this many days. */
export const PET_FOCUS_DAYS_MAX = 7;

/**
 * The week a `week` read is about, by the owner's local calendar: this week
 * from Monday to today, last week from Monday to Sunday.
 */
export const PET_FOCUS_WEEKS = ["this", "last"] as const;
export type PetFocusWeek = (typeof PET_FOCUS_WEEKS)[number];

export type PetFocusQuery =
  /** Open Focuses, latest activity first. */
  | { action: "list" }
  /** One Focus: its note and latest records. */
  | { action: "get"; item: string }
  /** `days` day reports up to `day` (owner-local, YYYY-MM-DD; today when absent). */
  | { action: "day"; day?: string; days: number }
  /** The weekly report of this week (when absent) or last week; the host counts the dates. */
  | { action: "week"; week: PetFocusWeek };

const FOCUS_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

/** A real calendar day: 2026-02-31 is not one. */
function isPetFocusDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const [year, month, date] = value.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10) === value;
}

export function parsePetFocusQuery(value: unknown): PetFocusQuery | undefined {
  if (!isRecord(value)) return undefined;
  const { action } = value;
  if (action === "list") return onlyKeys(value, ["action"]) ? { action } : undefined;
  if (action === "week") {
    const week = value.week ?? "this";
    return onlyKeys(value, ["action", "week"]) && (week === "this" || week === "last")
      ? { action, week }
      : undefined;
  }
  if (action === "get")
    return onlyKeys(value, ["action", "item"]) &&
      typeof value.item === "string" &&
      FOCUS_ID.test(value.item)
      ? { action, item: value.item }
      : undefined;
  if (action === "day") {
    if (!onlyKeys(value, ["action", "day", "days"])) return undefined;
    if (value.day !== undefined && !isPetFocusDay(value.day)) return undefined;
    const days = value.days ?? 1;
    if (
      !Number.isSafeInteger(days) ||
      (days as number) < 1 ||
      (days as number) > PET_FOCUS_DAYS_MAX
    )
      return undefined;
    return {
      action,
      ...(value.day !== undefined ? { day: value.day as string } : {}),
      days: days as number,
    };
  }
  return undefined;
}
