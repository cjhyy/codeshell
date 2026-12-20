import { win32 } from "node:path";
import type { SessionItem, SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { deferHistoryItemOutput, historyJsonBytes } from "./session-history-item-size.js";
type Card = SessionItemOf<"fileChange">;
const fields = ["files", "omissions", "trackedPaths", "toolCallIds"] as const;
const SUMMARY_BYTES = 32 * 1024;
const MAX_ENTRIES = 128;
export function hasEvidence(item: Card): boolean {
  return !!(
    item.capturedAt !== undefined ||
    item.captureSource ||
    item.trackedPaths ||
    item.toolCallIds ||
    item.omitted
  );
}

/** Slice only at entry boundaries. The offset is scoped to one verified item
 * revision. A range read still selects its file in the original stored row. */
export function turnFileWindow(
  item: Card,
  offset: number,
  budget: number,
  summary = false,
): Card | undefined {
  const { files, omissions, trackedPaths, toolCallIds, ...rest } = item;
  const total =
    (files?.length ?? 0) +
    (omissions?.length ?? 0) +
    (trackedPaths?.length ?? 0) +
    (toolCallIds?.length ?? 0);
  if (offset >= total) return;
  // Reserve the cut marker before packing: even that key must fit in
  // the actual response envelope. Drop it if all files fit this window.
  const row: Card = {
    ...rest,
    ...(files?.length ? { filesTruncated: true } : {}),
    fileWindow: { offset, total },
  };
  // Even the largest identity header must not cause a fall-through to
  // unrestricted metadata. Allow space for at least one full escaped row.
  let remaining = summary ? budget : budget - historyJsonBytes(row);
  let skip = offset,
    kept = 0;
  if (remaining < 0) return;
  outer: for (const name of fields) {
    const values = item[name];
    if (!values) continue;
    if (skip >= values.length) {
      skip -= values.length;
      continue;
    }
    const page: unknown[] = [];
    for (let i = skip; i < values.length; i++) {
      const value = values[i]!;
      const cost = historyJsonBytes(value) + (page.length ? 1 : name.length + 6);
      if (cost > remaining || kept >= MAX_ENTRIES) break outer;
      if (!page.length) Object.assign(row, { [name]: page });
      remaining -= cost;
      kept++;
      page.push(value);
    }
    skip = 0;
  }
  if (!kept && !summary) return;
  if (summary && kept === total) return item;
  if (!item.filesTruncated && row.files?.length === files?.length) delete row.filesTruncated;
  return row;
}

/** The history index retains the patch for items/read. Neither a capture's
 * changed files nor its tracking records can consume a full live batch. */
export function turnFileSummary(item: SessionItem, listing = false): SessionItem {
  if (item.type !== "fileChange" || item.scope !== "turn") return item;
  // A standalone patch without execution evidence is still delivered on
  // the full patchUpdated channel, bounded by the same summary budget.
  // win32.isAbsolute recognises both POSIX roots and Windows drives/UNC.
  const capture = hasEvidence(item) || win32.isAbsolute(item.cwd ?? "");
  if (!capture && historyJsonBytes(item) <= SUMMARY_BYTES) return item;
  const deferred = deferHistoryItemOutput(item) as Card;
  if (!capture && listing) return deferred;
  return turnFileWindow(deferred, 0, SUMMARY_BYTES, true) ?? deferred;
}
