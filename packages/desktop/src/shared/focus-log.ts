/**
 * Focus: the things the owner is following, and what each session did on each
 * day. One append-only log is the only store; items, timelines and day reports
 * are replayed from it.
 */

export const FOCUS_LOG_FILE = ".focus-log-v2.jsonl";
export const FOCUS_LEGACY_FILE = ".focus-v1.json";

export const FOCUS_LIMITS = {
  lineBytes: 64 * 1024,
  title: 60,
  note: 4_000,
  record: 160,
  day: 600,
  week: 4_000,
  sessionTitle: 160,
  project: 80,
  /**
   * A Claude Code or Codex session's folder, kept so the session can be opened
   * again. With the other limits the largest valid run stays under `lineBytes`.
   */
  cwd: 300,
  openItems: 100,
  newItemsPerRun: 3,
  recordsPerRun: 20,
  /** With the other limits this keeps the largest valid run under `lineBytes`. */
  daysPerRun: 7,
  warnBytes: 8 * 1024 * 1024,
  /** A session's "organized up to" mark never reaches further back than this. */
  lookbackMs: 14 * 24 * 60 * 60_000,
  firstLookbackMs: 7 * 24 * 60 * 60_000,
  /**
   * Sessions one organize run hands the session reader: its newest marks, the
   * ignored sessions, and the CodeShell sessions pinned to an open Focus. A mark
   * past it is left out (that session is only read again); an ignore past it is
   * refused, because leaving one out would hand that session to a model; a pin
   * past it is left out (only its record is not made).
   */
  planSessions: 5_000,
} as const;

/** A hidden organize question's Session id: this, then a random UUID. */
export const FOCUS_QUESTION_PREFIX = "pet-focus-";

export type FocusSource = "codeshell" | "claude" | "codex";
export type FocusTrigger = "manual" | "schedule";
/** Which kind of model wrote a run. Usage is never stored here. */
export type FocusChannel = "external" | "api";
export type FocusSegmentState = "running" | "done" | "failed" | "unknown";

export const FOCUS_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const FOCUS_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const FOCUS_SESSION = /^(codeshell|claude|codex):(?!\.$)(?!.*\.\.)[A-Za-z0-9_.-]{1,128}$/;

/** One session's work on one local day. `(session, day)` is its key. */
export interface FocusRecord {
  session: string;
  day: string;
  /** null: not attached to any Focus ("其他"). */
  item: string | null;
  text: string;
  /** Kept with the record so it stays readable after the session is gone. */
  title: string;
  project?: string;
  /** Only a Claude Code or Codex session's: its folder, to open it again. Never sent to a model. */
  cwd?: string;
  source: FocusSource;
  /** Time of the last message this record covers. */
  at: number;
}

