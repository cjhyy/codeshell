/**
 * Mimi's chat log.
 *
 * One append-only log per Mimi Session holds every bubble the owner sees in
 * her chat. The Desktop Host is its only writer; each line either adds
 * a row or patches one of a row's mutable fields. Readers (Desktop windows and
 * the phone) merge rows by id and order them by `seq`: they never parse ids,
 * never join other sources, and see the same rows live as after a reload.
 */

/**
 * Where the logs live, under the sessions root: `<dir>/<petSessionId>.jsonl`.
 * Never inside her Session's directory, which Core takes as a Session to
 * resume: a row may be written before the worker has created it.
 */
export const MIMI_CHAT_DIR_NAME = ".mimi-chat";
export const MIMI_CHAT_PAGE_DEFAULT = 60;
export const MIMI_CHAT_PAGE_MAX = 200;
export const MIMI_CHAT_ID_MAX = 512;
export const MIMI_CHAT_TEXT_MAX = 100_000;
export const MIMI_CHAT_ATTACHMENTS_MAX = 8;
/** Phones receive each write's lines as this JSON-RPC notification. */
export const MIMI_CHAT_CHANGED_METHOD = "mimi/chat.changed";

// Every value of each field, the source of its type. The phone app keeps a
// copy of these (apps/mobile/src/mimi-chat.ts); a root test compares them.
export const MIMI_CHAT_WHO = ["you", "mimi", "system"] as const;
export const MIMI_CHAT_KINDS = ["text", "progress", "work", "notice", "divider"] as const;
/** An owner message waiting behind a running reply, or merged into it. */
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
  // The send may have gone out, but it could not be confirmed (and is never resent).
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
  /** Absolute path on the computer that runs the Desktop Host. */
  path: string;
  mime?: string;
}

/** Where a Mimi row went outside the chat, and what became of it. */
export interface MimiChatDelivery {
  /** IM channel, for example "wechat". */
  channel: string;
  state: MimiChatDeliveryState;
  /** Gateway outbox key, when the result is reported by key. */
  key?: string;
  reason?: MimiChatDeliveryReason;
  /** Short detail from the channel, shown on hover. */
  detail?: string;
  /** When a delayed (resent) message finally went out. */
  sentAt?: number;
}

/** The Work Session a row is about: work Mimi started, or the result she reported. */
export interface MimiChatWork {
  sessionId: string;
  title: string;
  taskId?: string;
  workspace?: string;
  /** The work continued in a Session that already existed. */
  resumed?: true;
}

/** A row as a writer submits it. */
export interface MimiChatEntryInput {
  id: string;
  who: MimiChatWho;
  kind: MimiChatKind;
  text: string;
  /** Defaults to the time the writer stores it. */
  at?: number;
  /** who=you: "desktop", "phone" or an IM channel. */
  from?: string;
  /** Desktop recovery marker. The selection itself never enters chat storage. */
  hadSessionReferences?: true;
  attachments?: MimiChatAttachment[];
  /** The owner row this row answers (an id compared, never parsed). */
  answers?: string;
  /** kind=divider: shown immediately before this row when it is loaded. */
  before?: string;
  work?: MimiChatWork;
  input?: MimiChatInputState;
  delivery?: MimiChatDelivery;
  /** Raw error behind a failure row, for diagnosis only. */
  error?: string;
}

