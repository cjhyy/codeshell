import {
  FOCUS_DAY,
  FOCUS_ID,
  FOCUS_LIMITS,
  FOCUS_SESSION,
  focusCwd,
  focusDay,
  focusRecordKey,
  type FocusDaysView,
  type FocusEdit,
  type FocusEditInput,
  type FocusEditRefusal,
  type FocusEvent,
  type FocusItem,
  type FocusItemSummary,
  type FocusItemView,
  type FocusOverview,
  type FocusPlan,
  type FocusRecord,
  type FocusRecordView,
  type FocusRunBody,
  type FocusWeekView,
} from "@cjhyy/code-shell-pet/browser";

/** Everything the log says, replayed in order. Only the storage thread holds one. */
export interface FocusState {
  items: Map<string, FocusItem>;
  records: Map<string, FocusRecord>;
  days: Map<string, { text: string; at: number }>;
  weeks: Map<string, { text: string; at: number; by: "external" | "api" }>;
  /** The owner fixed this session to one Focus. */
  pins: Map<string, string>;
  /** Focuses the owner moved this session out of. */
  nots: Map<string, Set<string>>;
  ignored: Set<string>;
  seen: Map<string, number>;
  /** Focuses merged away, and where they went. */
  merged: Map<string, string>;
  /**
   * When the owner last dropped each `(session, day)` record. A record that
   * covers nothing later never comes back, whoever stored it.
   */
  drops: Map<string, number>;
  /** When the first run was stored; the lookback never reaches further back than it did. */
  firstRunAt?: number;
  lastRun?: { at: number; trigger: "manual" | "schedule"; by: "external" | "api"; left: number };
  /** Lines this version could not read. */
  skipped: number;
}

export function emptyFocusState(): FocusState {
  return {
    items: new Map(),
    records: new Map(),
    days: new Map(),
    weeks: new Map(),
    pins: new Map(),
    nots: new Map(),
    ignored: new Set(),
    seen: new Map(),
    merged: new Map(),
    drops: new Map(),
    skipped: 0,
  };
}

const KINDS = new Set(["import", "run", "edit", "week"]);

const isId = (value: unknown) => typeof value === "string" && FOCUS_ID.test(value);
const isSession = (value: unknown) => typeof value === "string" && FOCUS_SESSION.test(value);
const isDay = (value: unknown) => typeof value === "string" && FOCUS_DAY.test(value);
const isChannel = (value: unknown) => value === "external" || value === "api";

/** An edit this version can apply: a known op whose required fields have the right type. */
function editShape(edit: Record<string, unknown>): boolean {
  switch (edit.op) {
    case "create":
    case "rename":
      return isId(edit.item) && typeof edit.title === "string" && edit.title !== "";
    case "note":
      return isId(edit.item) && typeof edit.note === "string";
    case "close":
    case "reopen":
    case "delete":
      return isId(edit.item);
    case "merge":
      return isId(edit.item) && isId(edit.into) && edit.item !== edit.into;
    case "move":
      return isSession(edit.session) && (edit.item === null || isId(edit.item));
    case "ignore":
    case "unignore":
      return isSession(edit.session);
    case "drop":
      return isSession(edit.session) && isDay(edit.day);
    default:
      return false;
  }
}

/** One log line as an event, or undefined when this version cannot read it. */
export function parseFocusEvent(line: string): FocusEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const event = value as Record<string, unknown>;
  if (
    event.v !== 1 ||
    typeof event.id !== "string" ||
    !Number.isSafeInteger(event.at) ||
    typeof event.kind !== "string" ||
    !KINDS.has(event.kind)
  )
    return undefined;
  if (event.kind === "import" && !Array.isArray(event.items)) return undefined;
  if (
    event.kind === "run" &&
    !(
      Array.isArray(event.newItems) &&
      Array.isArray(event.records) &&
      Array.isArray(event.days) &&
      Array.isArray(event.seen)
    )
  )
    return undefined;
  if (
    event.kind === "run" &&
    !(
      (event.trigger === "manual" || event.trigger === "schedule") &&
      isChannel(event.by) &&
      Number.isSafeInteger(event.left) &&
      (event.left as number) >= 0
    )
  )
    return undefined;
  if (
    event.kind === "edit" &&
    (!event.edit ||
      typeof event.edit !== "object" ||
      !editShape(event.edit as Record<string, unknown>))
  )
    return undefined;
  if (
    event.kind === "week" &&
    (typeof event.week !== "string" || typeof event.text !== "string" || !isChannel(event.by))
  )
    return undefined;
  return value as FocusEvent;
}

