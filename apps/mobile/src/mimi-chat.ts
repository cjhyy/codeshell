/**
 * Mimi's chat log as the phone reads it: a page from GET /mimi/chat, then the
 * lines every later write adds (the `mimi/chat.changed` notification). Rows
 * merge by id and show in the order they were written; nothing here parses an
 * id or joins another source.
 *
 * This is the reader half of the desktop's
 * packages/desktop/src/shared/mimi-chat.ts, which the app cannot import.
 * tests/mobile-mimi-chat-parity.test.ts runs both on the same rows.
 */

export const MIMI_CHAT_PATH = "/api/v1/mobile-workbench/mimi/chat";
export const MIMI_CHAT_CHANGED_METHOD = "mimi/chat.changed";

export const MIMI_CHAT_WHO = ["you", "mimi", "system"] as const;
export const MIMI_CHAT_KINDS = ["text", "progress", "work", "notice", "divider"] as const;
export const MIMI_CHAT_INPUT_STATES = ["queued", "merged"] as const;
export const MIMI_CHAT_DELIVERY_STATES = ["sending", "sent", "waiting", "failed"] as const;
export const MIMI_CHAT_DELIVERY_REASONS = [
  "stale_context",
  "rate_limited",
  "auth_expired",
  "unauthorized",
  "rejected",
  "expired",
  "revoked",
  "unconfirmed",
  "unknown",
] as const;

export type MimiChatWho = (typeof MIMI_CHAT_WHO)[number];
export type MimiChatKind = (typeof MIMI_CHAT_KINDS)[number];
export type MimiChatInputState = (typeof MIMI_CHAT_INPUT_STATES)[number];
export type MimiChatDeliveryState = (typeof MIMI_CHAT_DELIVERY_STATES)[number];
export type MimiChatDeliveryReason = (typeof MIMI_CHAT_DELIVERY_REASONS)[number];

export interface MimiChatAttachment {
  kind: "image" | "file";
  name: string;
  /** A path on the computer, read through the workbench like any chat image. */
  path: string;
  mime?: string;
}

/** Where a Mimi row went outside the chat, and what became of it. */
export interface MimiChatDelivery {
  channel: string;
  state: MimiChatDeliveryState;
  key?: string;
  reason?: MimiChatDeliveryReason;
  detail?: string;
  /** When a delayed (resent) message finally went out. */
  sentAt?: number;
}

/** The Work Session a row is about. */
export interface MimiChatWork {
  sessionId: string;
  title: string;
  taskId?: string;
  workspace?: string;
  resumed?: true;
}

/** A row as the desktop adds it. */
export interface MimiChatAddedEntry {
  id: string;
  who: MimiChatWho;
  /** Keep the paging position of non-chat rows without rendering them as speech. */
  hidden?: true;
  kind: MimiChatKind;
  text: string;
  at: number;
  /** who=you: "desktop", "phone" or an IM channel. */
  from?: string;
  attachments?: MimiChatAttachment[];
  /** The owner row this row answers. */
  answers?: string;
  /** kind=divider: shown immediately before this row. */
  before?: string;
  work?: MimiChatWork;
  input?: MimiChatInputState;
  delivery?: MimiChatDelivery;
  error?: string;
}

/** A row as readers see it. */
export interface MimiChatEntry extends MimiChatAddedEntry {
  /** The seq of the line that added the row: its display order. */
  seq: number;
  /** The seq of the last line applied to the row. */
  rev: number;
  edited?: true;
}

/** A JSON merge patch of a row's mutable fields: null removes a field. */
export interface MimiChatPatch {
  text?: string | null;
  input?: MimiChatInputState | null;
  delivery?: MimiChatDelivery | null;
  error?: string | null;
  edited?: true | null;
}

export type MimiChatLine =
  | { seq: number; op: "add"; entry: MimiChatAddedEntry }
  | { seq: number; op: "set"; id: string; at: number; patch: MimiChatPatch };

export interface MimiChatPage {
  petSessionId: string;
  /** Oldest first. */
  entries: MimiChatEntry[];
  /** True when older rows exist before the first entry. */
  hasMore: boolean;
}

