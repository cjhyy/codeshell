/** Single-owner context associations are relevance hints, never authorization. */
export interface PetContextOriginRef {
  id: string;
  kind: "desktop" | "im-gateway" | "unknown";
  channel: string;
}

export interface PetGroundedTaskRef {
  taskId: string;
  sessionId: string;
  objective: string;
}

export interface PetRecallMemory {
  id: string;
  text: string;
  source: "user" | "mimi" | "auto";
  updatedAt: number;
  segmentId?: string;
  originRef?: PetContextOriginRef;
  taskIds?: readonly string[];
}

export interface PetMemoryRecallInput {
  message: string;
  /** Only objectives resolved by the host from existing task identities. */
  groundedObjectives?: readonly string[];
  originRef?: PetContextOriginRef;
  taskIds?: readonly string[];
}

export interface PetMemoryRecallWindow {
  visibleCount: number;
  totalCount: number;
  matchedCount: number;
  truncated: boolean;
  selection: "goal-relevance";
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "please",
  "remember",
  "continue",
  "我的",
  "我们",
  "你们",
  "这个",
  "那个",
  "继续",
  "一下",
  "帮我",
  "请问",
  "什么",
  "记住",
]);

/**
 * Bounded deterministic recall over the whole retained personal-memory library.
 * Matching only orders facts: it never merges, rewrites or grants authority.
 * Chinese bigrams cover unsegmented text without an embedding/model dependency.
 */
export function selectPetMemories<T extends PetRecallMemory>(
  entries: readonly T[],
  input: PetMemoryRecallInput,
  options: { maxEntries?: number; maxChars?: number; recentCount?: number } = {},
): { memories: T[]; memoryWindow: PetMemoryRecallWindow } {
  const maxEntries = boundedInteger(options.maxEntries, 24, 200);
  const maxChars = boundedInteger(options.maxChars, 10_000, 24_000);
  const recentCount = Math.min(boundedInteger(options.recentCount, 4, 24), maxEntries);
  const messageTerms = terms(input.message.slice(0, 4_000));
  const objectiveTerms = terms(
    (input.groundedObjectives ?? []).slice(0, 4).join(" ").slice(0, 3_200),
  );
  const taskIds = new Set((input.taskIds ?? []).slice(0, 20));
  const newest = [...entries].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const ranked = newest
    .map((entry) => {
      const entryTerms = terms(entry.text.slice(0, 2_000));
      const lexical =
        overlap(entryTerms, messageTerms) * 4 + overlap(entryTerms, objectiveTerms) * 2;
      const task = entry.taskIds?.some((id) => taskIds.has(id)) ? 12 : 0;
      // An origin match breaks a relevance tie; it cannot hide global/legacy facts.
      const origin = input.originRef && entry.originRef?.id === input.originRef.id ? 1 : 0;
      return { entry, matched: lexical + task > 0, score: lexical + task + origin };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.updatedAt - a.entry.updatedAt ||
        a.entry.id.localeCompare(b.entry.id),
    );
  const related = ranked.filter((row) => row.matched).map((row) => row.entry);
  const selected: T[] = [];
  const seen = new Set<string>();
  let chars = 2;
  const add = (entry: T) => {
    if (seen.has(entry.id) || selected.length >= maxEntries) return;
    const cost = JSON.stringify(entry).length + (selected.length ? 1 : 0);
    if (chars + cost > maxChars) return;
    seen.add(entry.id);
    selected.push(entry);
    chars += cost;
  };
  // Reserve a few recent facts without letting them displace all relevant old ones.
  for (const entry of related.slice(0, Math.max(1, maxEntries - recentCount))) add(entry);
  for (const entry of newest.slice(0, recentCount)) add(entry);
  for (const entry of [...related, ...newest]) add(entry);
  return {
    memories: selected,
    memoryWindow: {
      visibleCount: selected.length,
      totalCount: entries.length,
      matchedCount: selected.filter((entry) =>
        ranked.some((row) => row.entry.id === entry.id && row.matched),
      ).length,
      truncated: selected.length < entries.length,
      selection: "goal-relevance",
    },
  };
}

function boundedInteger(value: number | undefined, fallback: number, ceiling: number): number {
  return value === undefined
    ? fallback
    : Math.min(ceiling, Math.max(0, Number.isFinite(value) ? Math.floor(value) : fallback));
}

function terms(text: string): Set<string> {
  const result = new Set<string>();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const token of normalized.match(/[a-z0-9][a-z0-9_.+/-]*|[\p{Script=Han}]+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(token)) {
      if (token.length === 1) result.add(token);
      for (let i = 0; i + 1 < token.length; i++) {
        const gram = token.slice(i, i + 2);
        if (!STOP_WORDS.has(gram)) result.add(gram);
        if (result.size >= 256) break;
      }
    } else if (token.length > 1 && !STOP_WORDS.has(token)) result.add(token);
    if (result.size >= 256) break;
  }
  return result;
}

