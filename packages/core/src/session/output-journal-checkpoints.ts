import type { StreamEvent, TerminalReason } from "../types.js";
import type { OutputJournalProducer, Position, RecordValue } from "./output-journal-records.js";

export interface ScanSummary {
  requiresHead: boolean;
  lastLegacySequence: number;
  lastRunId?: string;
  lastTerminal?: TerminalReason;
}

/** Only the latest run can prove its outcome. Host output can follow its terminal indefinitely. */
export function rememberRun(summary: ScanSummary, runId?: string, event?: StreamEvent): void {
  if (runId === undefined) return;
  if (summary.lastRunId !== runId) {
    summary.lastRunId = runId;
    summary.lastTerminal = undefined;
  }
  if (event?.type === "turn_complete") summary.lastTerminal = event.reason;
}

export interface Checkpoint extends Position {
  committed: boolean;
}
export interface VerifiedFile extends ScanSummary {
  stamp: string;
  head: Position;
  checkpoints: Checkpoint[];
}
// Only verified positions, hashes and run outcomes are cached, never output bodies. Eviction
// affects performance only; the journal is always sufficient to rebuild them.
export const verifiedFiles = new Map<string, VerifiedFile>();
export const MAX_VERIFIED_FILES = 16;
const MAX_EXTENDED_CHECKPOINTS = 4096;
/**
 * Carry the process-wide proof forward across our own append, so a sibling
 * writer or reader of the same file need not rescan the committed prefix.
 * Only a proof of exactly the bytes we appended to is extended; anything
 * else (another writer, a storage reshape) drops it and forces a rescan.
 */
export function extendVerifiedFile(
  file: string,
  previousStamp: string,
  previous: Position,
  next: Position,
  stamp: string,
  reshaped: boolean,
  owner: string | OutputJournalProducer,
  records: readonly Pick<RecordValue, "event">[],
): void {
  const cached = verifiedFiles.get(file);
  if (!cached) return;
  if (
    reshaped ||
    cached.stamp !== previousStamp ||
    cached.head.sequence !== previous.sequence ||
    cached.head.offset !== previous.offset ||
    cached.head.hash !== previous.hash
  ) {
    verifiedFiles.delete(file);
    return;
  }
  // Every committed head a writer may still hold stays an exact checkpoint,
  // so a sibling's position check reads nothing. Thin interior points when
  // the list grows; any committed checkpoint subset remains a valid proof.
  const checkpoints = cached.checkpoints;
  checkpoints.push({ ...next, committed: true });
  if (checkpoints.length > MAX_EXTENDED_CHECKPOINTS) {
    const thinned = checkpoints.filter(
      (_, index) => index === 0 || index >= checkpoints.length - 64 || index % 2 === 0,
    );
    checkpoints.splice(0, checkpoints.length, ...thinned);
  }
  if (typeof owner === "string") for (const { event } of records) rememberRun(cached, owner, event);
  cached.head = next;
  cached.stamp = stamp;
  cached.requiresHead = true;
  verifiedFiles.delete(file);
  verifiedFiles.set(file, cached);
}
export function checkpointAt(verified: VerifiedFile, sequence: number): Checkpoint {
  const points = verified.checkpoints;
  let low = 0;
  let high = points.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (points[middle].sequence <= sequence) low = middle;
    else high = middle;
  }
  return points[low]!;
}