function addItem(state: FocusState, id: unknown, title: unknown, closed: boolean, at: number) {
  if (typeof id !== "string" || !FOCUS_ID.test(id) || typeof title !== "string" || !title) return;
  if (state.items.has(id)) return;
  state.items.set(id, { id, title, note: "", closed, revision: 1, createdAt: at, updatedAt: at });
}

function touch(state: FocusState, id: string, at: number, change: (item: FocusItem) => void) {
  const item = state.items.get(id);
  if (!item) return;
  change(item);
  item.revision += 1;
  item.updatedAt = at;
}

function applyEdit(state: FocusState, edit: FocusEdit, at: number): void {
  if (edit.op === "create") addItem(state, edit.item, edit.title, false, at);
  else if (edit.op === "rename") touch(state, edit.item, at, (item) => (item.title = edit.title));
  else if (edit.op === "note") touch(state, edit.item, at, (item) => (item.note = edit.note));
  else if (edit.op === "close") touch(state, edit.item, at, (item) => (item.closed = true));
  else if (edit.op === "reopen") touch(state, edit.item, at, (item) => (item.closed = false));
  else if (edit.op === "delete" || edit.op === "merge") {
    const into = edit.op === "merge" && state.items.has(edit.into) ? edit.into : null;
    if (!state.items.delete(edit.item)) return;
    for (const record of state.records.values()) if (record.item === edit.item) record.item = into;
    for (const [session, pin] of state.pins)
      if (pin === edit.item) {
        if (into) state.pins.set(session, into);
        else state.pins.delete(session);
      }
    for (const excluded of state.nots.values())
      if (excluded.delete(edit.item) && into) excluded.add(into);
    if (into) {
      state.merged.set(edit.item, into);
      // A session fixed to the target is never also kept out of it.
      for (const [session, pin] of state.pins)
        if (pin === into) state.nots.get(session)?.delete(into);
      touch(state, into, at, () => undefined);
    }
    for (const [session, excluded] of state.nots) if (!excluded.size) state.nots.delete(session);
  } else if (edit.op === "move") {
    const target = edit.item !== null && state.items.has(edit.item) ? edit.item : null;
    const excluded = state.nots.get(edit.session) ?? new Set<string>();
    const pinned = state.pins.get(edit.session);
    if (pinned) excluded.add(pinned);
    for (const record of state.records.values())
      if (record.session === edit.session) {
        if (record.item) excluded.add(record.item);
        record.item = target;
      }
    if (target) {
      excluded.delete(target);
      state.pins.set(edit.session, target);
    } else state.pins.delete(edit.session);
    if (excluded.size) state.nots.set(edit.session, excluded);
    else state.nots.delete(edit.session);
  } else if (edit.op === "ignore") state.ignored.add(edit.session);
  else if (edit.op === "unignore") state.ignored.delete(edit.session);
  else if (edit.op === "drop") {
    const key = focusRecordKey(edit.session, edit.day);
    state.records.delete(key);
    state.drops.set(key, Math.max(state.drops.get(key) ?? 0, at));
  }
}

/** Apply one event. Rows that do not fit are skipped; an event never throws. */
export function applyFocusEvent(state: FocusState, event: FocusEvent): void {
  if (event.kind === "import") {
    for (const item of event.items)
      addItem(state, item?.id, item?.title, item?.closed === true, event.at);
    return;
  }
  if (event.kind === "edit") {
    applyEdit(state, event.edit, event.at);
    return;
  }
  if (event.kind === "week") {
    if (FOCUS_DAY.test(event.week))
      state.weeks.set(event.week, { text: event.text, at: event.at, by: event.by });
    return;
  }
  for (const item of event.newItems) addItem(state, item?.id, item?.title, false, event.at);
  for (const record of event.records) {
    if (
      !record ||
      typeof record.session !== "string" ||
      !FOCUS_SESSION.test(record.session) ||
      typeof record.day !== "string" ||
      !FOCUS_DAY.test(record.day) ||
      typeof record.text !== "string" ||
      typeof record.title !== "string" ||
      !Number.isSafeInteger(record.at) ||
      (record.source !== "codeshell" && record.source !== "claude" && record.source !== "codex") ||
      (record.project !== undefined && typeof record.project !== "string") ||
      (record.cwd !== undefined && typeof record.cwd !== "string")
    )
      continue;
    const key = focusRecordKey(record.session, record.day);
    // Dropped by the owner and covering nothing since: it stays dropped.
    if (record.at <= (state.drops.get(key) ?? -1)) continue;
    // The window reopens a CLI session in this folder, so it keeps only one the writer
    // would accept; a CodeShell session opens by its id and keeps none.
    const { cwd, ...rest } = record;
    const folder = record.source === "codeshell" ? undefined : focusCwd(cwd);
    state.records.set(key, {
      ...rest,
      ...(folder ? { cwd: folder } : {}),
      item: record.item !== null && state.items.has(record.item) ? record.item : null,
    });
  }
  for (const day of event.days)
    if (
      day &&
      typeof day.day === "string" &&
      FOCUS_DAY.test(day.day) &&
      typeof day.text === "string"
    )
      state.days.set(day.day, { text: day.text, at: event.at });
  for (const mark of event.seen)
    if (mark && isSession(mark.session) && Number.isSafeInteger(mark.at))
      state.seen.set(mark.session, Math.max(state.seen.get(mark.session) ?? 0, mark.at));
  state.firstRunAt ??= event.at;
  state.lastRun = { at: event.at, trigger: event.trigger, by: event.by, left: event.left };
}