export interface FocusItem {
  id: string;
  title: string;
  note: string;
  closed: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** What the log stores for one user change. */
export type FocusEdit =
  | { op: "create"; item: string; title: string }
  | { op: "rename"; item: string; title: string }
  | { op: "note"; item: string; note: string }
  | { op: "close" | "reopen" | "delete"; item: string }
  | { op: "merge"; item: string; into: string }
  | { op: "move"; session: string; item: string | null }
  | { op: "ignore" | "unignore"; session: string }
  | { op: "drop"; session: string; day: string };

interface FocusEventBase {
  v: 1;
  id: string;
  at: number;
}

export interface FocusRunBody {
  trigger: FocusTrigger;
  by: FocusChannel;
  newItems: Array<{ id: string; title: string }>;
  records: FocusRecord[];
  days: Array<{ day: string; text: string }>;
  /** Per session: the time of the last message this run has covered. */
  seen: Array<{ session: string; at: number }>;
  /** Segments still waiting after this run. */
  left: number;
}

export type FocusEvent =
  | (FocusEventBase & {
      kind: "import";
      items: Array<{ id: string; title: string; closed: boolean }>;
    })
  | (FocusEventBase & { kind: "run" } & FocusRunBody)
  | (FocusEventBase & { kind: "edit"; edit: FocusEdit })
  | (FocusEventBase & { kind: "week" } & FocusWeekBody);

/** One week report as stored. Regenerating a week stores another; the newest wins. */
export interface FocusWeekBody {
  /** The Monday the local week starts on. */
  week: string;
  /** Markdown that code laid out from a checked answer. */
  text: string;
  by: FocusChannel;
}

export interface FocusWeekReport extends FocusWeekBody {
  at: number;
}

/** The newest week report stored, whichever week it covers, or the asked week's newest. */
export interface FocusWeekView {
  report?: FocusWeekReport;
}

/** A user change as the window sends it. Item changes carry the revision they saw. */
export type FocusEditInput =
  | { op: "create"; title: string }
  | { op: "rename"; item: string; expectedRevision: number; title: string }
  | { op: "note"; item: string; expectedRevision: number; note: string }
  | { op: "close" | "reopen" | "delete"; item: string; expectedRevision: number }
  | { op: "merge"; item: string; expectedRevision: number; into: string }
  | { op: "move"; session: string; item: string | null }
  | { op: "ignore" | "unignore"; session: string }
  | { op: "drop"; session: string; day: string };

export type FocusViewQuery =
  | { view: "overview" }
  | { view: "item"; item: string | null; before?: string; limit?: number }
  | { view: "days"; before?: string; limit?: number }
  /** `week`: the Monday of the week to read; without it, the report written last. */
  | { view: "week"; week?: string };

/** One organize run at a time across app instances: a short lease next to the log. */
export interface FocusClaim {
  owner: string;
  ttlMs: number;
}

export type FocusLogCall =
  | { type: "read"; query: FocusViewQuery }
  | { type: "plan"; now: number; claim?: FocusClaim }
  | { type: "release"; owner: string }
  | { type: "edit"; edit: FocusEditInput }
  | { type: "run"; run: FocusRunBody }
  | { type: "week"; week: FocusWeekBody };

export interface FocusItemSummary extends FocusItem {
  /** Latest record time, or the item's own update time when it has no record. */
  lastAt: number;
  sessions: number;
  last?: { text: string; source: FocusSource; day: string };
}

export interface FocusOverview {
  /** Open items by latest activity, then closed ones. */
  items: FocusItemSummary[];
  /** Records attached to no Focus. */
  other: { lastAt: number; sessions: number };
  ignored: string[];
  status: {
    lastRunAt?: number;
    trigger?: FocusTrigger;
    by?: FocusChannel;
    left: number;
    /** Lines this version could not read; they are kept in the file. */
    skipped: number;
    bytes: number;
    /** Past the size at which scheduled runs stop. */
    full: boolean;
  };
}

/** A record as a view hands it out: a copy. `gone`: a CodeShell session whose folder is no longer there. */
export type FocusRecordView = FocusRecord & { gone?: true };

export interface FocusItemView {
  item: FocusItem | null;
  days: Array<{ day: string; records: FocusRecordView[] }>;
  more: boolean;
}

/** Only days that still have a record. */
export interface FocusDaysView {
  days: Array<{ day: string; text?: string; records: FocusRecordView[] }>;
  more: boolean;
}

/** What one organize run needs to know before it reads any session. */
export interface FocusPlan {
  /** Another app instance holds the lease; nothing was claimed. */
  busy?: true;
  /**
   * Nothing older than this is read: 7 days before the first run, and never
   * more than 14 days back. Later runs do not reach further into the past
   * than the first one did.
   */
  since: number;
  full: boolean;
  /** Open items, most recently active first. */
  items: Array<{ id: string; title: string; note: string; recent: string[] }>;
  pins: Record<string, string>;
  nots: Record<string, string[]>;
  ignored: string[];
  /** Only marks inside the lookback window. */
  seen: Record<string, number>;
  /** Existing record text by `focusRecordKey`, inside the lookback window. */
  records: Record<string, string>;
  days: Record<string, string>;
}

/**
 * Why a change was not made. `full`: as many Focuses are open as allowed;
 * `ignored-full`: no more sessions can be kept out; `closed`: the target Focus
 * has ended; `unavailable`: a Focus is gone; `record-unavailable`: the record is gone.
 */
export type FocusEditRefusal =
  | "full"
  | "ignored-full"
  | "closed"
  | "unavailable"
  | "record-unavailable";
export type FocusEditReply =
  | { status: "saved"; item?: FocusItem }
  | { status: "stale"; item: FocusItem }
  | { status: "refused"; reason: FocusEditRefusal };
export interface FocusRunReply {
  status: "saved";
  records: number;
  newItems: number;
  /** The Focuses this batch's records went to, each once. */
  items: string[];
}

export type FocusLogResult<C extends FocusLogCall> = C extends { type: "plan" }
  ? FocusPlan
  : C extends { type: "release" }
    ? { status: "released" }
    : C extends { type: "edit" }
      ? FocusEditReply
      : C extends { type: "run" }
        ? FocusRunReply
        : C extends { type: "week" }
          ? FocusWeekReply
          : C extends { type: "read"; query: { view: "overview" } }
            ? FocusOverview
            : C extends { type: "read"; query: { view: "item" } }
              ? FocusItemView
              : C extends { type: "read"; query: { view: "days" } }
                ? FocusDaysView
                : C extends { type: "read"; query: { view: "week" } }
                  ? FocusWeekView
                  : C extends { type: "read" }
                    ? FocusOverview | FocusItemView | FocusDaysView | FocusWeekView
                    : never;
export interface FocusWeekReply {
  status: "saved";
  report: FocusWeekReport;
}
export type FocusLogReply =
  | FocusPlan
  | { status: "released" }
  | FocusEditReply
  | FocusRunReply
  | FocusWeekReply
  | FocusOverview
  | FocusItemView
  | FocusDaysView
  | FocusWeekView;

/** One session's new activity on one local day, cut by code for the model. */
export interface FocusSegment {
  session: string;
  source: FocusSource;
  day: string;
  title: string;
  project?: string;
  /** A Claude Code or Codex session's folder: it goes into the record, never into a question. */
  cwd?: string;
  /** The owner's own words, oldest first. */
  prompts: string[];
  /** The last assistant reply of that day. */
  reply?: string;
  state: FocusSegmentState;
  /** The read did not reach the start of the new activity. */
  partial: boolean;
  from: number;
  to: number;
}

export interface FocusDigestRequest {
  now: number;
  /** Nothing older than this is read. */
  since: number;
  seen: Record<string, number>;
  ignored: string[];
  /**
   * CodeShell sessions the owner pinned to an open Focus. The Host lists them
   * whatever started them; it otherwise lists only those started in the desktop
   * app, so a pinned automation run would never be read. Only when there are any.
   */
  pinned?: string[];
  limit: number;
}

export type FocusOrganizeFailure =
  /** Another app instance is organizing. */
  | "busy"
  /** The log is past the size at which scheduled runs stop. */
  | "full"
  /** Mimi uses an API model and none is configured. */
  | "no-model"
  | "settings-unreadable"
  /** The model chosen for Focus no longer resolves; no other model was asked instead. */
  | "model-unavailable"
  /** The sessions could not be read; `detail` is what the reader reported. */
  | "read"
  /** No model gave an answer in the required shape. */
  | "invalid-answer"
  /** No model answered in time. */
  | "timeout"
  /** The model or external runtime failed; `detail` is what it reported. */
  | "provider"
  | "storage";

/**
 * Why an external model's question got no answer, when CodeShell knows it.
 * `reported`: the runtime ended the turn and said why; its own words are `detail`.
 */
export type FocusExternalFailure =
  | "invalid-model"
  | "not-ready"
  | "changed"
  | "cancelled"
  | "no-answer"
  | "reported";

/** Segments the log could not store (a Host-side bug), left out so the rest moves on. Only when some were. */
type FocusDropped = { dropped?: number };

/**
 * What this run did not read, so the owner knows; the next run reads it
 * again. `failed`: a source could not be read at all; `truncated`: more
 * sessions changed than one read takes and the oldest wait. Only when any.
 */
export interface FocusUnread {
  failed?: Array<"claude" | "codex">;
  truncated?: FocusSource[];
}
type FocusRunNotes = FocusDropped & { unread?: FocusUnread };

export type FocusOrganizeResult =
  | ({
      status: "done";
      at: number;
      trigger: FocusTrigger;
      sessions: number;
      records: number;
      newItems: number;
      /** Focuses this run's records went to. */
      items: number;
      left: number;
    } & FocusRunNotes)
  | ({ status: "empty"; at: number; trigger: FocusTrigger } & FocusRunNotes)
  | ({
      status: "failed";
      at: number;
      trigger: FocusTrigger;
      code: FocusOrganizeFailure;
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
      /** Records stored by batches that finished before the failure. */
      records: number;
      left: number;
    } & FocusRunNotes);

export type FocusOrganizeStatus =
  | { state: "idle"; last?: FocusOrganizeResult }
  | {
      state: "running";
      trigger: FocusTrigger;
      startedAt: number;
      batch: number;
      batches: number;
      last?: FocusOrganizeResult;
    };

/** A window's Focus request on `taskInbox:intent`; it works with the task inbox off. */
export interface FocusTaskInboxRequest {
  type: "focus";
  operation: "read" | "edit" | "organize" | "week";
  input?: unknown;
}

export interface FocusDigests {
  /** Oldest first, at most `limit`. */
  segments: FocusSegment[];
  left: number;
  /** `truncated`: more sessions changed than one read takes; the oldest were left for a later run. */
  sources: Record<"claude" | "codex", { enabled: boolean; error?: string; truncated?: true }>;
  /** The Host's listing stopped at its page bound, so older CodeShell sessions were not listed. */
  native?: { truncated: true };
}

export function focusRecordKey(session: string, day: string): string {
  return `${session}|${day}`;
}

/** The owner's local calendar day of a moment. */
export function focusDay(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * The calendar day `days` after (or before) `day`. Counted on the calendar,
 * not in hours, so a daylight-saving change in between moves nothing.
 */
export function focusShiftDay(day: string, days: number): string {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

/** 0 for Sunday to 6 for Saturday: a calendar day's own weekday, wherever the clock is. */
export function focusWeekday(day: string): number {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay();
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]+/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]+/gu;

/** Lone surrogates cannot be written as UTF-8; they become U+FFFD. */
function wellFormed(value: string): string {
  return value.replace(/\p{Cs}/gu, "\uFFFD");
}

function squash(value: string): string {
  return wellFormed(value).replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
}

/** One line of at most `max` characters; never splits a surrogate pair. */
export function focusLine(value: unknown, max: number): string {
  if (typeof value !== "string" || max < 1) return "";
  const text = squash(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return (/[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut) + "…";
}

type Fields = Record<string, unknown>;

function fields(value: unknown, name: string, keys: readonly string[]): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`Invalid ${name}`);
  const record = value as Fields;
  if (Object.keys(record).some((key) => !keys.includes(key))) throw Error(`Invalid ${name}`);
  return record;
}

function itemId(value: unknown, name = "Focus"): string {
  if (typeof value !== "string" || !FOCUS_ID.test(value)) throw Error(`Invalid ${name}`);
  return value;
}

function sessionRef(value: unknown): string {
  if (typeof value !== "string" || !FOCUS_SESSION.test(value)) throw Error("Invalid Focus session");
  return value;
}

function day(value: unknown): string {
  if (typeof value !== "string" || !FOCUS_DAY.test(value)) throw Error("Invalid Focus day");
  // A real calendar day: 2026-02-31 does not come back as itself.
  const [year, month, date] = value.split("-").map(Number) as [number, number, number];
  if (new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10) !== value)
    throw Error("Invalid Focus day");
  return value;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH = /[\u0000-\u001f\u007f\u2028\u2029]|\p{Cs}/u;
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/** A Claude Code or Codex session's folder: one line, absolute, bounded; otherwise undefined. */
export function focusCwd(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > FOCUS_LIMITS.cwd) return undefined;
  if (UNSAFE_PATH.test(value)) return undefined;
  return ABSOLUTE_PATH.test(value) ? value : undefined;
}

function time(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw Error(`Invalid ${name}`);
  return value as number;
}

function title(value: unknown): string {
  if (typeof value !== "string") throw Error("Invalid Focus title");
  const text = squash(value);
  if (!text || text.length > FOCUS_LIMITS.title) throw Error("Invalid Focus title");
  return text;
}

/** Text that keeps its line breaks: one kind of break, no other control characters. */
function lines(value: unknown, max: number, name: string): string {
  if (typeof value !== "string") throw Error(`Invalid ${name}`);
  const text = wellFormed(value)
    .replace(/\r\n?/gu, "\n")
    .replace(CONTROL_EXCEPT_NEWLINE, " ")
    .trim();
  if (text.length > max) throw Error(`Invalid ${name}`);
  return text;
}

function note(value: unknown): string {
  return lines(value, FOCUS_LIMITS.note, "Focus note");
}

function revision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw Error("Invalid Focus revision");
  return value as number;
}