/** The lines one write appended. */
export interface MimiChatChange {
  petSessionId: string;
  lines: MimiChatLine[];
}

// ── Reading what the desktop sent ────────────────────────────────────────────

const TEXT_MAX = 100_000;
const ID_MAX = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function seqNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

function bodyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > TEXT_MAX ? `${value.slice(0, TEXT_MAX)}…` : value;
}

function readAttachments(value: unknown): MimiChatAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments = value.flatMap((item): MimiChatAttachment[] => {
    if (!isRecord(item) || (item.kind !== "image" && item.kind !== "file")) return [];
    const name = shortString(item.name, 512);
    const path = shortString(item.path, 4_096);
    if (!name || !path) return [];
    const mime = shortString(item.mime, 255);
    return [{ kind: item.kind, name, path, ...(mime && { mime }) }];
  });
  return attachments.length ? attachments : undefined;
}

function readDelivery(value: unknown): MimiChatDelivery | undefined {
  if (!isRecord(value)) return undefined;
  const channel = shortString(value.channel, 64);
  const state = oneOf(value.state, MIMI_CHAT_DELIVERY_STATES);
  if (!channel || !state) return undefined;
  const key = shortString(value.key, 128);
  const reason = oneOf(value.reason, MIMI_CHAT_DELIVERY_REASONS);
  const detail = shortString(value.detail, 500);
  const sentAt = finiteNumber(value.sentAt);
  return {
    channel,
    state,
    ...(key && { key }),
    ...(reason && { reason }),
    ...(detail && { detail }),
    ...(sentAt !== undefined && { sentAt }),
  };
}

function readWork(value: unknown): MimiChatWork | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = shortString(value.sessionId, 256);
  if (!sessionId || typeof value.title !== "string") return undefined;
  const taskId = shortString(value.taskId, 256);
  const workspace = shortString(value.workspace, 4_096);
  return {
    sessionId,
    title: value.title.slice(0, 2_000),
    ...(taskId && { taskId }),
    ...(workspace && { workspace }),
    ...(value.resumed === true && { resumed: true as const }),
  };
}

function readAddedEntry(value: unknown): MimiChatAddedEntry | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortString(value.id, ID_MAX);
  const who = oneOf(value.who, MIMI_CHAT_WHO);
  const text = bodyText(value.text);
  const at = finiteNumber(value.at);
  if (!id || !who || text === undefined || at === undefined) return undefined;
  // Retain unknown rows for paging and updates, but never infer that their text is speech.
  const kind =
    typeof value.kind === "string" ? (oneOf(value.kind, MIMI_CHAT_KINDS) ?? "text") : undefined;
  if (!kind) return undefined;
  const from = shortString(value.from, 64);
  const attachments = readAttachments(value.attachments);
  const answers = shortString(value.answers, ID_MAX);
  const before = shortString(value.before, ID_MAX);
  const work = readWork(value.work);
  const input = oneOf(value.input, MIMI_CHAT_INPUT_STATES);
  const delivery = readDelivery(value.delivery);
  const error = typeof value.error === "string" && value.error ? value.error : undefined;
  return {
    id,
    who,
    kind,
    ...((value.hidden === true || kind !== value.kind || value.agentId != null) && {
      hidden: true as const,
    }),
    text,
    at,
    ...(from && { from }),
    ...(attachments && { attachments }),
    ...(answers && { answers }),
    ...(before && { before }),
    ...(work && { work }),
    ...(input && { input }),
    ...(delivery && { delivery }),
    ...(error && { error }),
  };
}

function readEntry(value: unknown): MimiChatEntry | undefined {
  const entry = readAddedEntry(value);
  if (!entry || !isRecord(value)) return undefined;
  const seq = seqNumber(value.seq);
  const rev = seqNumber(value.rev);
  if (seq === undefined || rev === undefined) return undefined;
  return { ...entry, seq, rev, ...(value.edited === true && { edited: true as const }) };
}