interface Activity {
  lastAt: number;
  sessions: Set<string>;
  last?: FocusRecord;
}

function activityByItem(state: FocusState): Map<string | null, Activity> {
  const result = new Map<string | null, Activity>();
  for (const record of state.records.values()) {
    const entry = result.get(record.item) ?? { lastAt: 0, sessions: new Set<string>() };
    entry.sessions.add(record.session);
    if (!entry.last || record.at > entry.last.at) entry.last = record;
    entry.lastAt = Math.max(entry.lastAt, record.at);
    result.set(record.item, entry);
  }
  return result;
}

function summaries(state: FocusState): FocusItemSummary[] {
  const activity = activityByItem(state);
  return [...state.items.values()]
    .map((item) => {
      const entry = activity.get(item.id);
      return {
        ...item,
        lastAt: entry?.lastAt || item.updatedAt,
        sessions: entry?.sessions.size ?? 0,
        ...(entry?.last
          ? { last: { text: entry.last.text, source: entry.last.source, day: entry.last.day } }
          : {}),
      };
    })
    .sort(
      (a, b) =>
        Number(a.closed) - Number(b.closed) || b.lastAt - a.lastAt || (a.id < b.id ? -1 : 1),
    );
}

export function focusOverview(state: FocusState, bytes: number): FocusOverview {
  const other = activityByItem(state).get(null);
  return {
    items: summaries(state),
    other: { lastAt: other?.lastAt ?? 0, sessions: other?.sessions.size ?? 0 },
    ignored: [...state.ignored].sort(),
    status: {
      ...(state.lastRun
        ? { lastRunAt: state.lastRun.at, trigger: state.lastRun.trigger, by: state.lastRun.by }
        : {}),
      left: state.lastRun?.left ?? 0,
      skipped: state.skipped,
      bytes,
      full: bytes > FOCUS_LIMITS.warnBytes,
    },
  };
}

function byDay(records: FocusRecord[]): Map<string, FocusRecord[]> {
  const days = new Map<string, FocusRecord[]>();
  for (const record of records) {
    const rows = days.get(record.day);
    // Push in place: copying the array per record is quadratic and runs on the storage thread.
    if (rows) rows.push(record);
    else days.set(record.day, [record]);
  }
  for (const rows of days.values())
    rows.sort((a, b) => b.at - a.at || (a.session < b.session ? -1 : 1));
  return days;
}

function page(days: string[], before: string | undefined, limit: number | undefined) {
  const size = limit ?? 30;
  const ordered = days
    .filter((day) => before === undefined || day < before)
    .sort()
    .reverse();
  return { days: ordered.slice(0, size), more: ordered.length > size };
}

/** Tells whether a session is gone. Only the storage thread asks the disk. */
export type FocusGone = (session: string) => boolean;

/** A copy, so no caller ever holds the state's own record. */
function viewOf(record: FocusRecord, gone?: FocusGone): FocusRecordView {
  return gone?.(record.session) ? { ...record, gone: true } : { ...record };
}

export function focusItemView(
  state: FocusState,
  item: string | null,
  before?: string,
  limit?: number,
  gone?: FocusGone,
): FocusItemView {
  if (item !== null && !state.items.has(item)) throw Error("Focus is unavailable");
  const days = byDay([...state.records.values()].filter((record) => record.item === item));
  const shown = page([...days.keys()], before, limit);
  return {
    item: item === null ? null : { ...state.items.get(item)! },
    days: shown.days.map((day) => ({
      day,
      records: days.get(day)!.map((record) => viewOf(record, gone)),
    })),
    more: shown.more,
  };
}