function list<T>(value: unknown, name: string, max: number, each: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) throw Error(`Invalid ${name}`);
  return Array.from(value, (entry) => each(entry));
}

export function focusEditInput(input: unknown): FocusEditInput {
  const op = (input as Fields | undefined)?.op;
  if (op === "create") {
    const value = fields(input, "Focus edit", ["op", "title"]);
    return { op, title: title(value.title) };
  }
  if (op === "rename") {
    const value = fields(input, "Focus edit", ["op", "item", "expectedRevision", "title"]);
    return {
      op,
      item: itemId(value.item),
      expectedRevision: revision(value.expectedRevision),
      title: title(value.title),
    };
  }
  if (op === "note") {
    const value = fields(input, "Focus edit", ["op", "item", "expectedRevision", "note"]);
    return {
      op,
      item: itemId(value.item),
      expectedRevision: revision(value.expectedRevision),
      note: note(value.note),
    };
  }
  if (op === "close" || op === "reopen" || op === "delete") {
    const value = fields(input, "Focus edit", ["op", "item", "expectedRevision"]);
    return { op, item: itemId(value.item), expectedRevision: revision(value.expectedRevision) };
  }
  if (op === "merge") {
    const value = fields(input, "Focus edit", ["op", "item", "expectedRevision", "into"]);
    const from = itemId(value.item);
    const into = itemId(value.into);
    if (from === into) throw Error("Invalid Focus edit");
    return { op, item: from, expectedRevision: revision(value.expectedRevision), into };
  }
  if (op === "move") {
    const value = fields(input, "Focus edit", ["op", "session", "item"]);
    return {
      op,
      session: sessionRef(value.session),
      item: value.item === null ? null : itemId(value.item),
    };
  }
  if (op === "ignore" || op === "unignore") {
    const value = fields(input, "Focus edit", ["op", "session"]);
    return { op, session: sessionRef(value.session) };
  }
  if (op === "drop") {
    const value = fields(input, "Focus edit", ["op", "session", "day"]);
    return { op, session: sessionRef(value.session), day: day(value.day) };
  }
  throw Error("Invalid Focus edit");
}