function overlap(left: Set<string>, right: Set<string>): number {
  let count = 0;
  for (const term of right) if (left.has(term)) count += 1;
  return count;
}

/** Request-only directory. No dates, ids, route or provenance data in the prompt. */
export interface PetMemoryIndex {
  total: number;
  entries: string[];
}

export const MEMORY_INDEX_LIMIT = 640;

function preview(entry: PetRecallMemory): string {
  const text = Array.from(entry.text);
  const limit = entry.source === "auto" ? 48 : 120;
  return text.length > limit ? text.slice(0, limit).join("") + "…" : entry.text;
}

/** Updating the question or the active task must never reshuffle this prefix. */
export function petMemoryIndex(entries: readonly PetRecallMemory[]): PetMemoryIndex {
  return selectIndex(entries).index;
}

function selectIndex(entries: readonly PetRecallMemory[]) {
  const priority = { user: 0, mimi: 1, auto: 2 };
  const sorted = [...entries].sort(
    (a, b) =>
      priority[a.source] - priority[b.source] ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
  const index: PetMemoryIndex = { total: entries.length, entries: [] };
  const ids: string[] = [];
  for (const entry of sorted) {
    index.entries.push(preview(entry));
    if (JSON.stringify(index).replaceAll("<", "\\u003c").length > MEMORY_INDEX_LIMIT) {
      index.entries.pop();
      continue;
    }
    ids.push(entry.id);
    if (index.entries.length >= 16) break;
  }
  return { index, ids };
}

/** One owner store, one active native Session. Keep the selected IDs and
 * revisions in memory, never a second copy of private text. An idle gap starts
 * a new snapshot. This is a local reuse window, not a provider TTL guarantee. */
export class PetMemoryIndexSnapshot {
  private current?: {
    scope: string;
    lastUsed: number;
    ids: readonly string[];
    revisions: ReadonlyMap<string, number>;
  };

  read(entries: readonly PetRecallMemory[], scope: string, now: number, windowMs?: number) {
    // Unknown routes and malformed hints use the conservative five-minute window.
    const idleMs = windowMs === 30 * 60_000 ? windowMs : 5 * 60_000;
    const snapshot = this.current;
    if (
      !snapshot ||
      snapshot.scope !== scope ||
      now < snapshot.lastUsed ||
      now - snapshot.lastUsed >= idleMs
    ) {
      const { index, ids } = selectIndex(entries);
      this.current = {
        scope,
        lastUsed: now,
        ids,
        revisions: new Map(entries.map((entry) => [entry.id, entry.updatedAt])),
      };
      return { index, changed: [] };
    }
    snapshot.lastUsed = now;
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    // Never resend a forgotten or superseded fact. Leave its slot vacant
    // until the next cold read, without backfilling or re-sorting the others.
    const index: PetMemoryIndex = { total: snapshot.revisions.size, entries: [] };
    for (const id of snapshot.ids) {
      const entry = byId.get(id);
      if (entry && entry.updatedAt === snapshot.revisions.get(id))
        index.entries.push(preview(entry));
    }
    // New explicit preferences are usable immediately, even for a short
    // follow-up with no matching keywords. Automatic extraction stays on demand.
    const changed = entries.filter(
      (e) => e.source !== "auto" && e.updatedAt !== snapshot.revisions.get(e.id),
    );
    return { index, changed };
  }
}

/**
 * Avoid a provider round trip when the current input itself names an omitted fact.
 * A lone common bigram, recency, a previous task or an origin is never sufficient.
 * The result lives at the end of this turn, outside the stable directory.
 */
function directMemoryMatches(
  entries: readonly PetRecallMemory[],
  message: string,
  index: PetMemoryIndex,
  changed: readonly PetRecallMemory[],
): string[] {
  const query = terms(message.slice(0, 4000));
  if (query.size < 2 && !changed.length) return [];
  const visible = new Set(index.entries);
  const hits = entries
    .filter((entry) => !visible.has(entry.text) && entry.text.length <= 320)
    .map((entry) => {
      const shared = [...terms(entry.text)].filter((term) => query.has(term));
      const words = shared.filter((term) => term.length >= 4);
      return { entry, score: shared.length >= 3 || words.length >= 2 ? shared.length : 0 };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.updatedAt - a.entry.updatedAt ||
        a.entry.id.localeCompare(b.entry.id),
    );
  const result: string[] = [];
  for (const entry of [...hits.map((hit) => hit.entry), ...changed]) {
    if (result.includes(entry.text) || entry.text.length > 320) continue;
    if (JSON.stringify([...result, entry.text]).replaceAll("<", "\\u003c").length > 360) continue;
    result.push(entry.text);
    if (result.length === 2) break;
  }
  return result;
}

/** The external manager cannot call the native read loopback. Keep its inline window. */
export function recallPetContext(
  entries: readonly PetRecallMemory[],
  input: PetMemoryRecallInput & {
    memoryMode?: "index" | "omit";
    memoryIndexScope?: string;
    memoryIndexIdleMs?: number;
  },
  snapshot?: PetMemoryIndexSnapshot,
  now = Date.now(),
) {
  if (input.memoryMode === "omit") return { memoryIndex: { total: 0, entries: [] } };
  if (input.memoryMode === "index") {
    const { index: memoryIndex, changed } =
      snapshot && input.memoryIndexScope
        ? snapshot.read(entries, input.memoryIndexScope, now, input.memoryIndexIdleMs)
        : { index: petMemoryIndex(entries), changed: [] };
    const matchedMemories = directMemoryMatches(entries, input.message, memoryIndex, changed);
    return { memoryIndex, ...(matchedMemories.length && { matchedMemories }) };
  }
  return selectPetMemories(entries, input);
}

export const PET_MEMORY_QUERY_ACTION = "pet.memory.query";

export interface PetMemoryQuery {
  query?: string;
  offset?: number;
}

/** Validate again on the Host. Empty arguments browse the library in pages. */
export function parsePetMemoryQuery(args: Record<string, unknown>): PetMemoryQuery | undefined {
  if (Object.keys(args).some((key) => key !== "query" && key !== "offset")) return;
  const { query, offset } = args;
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 120))
    return;
  if (
    offset !== undefined &&
    (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset >= 200)
  )
    return;
  return {
    ...(query !== undefined && { query: query.trim() }),
    ...(offset !== undefined && { offset }),
  };
}

export function queryPetMemories(entries: readonly PetRecallMemory[], input: PetMemoryQuery) {
  const keyword = input.query?.normalize("NFKC").toLowerCase();
  const search = terms(keyword ?? "");
  const rows = entries
    .map((entry) => {
      const value = entry.text.normalize("NFKC").toLowerCase();
      const score = !keyword || value.includes(keyword) ? 1000 : overlap(terms(value), search);
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.updatedAt - a.entry.updatedAt ||
        a.entry.id.localeCompare(b.entry.id),
    );
  const offset = input.offset ?? 0;
  const matches: Pick<PetRecallMemory, "id" | "text" | "updatedAt" | "source">[] = [];
  let size = 0;
  for (const {
    entry: { id, text, updatedAt, source },
  } of rows.slice(offset, offset + 4)) {
    const item = { id, text, updatedAt, source };
    size += JSON.stringify(item).length;
    // Never cut a fact in half. One stored row is at most 2,000 characters.
    if (size > 3200 && matches.length) break;
    matches.push(item);
  }
  const next = offset + matches.length;
  return { matches, total: rows.length, ...(next < rows.length && { nextOffset: next }) };
}