/** Only days that still have a record; a day's text stays in the log either way. */
export function focusDaysView(
  state: FocusState,
  before?: string,
  limit?: number,
  gone?: FocusGone,
): FocusDaysView {
  const days = byDay([...state.records.values()]);
  const shown = page([...days.keys()], before, limit);
  return {
    days: shown.days.map((day) => {
      const text = state.days.get(day)?.text;
      return {
        day,
        ...(text ? { text } : {}),
        records: days.get(day)!.map((record) => viewOf(record, gone)),
      };
    }),
    more: shown.more,
  };
}

/** The week report generated last, whichever week it covers, or the newest of `week`; a copy. */
export function focusWeekView(state: FocusState, week?: string): FocusWeekView {
  if (week !== undefined) {
    const report = state.weeks.get(week);
    return report ? { report: { week, ...report } } : {};
  }
  let newest: [string, { text: string; at: number; by: "external" | "api" }] | undefined;
  for (const entry of state.weeks)
    if (
      !newest ||
      entry[1].at > newest[1].at ||
      (entry[1].at === newest[1].at && entry[0] > newest[0])
    )
      newest = entry;
  return newest ? { report: { week: newest[0], ...newest[1] } } : {};
}

/** Cut to at most `max` UTF-16 units without leaving half a character; line breaks stay. */
function cutNote(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function focusPlan(state: FocusState, now: number, bytes: number): FocusPlan {
  const horizon = now - FOCUS_LIMITS.lookbackMs;
  const firstDay = focusDay(horizon);
  const recent = new Map<string, FocusRecord[]>();
  const records: Record<string, string> = {};
  for (const record of state.records.values()) {
    if (record.item) {
      const rows = recent.get(record.item);
      // Push in place: copying the array per record is quadratic and runs on the storage thread.
      if (rows) rows.push(record);
      else recent.set(record.item, [record]);
    }
    if (record.at >= horizon) records[focusRecordKey(record.session, record.day)] = record.text;
  }
  const marks = [...state.seen].filter(([, at]) => at >= horizon).sort((a, b) => b[1] - a[1]);
  const kept = marks.slice(0, FOCUS_LIMITS.planSessions);
  // Past the bound the read starts at the oldest mark kept: a session left out
  // would otherwise be read and organized again on every run, oldest first.
  const floor = marks.length > kept.length ? kept.at(-1)![1] : 0;
  return {
    since: Math.max(
      floor,
      state.firstRunAt === undefined
        ? now - FOCUS_LIMITS.firstLookbackMs
        : Math.max(horizon, state.firstRunAt - FOCUS_LIMITS.firstLookbackMs),
    ),
    full: bytes > FOCUS_LIMITS.warnBytes,
    items: summaries(state)
      .filter((item) => !item.closed)
      .map((item) => ({
        id: item.id,
        title: item.title,
        note: cutNote(item.note, 200),
        recent: (recent.get(item.id) ?? [])
          .sort((a, b) => b.at - a.at)
          .slice(0, 3)
          .map((record) => record.text),
      })),
    pins: Object.fromEntries(state.pins),
    nots: Object.fromEntries([...state.nots].map(([session, items]) => [session, [...items]])),
    ignored: [...state.ignored].sort(),
    seen: Object.fromEntries(kept),
    records,
    days: Object.fromEntries(
      [...state.days].filter(([day]) => day >= firstDay).map(([day, row]) => [day, row.text]),
    ),
  };
}

/** A change the newest state does not allow. The message is for logs; the reason is for people. */
export class FocusEditRefused extends Error {
  readonly reason: FocusEditRefusal;
  constructor(reason: FocusEditRefusal, message: string) {
    super(message);
    this.name = "FocusEditRefused";
    this.reason = reason;
  }
}

function openCount(state: FocusState): number {
  let open = 0;
  for (const item of state.items.values()) if (!item.closed) open += 1;
  return open;
}

/** A user change checked against the newest state: what to store, or the item that moved on. */
export function checkFocusEdit(
  state: FocusState,
  edit: FocusEditInput,
  newId: () => string,
): { stale: FocusItem } | { edit: FocusEdit; item?: string } {
  if (edit.op === "create") {
    if (openCount(state) >= FOCUS_LIMITS.openItems)
      throw new FocusEditRefused("full", "Focus is full");
    const item = newId();
    return { edit: { op: "create", item, title: edit.title }, item };
  }
  // Changes to a session carry no revision: the latest one simply wins.
  if (!("expectedRevision" in edit)) {
    // Every ignored session goes into each organize read; see FOCUS_LIMITS.planSessions.
    if (
      edit.op === "ignore" &&
      !state.ignored.has(edit.session) &&
      state.ignored.size >= FOCUS_LIMITS.planSessions
    )
      throw new FocusEditRefused("ignored-full", "Focus cannot ignore more sessions");
    if (edit.op === "drop") {
      if (!state.records.has(focusRecordKey(edit.session, edit.day)))
        throw new FocusEditRefused("record-unavailable", "Focus record is unavailable");
      return { edit };
    }
    if (edit.op === "move") {
      if (edit.item !== null) {
        const target = state.items.get(edit.item);
        if (!target) throw new FocusEditRefused("unavailable", "Focus is unavailable");
        if (target.closed) throw new FocusEditRefused("closed", "Focus is closed");
      }
      return { edit, ...(edit.item ? { item: edit.item } : {}) };
    }
    return { edit };
  }
  const current = state.items.get(edit.item);
  if (!current) throw new FocusEditRefused("unavailable", "Focus is unavailable");
  if (current.revision !== edit.expectedRevision) return { stale: { ...current } };
  if (edit.op === "merge") {
    const into = state.items.get(edit.into);
    if (!into) throw new FocusEditRefused("unavailable", "Focus is unavailable");
    // Like a move: an ended Focus takes nothing new.
    if (into.closed) throw new FocusEditRefused("closed", "Focus is closed");
    return { edit: { op: "merge", item: edit.item, into: edit.into }, item: edit.into };
  }
  if (edit.op === "rename")
    return { edit: { op: "rename", item: edit.item, title: edit.title }, item: edit.item };
  if (edit.op === "note")
    return { edit: { op: "note", item: edit.item, note: edit.note }, item: edit.item };
  if (edit.op === "delete") return { edit: { op: "delete", item: edit.item } };
  // Reopening counts toward the open bound, like creating.
  if (edit.op === "reopen" && current.closed && openCount(state) >= FOCUS_LIMITS.openItems)
    throw new FocusEditRefused("full", "Focus is full");
  return { edit: { op: edit.op, item: edit.item }, item: edit.item };
}

/**
 * One organize batch checked against the newest state, just before it is
 * stored. The owner's corrections win, closed and removed Focuses take no new
 * record, a new Focus with an existing open title becomes that one, and a
 * record that was dropped since or is older than the stored one is left out.
 */
export function settleFocusRun(state: FocusState, run: FocusRunBody): FocusRunBody {
  const open = [...state.items.values()].filter((item) => !item.closed);
  const byTitle = new Map(open.map((item) => [item.title, item.id] as const));
  const wanted = new Set(run.records.map((record) => record.item));
  const target = new Map<string, string | null>();
  const newItems: FocusRunBody["newItems"] = [];
  for (const item of run.newItems) {
    if (state.items.has(item.id) || !wanted.has(item.id)) continue;
    const existing = byTitle.get(item.title);
    if (existing) target.set(item.id, existing);
    else if (open.length + newItems.length >= FOCUS_LIMITS.openItems) target.set(item.id, null);
    else {
      newItems.push(item);
      byTitle.set(item.title, item.id);
      target.set(item.id, item.id);
    }
  }
  const created = new Set(newItems.map((item) => item.id));
  const usable = (id: string | null | undefined): string | null => {
    if (!id) return null;
    let end = target.has(id) ? target.get(id)! : id;
    // A Focus merged while the batch was out: its records follow the merge.
    for (const seen = new Set<string>(); end && !state.items.has(end) && !seen.has(end); ) {
      seen.add(end);
      end = state.merged.get(end) ?? end;
    }
    if (!end) return null;
    if (created.has(end)) return end;
    const item = state.items.get(end);
    return item && !item.closed ? end : null;
  };
  const records = run.records
    .filter((record) => {
      if (state.ignored.has(record.session)) return false;
      const key = focusRecordKey(record.session, record.day);
      // Dropped since, and covering nothing later: it stays dropped.
      if (record.at <= (state.drops.get(key) ?? -1)) return false;
      // Another instance stored newer work for this (session, day) meanwhile.
      const stored = state.records.get(key);
      return !stored || record.at >= stored.at;
    })
    .map((record) => {
      const pin = state.pins.get(record.session);
      let item = usable(pin ?? record.item);
      if (!pin && item && state.nots.get(record.session)?.has(item)) item = null;
      return { ...record, item };
    });
  const used = new Set(records.map((record) => record.item));
  return {
    ...run,
    newItems: newItems.filter((item) => used.has(item.id)),
    records,
    seen: run.seen.filter((mark) => !state.ignored.has(mark.session)),
  };
}