function readPatch(value: unknown): MimiChatPatch | undefined {
  if (!isRecord(value)) return undefined;
  const patch: MimiChatPatch = {};
  if (value.text === null) patch.text = null;
  else {
    const text = bodyText(value.text);
    if (text !== undefined) patch.text = text;
  }
  if (value.input === null) patch.input = null;
  else {
    const input = oneOf(value.input, MIMI_CHAT_INPUT_STATES);
    if (input) patch.input = input;
  }
  if (value.delivery === null) patch.delivery = null;
  else {
    const delivery = readDelivery(value.delivery);
    if (delivery) patch.delivery = delivery;
  }
  if (value.error === null) patch.error = null;
  else if (typeof value.error === "string" && value.error) patch.error = value.error;
  if (value.edited === null) patch.edited = null;
  else if (value.edited === true) patch.edited = true;
  return Object.keys(patch).length ? patch : undefined;
}

/** One pushed line; undefined for anything that is not one. */
export function readMimiChatLine(value: unknown): MimiChatLine | undefined {
  if (!isRecord(value)) return undefined;
  const seq = seqNumber(value.seq);
  if (seq === undefined) return undefined;
  if (value.op === "add") {
    const entry = readAddedEntry(value.entry);
    return entry && { seq, op: "add", entry };
  }
  if (value.op === "set") {
    const id = shortString(value.id, ID_MAX);
    const at = finiteNumber(value.at);
    const patch = readPatch(value.patch);
    if (!id || at === undefined || !patch) return undefined;
    return { seq, op: "set", id, at, patch };
  }
  return undefined;
}

/** A GET /mimi/chat response; a malformed row is left out, never the page. */
export function readMimiChatPage(value: unknown): MimiChatPage | undefined {
  if (!isRecord(value) || !Array.isArray(value.entries)) return undefined;
  const petSessionId = shortString(value.petSessionId, ID_MAX);
  if (!petSessionId) return undefined;
  const entries = value.entries.flatMap((item) => readEntry(item) ?? []);
  // A page of unrecognized rows is not confirmation that the chat was cleared.
  // With no rows there is no beforeSeq for another page.
  if ((value.entries.length || value.hasMore === true) && !entries.length) return undefined;
  return { petSessionId, entries, hasMore: value.hasMore === true };
}

/** The params of a `mimi/chat.changed` notification. */
export function readMimiChatChange(value: unknown): MimiChatChange | undefined {
  if (!isRecord(value) || !Array.isArray(value.lines)) return undefined;
  const petSessionId = shortString(value.petSessionId, ID_MAX);
  if (!petSessionId) return undefined;
  return { petSessionId, lines: value.lines.flatMap((line) => readMimiChatLine(line) ?? []) };
}

// ── The view: the same merge rules as every Desktop window ──────────────────

function entryFromAdd(line: Extract<MimiChatLine, { op: "add" }>): MimiChatEntry {
  return { ...line.entry, seq: line.seq, rev: line.seq };
}

const PATCH_FIELDS = ["text", "input", "delivery", "error", "edited"] as const;

/** Applies a patch line to a row; a line the row already reflects changes nothing. */
function applyPatch(entry: MimiChatEntry, patch: MimiChatPatch, seq: number): MimiChatEntry {
  if (seq <= entry.rev) return entry;
  const next: Record<string, unknown> = { ...entry, rev: seq };
  for (const field of PATCH_FIELDS) {
    if (!(field in patch)) continue;
    const value = patch[field];
    if (value === null || value === undefined) delete next[field];
    else next[field] = value;
  }
  if (typeof next.text !== "string") next.text = "";
  return next as unknown as MimiChatEntry;
}

interface HeldPatch {
  seq: number;
  patch: MimiChatPatch;
}

/** What the phone holds: loaded rows plus patches for rows not loaded yet. */
export interface MimiChatView {
  readonly entries: ReadonlyMap<string, MimiChatEntry>;
  readonly held: ReadonlyMap<string, readonly HeldPatch[]>;
  /** The oldest seq a page has loaded; undefined before the first page. */
  readonly oldestSeq?: number;
  /** Only pages prove coverage. A new notification can jump over an offline stretch. */
  readonly newestPageSeq?: number;
  /** True when rows older than `oldestSeq` exist. */
  readonly hasMore: boolean;
}