function source(value: unknown): FocusSource {
  if (value !== "codeshell" && value !== "claude" && value !== "codex")
    throw Error("Invalid Focus source");
  return value;
}

function record(input: unknown): FocusRecord {
  const value = fields(input, "Focus record", [
    "session",
    "day",
    "item",
    "text",
    "title",
    "project",
    "cwd",
    "source",
    "at",
  ]);
  const session = sessionRef(value.session);
  const from = source(value.source);
  if (!session.startsWith(`${from}:`)) throw Error("Invalid Focus record");
  const text = focusLine(value.text, FOCUS_LIMITS.record);
  if (!text) throw Error("Invalid Focus record");
  const project = focusLine(value.project, FOCUS_LIMITS.project);
  // A CodeShell session opens by its id; only a CLI session needs its folder.
  let cwd: string | undefined;
  if (value.cwd !== undefined) {
    cwd = focusCwd(value.cwd);
    if (!cwd || from === "codeshell") throw Error("Invalid Focus record");
  }
  return {
    session,
    day: day(value.day),
    item: value.item === null ? null : itemId(value.item),
    text,
    title: focusLine(value.title, FOCUS_LIMITS.sessionTitle) || session,
    ...(project ? { project } : {}),
    ...(cwd ? { cwd } : {}),
    source: from,
    at: time(value.at, "Focus record"),
  };
}