/** A row as readers see it. */
export interface MimiChatEntry extends MimiChatEntryInput {
  at: number;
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

export type MimiChatAddedEntry = MimiChatEntryInput & { at: number };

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

/** The lines one write appended, pushed to every reader after the write. */
export interface MimiChatChange {
  petSessionId: string;
  lines: MimiChatLine[];
}

export interface MimiChatReadInput {
  /** Only rows added before this seq (paging toward older rows). */
  beforeSeq?: number;
  limit?: number;
}

/** One image of the row added at `seq`. The path only selects among that row's own images. */
export interface MimiChatImageInput {
  seq: number;
  path: string;
}

export type MimiChatDeliveryUpdate = Pick<MimiChatDelivery, "state"> &
  Partial<Pick<MimiChatDelivery, "reason" | "detail" | "sentAt">>;

/**
 * Desktop Host business methods. The Host writes to and reads from the current
 * Mimi Session's chat; nothing else writes the file.
 */
export interface MimiChatOperations {
  "mimi/chat.append": {
    input: { entries: MimiChatEntryInput[] };
    result: { lines: MimiChatLine[] };
  };
  "mimi/chat.update": {
    input: { id: string; patch: MimiChatPatch };
    result: { lines: MimiChatLine[] };
  };
  "mimi/chat.delivery": {
    input: { key: string; update: MimiChatDeliveryUpdate };
    result: { lines: MimiChatLine[] };
  };
  "mimi/chat.read": { input: MimiChatReadInput; result: MimiChatPage };
}

/** The same operations inside the Host, addressed to one Mimi Session. */
export type MimiChatWorkerOperations = {
  [K in keyof MimiChatOperations]: {
    input: MimiChatOperations[K]["input"] & { petSessionId: string };
    result: MimiChatOperations[K]["result"];
  };
} & {
  /** What Mimi said during the run she finished for this owner message. */
  "mimi/chat.turnProgress": {
    input: { petSessionId: string; clientMessageId: string };
    result: { progress: string[]; trailing?: string } | null;
  };
};

const WHO: ReadonlySet<string> = new Set(MIMI_CHAT_WHO);
const KINDS: ReadonlySet<string> = new Set(MIMI_CHAT_KINDS);
const INPUTS: ReadonlySet<string> = new Set(MIMI_CHAT_INPUT_STATES);
const DELIVERY_STATES: ReadonlySet<string> = new Set(MIMI_CHAT_DELIVERY_STATES);
const DELIVERY_REASONS: ReadonlySet<string> = new Set(MIMI_CHAT_DELIVERY_REASONS);
const ERROR_MAX = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function bodyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > MIMI_CHAT_TEXT_MAX ? `${value.slice(0, MIMI_CHAT_TEXT_MAX)}…` : value;
}

function errorText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value.slice(0, ERROR_MAX) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | undefined {
  return typeof value === "string" && allowed.has(value) ? (value as T) : undefined;
}

export function normalizeMimiChatAttachments(value: unknown): MimiChatAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments: MimiChatAttachment[] = [];
  for (const item of value.slice(0, MIMI_CHAT_ATTACHMENTS_MAX)) {
    if (!isRecord(item)) continue;
    const kind = item.kind === "image" || item.kind === "file" ? item.kind : undefined;
    const name = shortString(item.name, 512);
    const path = shortString(item.path, 4_096);
    if (!kind || !name || !path) continue;
    const mime = shortString(item.mime, 255);
    attachments.push({ kind, name, path, ...(mime && { mime }) });
  }
  return attachments.length ? attachments : undefined;
}