const HELD_MAX = 500;

export const EMPTY_MIMI_CHAT_VIEW: MimiChatView = Object.freeze({
  entries: new Map<string, MimiChatEntry>(),
  held: new Map<string, readonly HeldPatch[]>(),
  hasMore: false,
});

function withHeld(entry: MimiChatEntry, held: Map<string, readonly HeldPatch[]>): MimiChatEntry {
  const waiting = held.get(entry.id);
  if (!waiting) return entry;
  held.delete(entry.id);
  let next = entry;
  for (const item of [...waiting].sort((a, b) => a.seq - b.seq))
    next = applyPatch(next, item.patch, item.seq);
  return next;
}

function trimHeld(held: Map<string, readonly HeldPatch[]>): void {
  let count = 0;
  for (const list of held.values()) count += list.length;
  if (count <= HELD_MAX) return;
  const oldestFirst = [...held.entries()].sort(
    (a, b) => Math.max(...a[1].map((item) => item.seq)) - Math.max(...b[1].map((item) => item.seq)),
  );
  for (const [id, list] of oldestFirst) {
    if (count <= HELD_MAX) break;
    held.delete(id);
    count -= list.length;
  }
}

/** Applies pushed lines (in any order) to a view. */
export function applyMimiChatLines(
  view: MimiChatView,
  lines: readonly MimiChatLine[],
): MimiChatView {
  if (!lines.length) return view;
  const entries = new Map(view.entries);
  const held = new Map(view.held);
  for (const line of [...lines].sort((a, b) => a.seq - b.seq)) {
    if (line.op === "add") {
      if (entries.has(line.entry.id)) continue;
      entries.set(line.entry.id, withHeld(entryFromAdd(line), held));
      continue;
    }
    const entry = entries.get(line.id);
    if (entry) entries.set(line.id, applyPatch(entry, line.patch, line.seq));
    else held.set(line.id, [...(held.get(line.id) ?? []), { seq: line.seq, patch: line.patch }]);
  }
  trimHeld(held);
  return { ...view, entries, held };
}

function newestSeq(entries: ReadonlyMap<string, MimiChatEntry>): number {
  let newest = 0;
  for (const entry of entries.values()) newest = Math.max(newest, entry.seq);
  return newest;
}

/**
 * Merges a page read from the desktop. A row keeps whichever copy has seen
 * more lines. A latest-rows page that starts after everything the view holds
 * means the phone missed rows in between (it was offline): the view restarts
 * from the page instead of showing a hole.
 */
export function mergeMimiChatPage(
  view: MimiChatView,
  page: { entries: readonly MimiChatEntry[]; hasMore: boolean },
): MimiChatView {
  const pageOldest = page.entries.length
    ? Math.min(...page.entries.map((entry) => entry.seq))
    : undefined;
  const gap =
    view.oldestSeq !== undefined &&
    page.hasMore &&
    pageOldest !== undefined &&
    pageOldest > newestSeq(view.entries);
  const base: MimiChatView = gap ? { ...EMPTY_MIMI_CHAT_VIEW, held: view.held } : view;
  const entries = new Map(base.entries);
  const held = new Map(base.held);
  for (const incoming of page.entries) {
    const current = entries.get(incoming.id);
    const entry = current && current.rev >= incoming.rev ? current : incoming;
    entries.set(entry.id, withHeld(entry, held));
  }
  if (pageOldest === undefined) {
    // An empty page adds nothing; before any page it settles that nothing older exists.
    return base.oldestSeq === undefined
      ? { entries, held, hasMore: page.hasMore }
      : { ...base, entries, held };
  }
  const missedPage =
    page.hasMore && base.newestPageSeq !== undefined && pageOldest > base.newestPageSeq;
  const extendsOlder = missedPage || base.oldestSeq === undefined || pageOldest <= base.oldestSeq;
  return {
    entries,
    held,
    oldestSeq: extendsOlder ? pageOldest : base.oldestSeq,
    newestPageSeq: Math.max(base.newestPageSeq ?? 0, ...page.entries.map((entry) => entry.seq)),
    hasMore: extendsOlder ? page.hasMore : base.hasMore,
  };
}