export function focusRunBody(input: unknown): FocusRunBody {
  const value = fields(input, "Focus run", [
    "trigger",
    "by",
    "newItems",
    "records",
    "days",
    "seen",
    "left",
  ]);
  if (value.trigger !== "manual" && value.trigger !== "schedule") throw Error("Invalid Focus run");
  if (value.by !== "external" && value.by !== "api") throw Error("Invalid Focus run");
  const max = FOCUS_LIMITS.recordsPerRun;
  const run: FocusRunBody = {
    trigger: value.trigger,
    by: value.by,
    newItems: list(value.newItems, "Focus run", FOCUS_LIMITS.newItemsPerRun, (entry) => {
      const item = fields(entry, "Focus run", ["id", "title"]);
      return { id: itemId(item.id), title: title(item.title) };
    }),
    records: list(value.records, "Focus run", max, record),
    days: list(value.days, "Focus run", FOCUS_LIMITS.daysPerRun, (entry) => {
      const row = fields(entry, "Focus run", ["day", "text"]);
      const text = focusLine(row.text, FOCUS_LIMITS.day);
      if (!text) throw Error("Invalid Focus run");
      return { day: day(row.day), text };
    }),
    seen: list(value.seen, "Focus run", max, (entry) => {
      const row = fields(entry, "Focus run", ["session", "at"]);
      return { session: sessionRef(row.session), at: time(row.at, "Focus run") };
    }),
    left: time(value.left, "Focus run"),
  };
  const keys = run.records.map((row) => focusRecordKey(row.session, row.day));
  if (new Set(keys).size !== keys.length) throw Error("Invalid Focus run");
  if (new Set(run.newItems.map((item) => item.id)).size !== run.newItems.length)
    throw Error("Invalid Focus run");
  return run;
}

