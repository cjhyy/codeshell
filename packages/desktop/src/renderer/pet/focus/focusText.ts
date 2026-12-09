import type { TFunction, TranslationKey } from "../../i18n";
import {
  FOCUS_LIMITS,
  focusDay,
  type FocusEditRefusal,
  type FocusOrganizeResult,
  type FocusOrganizeStatus,
  type FocusOverview,
  type FocusRecordView,
  type FocusUnread,
} from "../../../shared/focus-log";

/** Electron's fixed wrapper around an error thrown in Main. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/;

/** An error's own words, without Electron's wrapper. */
export function focusErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(IPC_PREFIX, "");
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function weekdayOf(t: TFunction, day: string): string {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return t(`focus.weekday.${WEEKDAYS[new Date(year, month - 1, date).getDay()]}`);
}

/** The calendar day before `now`'s, across a daylight-saving change too. */
function dayBefore(now: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() - 1);
  return focusDay(date.getTime());
}

/** "12-08", or the whole date in another year. */
function shortDate(day: string, now: number): string {
  return day.slice(0, 4) === focusDay(now).slice(0, 4) ? day.slice(5) : day;
}

/** 今天, 昨天, or the date. */
export function focusRelativeDay(t: TFunction, day: string, now: number): string {
  if (day === focusDay(now)) return t("focus.day.today");
  if (day === dayBefore(now)) return t("focus.day.yesterday");
  return shortDate(day, now);
}

/** A day's heading: "12-08 周二". */
export function focusDayTitle(t: TFunction, day: string, now: number): string {
  return t("focus.day.title", { date: shortDate(day, now), weekday: weekdayOf(t, day) });
}

/** "21:40" today; "昨天 21:40" or "12-06 21:40" before. */
export function focusTime(t: TFunction, at: number, now: number): string {
  const date = new Date(at);
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
  const day = focusDay(at);
  return day === focusDay(now) ? clock : `${focusRelativeDay(t, day, now)} ${clock}`;
}

export type FocusFailedRun = Extract<FocusOrganizeResult, { status: "failed" }>;

/** What a failed run tells the owner. An external model's failure says no API model stood in. */
export function focusFailureText(t: TFunction, failed: FocusFailedRun): string {
  const detail = failed.detail?.trim();
  const noFallback = failed.by === "external" ? t("focus.failure.noFallback") : "";
  switch (failed.code) {
    case "busy":
      return t("focus.failure.busy");
    case "full":
      return t("focus.failure.full");
    case "no-model":
      return t("focus.failure.noModel");
    case "read":
      return detail ? t("focus.failure.readDetail", { detail }) : t("focus.failure.read");
    case "invalid-answer":
      return t("focus.failure.invalidAnswer");
    case "timeout":
      return t("focus.failure.timeout") + noFallback;
    case "provider":
      return (
        (detail ? t("focus.failure.providerDetail", { detail }) : t("focus.failure.provider")) +
        noFallback
      );
    case "storage":
      return detail ? t("focus.failure.storageDetail", { detail }) : t("focus.failure.storage");
  }
}

const REFUSALS = {
  full: "focus.refused.full",
  "ignored-full": "focus.refused.ignoredFull",
  closed: "focus.refused.closed",
  unavailable: "focus.refused.unavailable",
  "record-unavailable": "focus.refused.recordUnavailable",
} as const satisfies Record<FocusEditRefusal, TranslationKey>;

/** Why a change was not made, as a sentence. */
export function focusRefusalText(t: TFunction, reason: FocusEditRefusal): string {
  const count = reason === "ignored-full" ? FOCUS_LIMITS.planSessions : FOCUS_LIMITS.openItems;
  return t(REFUSALS[reason], { count });
}

/** What the last run did not read; the next run reads it. */
export function focusUnreadNotes(t: TFunction, unread: FocusUnread | undefined): string[] {
  const notes: string[] = [];
  if (unread?.failed?.length)
    notes.push(
      t("focus.status.unreadFailed", {
        sources: unread.failed
          .map((source) => t(`pet.recent.source.${source}`))
          .join(t("focus.common.listSeparator")),
      }),
    );
  if (unread?.truncated?.length) notes.push(t("focus.status.unreadTruncated"));
  return notes;
}

export interface FocusStatusView {
  text: string;
  tone: "muted" | "error";
  /** "retry" after a failure; "continue" while parts are left. */
  action?: "retry" | "continue";
  running?: true;
  /** Further lines: what a failed run saved first, what was not read. */
  notes: string[];
}

/**
 * The one line under the header: a run in progress, the last failure, parts
 * still to organize, or how the last run ended. Null when there is nothing to say.
 */
export function focusStatusView(
  t: TFunction,
  organize: FocusOrganizeStatus | null,
  overview: FocusOverview | null,
): FocusStatusView | null {
  if (organize?.state === "running")
    return {
      text:
        organize.batches > 0
          ? t("focus.status.batch", { batch: organize.batch, batches: organize.batches })
          : t("focus.status.reading"),
      tone: "muted",
      running: true,
      notes: [],
    };
  const last = organize?.last;
  const notes = focusUnreadNotes(t, last?.unread);
  if (last?.status === "failed")
    return {
      text: focusFailureText(t, last),
      tone: "error",
      action: "retry",
      notes: [
        ...(last.records > 0 ? [t("focus.status.partial", { count: last.records })] : []),
        ...notes,
      ],
    };
  const left = overview?.status.left ?? 0;
  if (left > 0)
    return {
      text: t("focus.status.left", { count: left }),
      tone: "muted",
      action: "continue",
      notes,
    };
  if (last?.status === "empty") return { text: t("focus.status.empty"), tone: "muted", notes };
  if (last?.status === "done")
    return {
      text: t("focus.status.done", { sessions: last.sessions, items: last.items }),
      tone: "muted",
      notes,
    };
  return null;
}

export interface FocusDayGroup {
  /** Null: the records in no Focus. */
  item: string | null;
  title: string;
  records: FocusRecordView[];
}

/** One day's records by Focus, in the order of each Focus's newest record; 其他 last. */
export function focusDayGroups(
  t: TFunction,
  records: readonly FocusRecordView[],
  titles: ReadonlyMap<string, string>,
): FocusDayGroup[] {
  const groups = new Map<string | null, FocusDayGroup>();
  for (const record of records) {
    const group = groups.get(record.item) ?? {
      item: record.item,
      title:
        record.item === null
          ? t("focus.days.other")
          : (titles.get(record.item) ?? t("focus.days.unknown")),
      records: [],
    };
    group.records.push(record);
    groups.set(record.item, group);
  }
  const other = groups.get(null);
  groups.delete(null);
  return [...groups.values(), ...(other ? [other] : [])];
}

/** One day report as Markdown, with the whole date, for pasting elsewhere. */
export function focusDayMarkdown(
  t: TFunction,
  day: { day: string; text?: string; records: readonly FocusRecordView[] },
  titles: ReadonlyMap<string, string>,
): string {
  const lines = [
    `## ${t("focus.day.title", { date: day.day, weekday: weekdayOf(t, day.day) })}`,
    "",
  ];
  if (day.text) lines.push(day.text, "");
  for (const group of focusDayGroups(t, day.records, titles)) {
    lines.push(`### ${group.title}`, "");
    for (const record of group.records)
      lines.push(`- ${t(`pet.recent.badge.${record.source}`)} ${record.text}`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
