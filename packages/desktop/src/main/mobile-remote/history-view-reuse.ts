import { randomBytes } from "node:crypto";
import type { MobileHistoryItem, MobileOutputSnapshot } from "@cjhyy/code-shell-core";

/**
 * Bytes between the brackets of `JSON.stringify(items)`: every item's own
 * serialization plus the separating commas. Sizes are cached per item object,
 * so a reducer that replaces only changed items re-measures only those.
 */
export function listJsonBytes(items: readonly object[], cache: WeakMap<object, number>): number {
  let bytes = Math.max(0, items.length - 1);
  for (const item of items) {
    let size = cache.get(item);
    if (size === undefined) {
      size = Buffer.byteLength(JSON.stringify(item));
      cache.set(item, size);
    }
    bytes += size;
  }
  return bytes;
}

/**
 * The first item of the newest-first page ending at `end`, matching the
 * original "drop the oldest item and re-serialize the page" loop exactly:
 * the page's serialized size is its envelope (serialized with `items: []`)
 * plus each item's precomputed size and the commas between them.
 */
export function historyPageStart(
  sizes: readonly number[],
  end: number,
  maxItems: number,
  limit: number,
  envelopeBytes: (start: number) => number,
): { start: number; bytes: number } {
  let start = Math.max(0, end - maxItems);
  let items = Math.max(0, end - start - 1);
  for (let index = start; index < end; index++) items += sizes[index]!;
  const total = () => envelopeBytes(start) + items;
  let bytes = total();
  while (bytes > limit && start < end) {
    items -= sizes[start]! + (end - start > 1 ? 1 : 0);
    start++;
    bytes = total();
  }
  return { start, bytes };
}

/**
 * Whether a projection built from `built` is still exactly what a rebuild
 * would produce. Without a captured output cursor a rebuild reads to the
 * journal's end, so it is never reused.
 */
export function sameHistorySnapshot(
  current: MobileOutputSnapshot | undefined,
  built: MobileOutputSnapshot,
): boolean {
  if (!current || current.unpaired || built.unpaired || current.outputCursor === undefined)
    return false;
  const identity = (value: MobileOutputSnapshot) =>
    JSON.stringify([
      value.epoch,
      value.nextSeq,
      value.outputCursor,
      value.inputIds ?? null,
      value.incarnation ?? null,
      value.journalIdentity ?? null,
      value.historicalGap ?? null,
    ]);
  return identity(current) === identity(built);
}

const REF_FIELDS = ["detailRef", "textDetailRef", "reasoningDetailRef"] as const;

/** Fresh opaque detail references for a reused projection; the bodies are shared read-only. */
export function rekeyHistoryDetails(
  items: readonly MobileHistoryItem[],
  details: ReadonlyMap<string, Buffer>,
): { items: MobileHistoryItem[]; details: Map<string, Buffer> } {
  const renamed = new Map<string, string>();
  const next = new Map<string, Buffer>();
  for (const [ref, data] of details) {
    const fresh = randomBytes(24).toString("base64url");
    renamed.set(ref, fresh);
    next.set(fresh, data);
  }
  return {
    details: next,
    items: items.map((item) => {
      let copy: Record<string, unknown> | undefined;
      for (const field of REF_FIELDS) {
        const ref = (item as Record<string, unknown>)[field];
        if (typeof ref !== "string") continue;
        const fresh = renamed.get(ref);
        if (!fresh) throw new Error("History detail is unavailable");
        copy ??= { ...item };
        copy[field] = fresh;
      }
      return (copy ?? item) as MobileHistoryItem;
    }),
  };
}