/** A week report to store: it starts on a Monday and says something. */
export function focusWeekBody(input: unknown): FocusWeekBody {
  const value = fields(input, "Focus week", ["week", "text", "by"]);
  const week = day(value.week);
  if (focusWeekday(week) !== 1) throw Error("Invalid Focus week");
  const text = lines(value.text, FOCUS_LIMITS.week, "Focus week");
  if (!text) throw Error("Invalid Focus week");
  if (value.by !== "external" && value.by !== "api") throw Error("Invalid Focus week");
  return { week, text, by: value.by };
}

function pageLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 90)
    throw Error("Invalid Focus view");
  return value as number;
}

export function focusViewQuery(input: unknown): FocusViewQuery {
  const view = (input as Fields | undefined)?.view;
  if (view === "overview") {
    fields(input, "Focus view", ["view"]);
    return { view };
  }
  if (view === "item") {
    const value = fields(input, "Focus view", ["view", "item", "before", "limit"]);
    const limit = pageLimit(value.limit);
    return {
      view,
      item: value.item === null ? null : itemId(value.item, "Focus view"),
      ...(value.before !== undefined ? { before: day(value.before) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  if (view === "days") {
    const value = fields(input, "Focus view", ["view", "before", "limit"]);
    const limit = pageLimit(value.limit);
    return {
      view,
      ...(value.before !== undefined ? { before: day(value.before) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  if (view === "week") {
    const value = fields(input, "Focus view", ["view", "week"]);
    if (value.week === undefined) return { view };
    const week = day(value.week);
    if (focusWeekday(week) !== 1) throw Error("Invalid Focus view");
    return { view, week };
  }
  throw Error("Invalid Focus view");
}

export function focusLogCall(input: unknown): FocusLogCall {
  const type = (input as Fields | undefined)?.type;
  if (type === "read") {
    const value = fields(input, "Focus call", ["type", "query"]);
    return { type, query: focusViewQuery(value.query) };
  }
  if (type === "plan") {
    const value = fields(input, "Focus call", ["type", "now", "claim"]);
    const now = time(value.now, "Focus call");
    if (value.claim === undefined) return { type, now };
    const claim = fields(value.claim, "Focus call", ["owner", "ttlMs"]);
    const ttlMs = time(claim.ttlMs, "Focus call");
    if (ttlMs < 1_000 || ttlMs > 60 * 60_000) throw Error("Invalid Focus call");
    return { type, now, claim: { owner: itemId(claim.owner, "Focus call"), ttlMs } };
  }
  if (type === "release") {
    const value = fields(input, "Focus call", ["type", "owner"]);
    return { type, owner: itemId(value.owner, "Focus call") };
  }
  if (type === "edit") {
    const value = fields(input, "Focus call", ["type", "edit"]);
    return { type, edit: focusEditInput(value.edit) };
  }
  if (type === "run") {
    const value = fields(input, "Focus call", ["type", "run"]);
    return { type, run: focusRunBody(value.run) };
  }
  if (type === "week") {
    const value = fields(input, "Focus call", ["type", "week"]);
    return { type, week: focusWeekBody(value.week) };
  }
  throw Error("Invalid Focus call");
}

/** The plan and the read it starts are a moment apart. */
const DIGEST_SINCE_SLACK_MS = 60_000;

function nativeSessionRef(value: unknown): string {
  const session = sessionRef(value);
  if (!session.startsWith("codeshell:")) throw Error("Invalid Focus digest request");
  return session;
}

export function focusDigestRequest(input: unknown): FocusDigestRequest {
  const value = fields(input, "Focus digest request", [
    "now",
    "since",
    "seen",
    "ignored",
    "pinned",
    "limit",
  ]);
  const seenInput = value.seen;
  if (!seenInput || typeof seenInput !== "object" || Array.isArray(seenInput))
    throw Error("Invalid Focus digest request");
  // Counted before any key is checked, then one pass.
  const entries = Object.entries(seenInput);
  if (entries.length > FOCUS_LIMITS.planSessions) throw Error("Invalid Focus digest request");
  const seen: Record<string, number> = {};
  for (const [session, at] of entries) seen[sessionRef(session)] = time(at, "Focus digest request");
  const limit = value.limit;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 200)
    throw Error("Invalid Focus digest request");
  const now = time(value.now, "Focus digest request");
  return {
    now,
    // Whatever the caller sent, the read never reaches further back than a run ever looks.
    since: Math.max(
      time(value.since, "Focus digest request"),
      now - FOCUS_LIMITS.lookbackMs - DIGEST_SINCE_SLACK_MS,
    ),
    seen,
    ignored: list(value.ignored, "Focus digest request", FOCUS_LIMITS.planSessions, sessionRef),
    ...(value.pinned === undefined
      ? {}
      : {
          pinned: list(
            value.pinned,
            "Focus digest request",
            FOCUS_LIMITS.planSessions,
            nativeSessionRef,
          ),
        }),
    limit: limit as number,
  };
}