/**
 * Rows in display order: by seq, except that a divider whose `before` row is
 * loaded sits immediately before that row.
 */
export function mimiChatRows(view: MimiChatView): MimiChatEntry[] {
  const sorted = [...view.entries.values()].sort((a, b) => a.seq - b.seq);
  const placed = new Map<string, MimiChatEntry[]>();
  const isPlaced = (entry: MimiChatEntry): boolean =>
    entry.kind === "divider" &&
    entry.before !== undefined &&
    entry.before !== entry.id &&
    view.entries.get(entry.before)?.kind !== "divider" &&
    view.entries.has(entry.before);
  for (const entry of sorted) {
    if (!isPlaced(entry)) continue;
    const list = placed.get(entry.before!);
    if (list) list.push(entry);
    else placed.set(entry.before!, [entry]);
  }
  const rows: MimiChatEntry[] = [];
  for (const entry of sorted) {
    if (isPlaced(entry)) continue;
    const dividers = placed.get(entry.id);
    if (dividers) rows.push(...dividers);
    rows.push(entry);
  }
  return rows;
}

// ── One Mimi Session at a time ───────────────────────────────────────────────

/** Waits between reads that failed: 2s, then 5s, 15s and at most 30s. */
export function mimiChatRetryDelay(failures: number): number {
  return [2_000, 5_000, 15_000, 30_000][Math.min(Math.max(failures, 1), 4) - 1]!;
}

/** What the phone holds of Mimi's chat: the rows of one Mimi Session. */
export interface MimiChatState {
  petSessionId?: string;
  view: MimiChatView;
}

export const EMPTY_MIMI_CHAT_STATE: MimiChatState = Object.freeze({ view: EMPTY_MIMI_CHAT_VIEW });

/** Only a latest read may replace the Session. An older read belongs to its
 * original cursor, which a reconnect or a new Session can supersede. */
export function receiveMimiChatPage(
  state: MimiChatState,
  page: MimiChatPage,
  beforeSeq?: number,
): MimiChatState {
  if (beforeSeq !== undefined) {
    if (state.petSessionId !== page.petSessionId || state.view.oldestSeq !== beforeSeq)
      return state;
    if (!page.entries.length && !page.hasMore)
      return { ...state, view: { ...state.view, hasMore: false } };
  }
  const view = state.petSessionId === page.petSessionId ? state.view : EMPTY_MIMI_CHAT_VIEW;
  const merged = mergeMimiChatPage(view, page);
  // A repeat read of the same revisions need not rebuild or remeasure every row.
  if (
    view === state.view &&
    state.petSessionId === page.petSessionId &&
    view.hasMore === merged.hasMore &&
    view.oldestSeq === merged.oldestSeq &&
    view.newestPageSeq === merged.newestPageSeq &&
    view.entries.size === merged.entries.size &&
    view.held.size === merged.held.size &&
    [...merged.entries].every(([id, entry]) => view.entries.get(id) === entry)
  )
    return state;
  return { petSessionId: page.petSessionId, view: merged };
}

/**
 * Lines a write pushed. Lines of another Mimi Session than the one held start
 * over from those lines; the caller then reads that Session's latest page.
 */
export function receiveMimiChatChange(state: MimiChatState, change: MimiChatChange): MimiChatState {
  const view = state.petSessionId === change.petSessionId ? state.view : EMPTY_MIMI_CHAT_VIEW;
  return { petSessionId: change.petSessionId, view: applyMimiChatLines(view, change.lines) };
}

/** An authoritative empty latest page clears the chat. An empty page of older
 * history never does, and a push received during a read takes precedence. */
export function receiveLatestMimiChat(state: MimiChatState, page: MimiChatPage, pushed: boolean) {
  if (pushed && state.petSessionId !== page.petSessionId) return state;
  if (!pushed && !page.entries.length && !page.hasMore)
    return { petSessionId: page.petSessionId, view: EMPTY_MIMI_CHAT_VIEW };
  return receiveMimiChatPage(state, page);
}