export function normalizeMimiChatDelivery(value: unknown): MimiChatDelivery | undefined {
  if (!isRecord(value)) return undefined;
  const channel = shortString(value.channel, 64);
  const state = oneOf<MimiChatDeliveryState>(value.state, DELIVERY_STATES);
  if (!channel || !state) return undefined;
  const key = shortString(value.key, 128);
  const reason = oneOf<MimiChatDeliveryReason>(value.reason, DELIVERY_REASONS);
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

function normalizeWork(value: unknown): MimiChatWork | undefined {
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

/** A row a writer submits, cleaned; undefined when it cannot be a row. */
export function normalizeMimiChatEntryInput(value: unknown): MimiChatEntryInput | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortString(value.id, MIMI_CHAT_ID_MAX);
  const who = oneOf<MimiChatWho>(value.who, WHO);
  const kind = oneOf<MimiChatKind>(value.kind, KINDS);
  const text = bodyText(value.text);
  if (!id || !who || !kind || text === undefined) return undefined;
  const at = finiteNumber(value.at);
  const from = shortString(value.from, 64);
  const attachments = normalizeMimiChatAttachments(value.attachments);
  const answers = shortString(value.answers, MIMI_CHAT_ID_MAX);
  const before = shortString(value.before, MIMI_CHAT_ID_MAX);
  const work = normalizeWork(value.work);
  const input = oneOf<MimiChatInputState>(value.input, INPUTS);
  const delivery = normalizeMimiChatDelivery(value.delivery);
  const error = errorText(value.error);
  return {
    id,
    who,
    kind,
    text,
    ...(at !== undefined && { at }),
    ...(from && { from }),
    ...(who === "you" &&
      from === "desktop" &&
      value.hadSessionReferences === true && {
        hadSessionReferences: true,
      }),
    ...(attachments && { attachments }),
    ...(answers && { answers }),
    ...(before && { before }),
    ...(work && { work }),
    ...(input && { input }),
    ...(delivery && { delivery }),
    ...(error && { error }),
  };
}

/** A patch a writer submits, cleaned; undefined when it changes nothing. */
export function normalizeMimiChatPatch(value: unknown): MimiChatPatch | undefined {
  if (!isRecord(value)) return undefined;
  const patch: MimiChatPatch = {};
  if (value.text === null) patch.text = null;
  else if (value.text !== undefined) {
    const text = bodyText(value.text);
    if (text !== undefined) patch.text = text;
  }
  if (value.input === null) patch.input = null;
  else {
    const input = oneOf<MimiChatInputState>(value.input, INPUTS);
    if (input) patch.input = input;
  }
  if (value.delivery === null) patch.delivery = null;
  else {
    const delivery = normalizeMimiChatDelivery(value.delivery);
    if (delivery) patch.delivery = delivery;
  }
  if (value.error === null) patch.error = null;
  else {
    const error = errorText(value.error);
    if (error) patch.error = error;
  }
  if (value.edited === null) patch.edited = null;
  else if (value.edited === true) patch.edited = true;
  return Object.keys(patch).length ? patch : undefined;
}

/** One stored line; undefined for anything else (a torn or foreign line). */
export function parseMimiChatLine(raw: string): MimiChatLine | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const seq = value.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return undefined;
  if (value.op === "add") {
    const entry = normalizeMimiChatEntryInput(value.entry);
    if (!entry || entry.at === undefined) return undefined;
    return { seq, op: "add", entry: { ...entry, at: entry.at } };
  }
  if (value.op === "set") {
    const id = shortString(value.id, MIMI_CHAT_ID_MAX);
    const at = finiteNumber(value.at);
    const patch = normalizeMimiChatPatch(value.patch);
    if (!id || at === undefined || !patch) return undefined;
    return { seq, op: "set", id, at, patch };
  }
  return undefined;
}

export function mimiChatEntryFromAdd(line: Extract<MimiChatLine, { op: "add" }>): MimiChatEntry {
  return { ...line.entry, seq: line.seq, rev: line.seq };
}

const PATCH_FIELDS = ["text", "input", "delivery", "error", "edited"] as const;

/** Applies a patch line to a row; a line the row already reflects changes nothing. */
export function applyMimiChatPatch(
  entry: MimiChatEntry,
  patch: MimiChatPatch,
  seq: number,
): MimiChatEntry {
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

/** What one reader holds: loaded rows plus patches for rows not loaded yet. */
export interface MimiChatView {
  readonly entries: ReadonlyMap<string, MimiChatEntry>;
  readonly held: ReadonlyMap<string, readonly HeldPatch[]>;
  /** The oldest seq a page has loaded; undefined before the first page. */
  readonly oldestSeq?: number;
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
  for (const item of [...waiting].sort((a, b) => a.seq - b.seq)) {
    next = applyMimiChatPatch(next, item.patch, item.seq);
  }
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
      entries.set(line.entry.id, withHeld(mimiChatEntryFromAdd(line), held));
      continue;
    }
    const entry = entries.get(line.id);
    if (entry) entries.set(line.id, applyMimiChatPatch(entry, line.patch, line.seq));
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
 * Merges a page read from the file. A row keeps whichever copy has seen more
 * lines. A latest-rows page that starts after everything the view holds means
 * the reader missed rows in between (it was offline): the view restarts from
 * the page instead of showing a hole.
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
  const extendsOlder = base.oldestSeq === undefined || pageOldest <= base.oldestSeq;
  return {
    entries,
    held,
    oldestSeq: extendsOlder ? pageOldest : base.oldestSeq,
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
