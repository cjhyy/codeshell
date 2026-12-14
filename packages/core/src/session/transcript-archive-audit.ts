import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import type { TranscriptEvent } from "../types.js";

export type ArchiveAuditEntry = {
  id: string;
  inputKey?: string;
  receipt?: { key: string; value: unknown };
};

export interface ArchiveAuditQuery {
  inputKey?: string;
  boundary?: string;
}

export interface ArchiveAuditMatch {
  accepted: boolean;
  receipt?: { value: unknown };
  containsBoundary: boolean;
}

export function transcriptAuditStamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export function archiveAuditEntry(event: TranscriptEvent): ArchiveAuditEntry {
  const entry: ArchiveAuditEntry = { id: event.id };
  if (event.type === "message" && typeof event.data.clientMessageId === "string") {
    entry.inputKey = event.data.clientMessageId;
  } else if (event.type === "run_result" && typeof event.data.clientMessageId === "string") {
    entry.receipt = { key: event.data.clientMessageId, value: event.data.result };
  }
  return entry;
}

export function includeArchiveAuditEntry(
  match: ArchiveAuditMatch,
  query: ArchiveAuditQuery,
  entry: ArchiveAuditEntry,
): void {
  if (query.boundary === entry.id) match.containsBoundary = true;
  if (!query.inputKey) return;
  if (query.inputKey === entry.inputKey) match.accepted = true;
  if (query.inputKey === entry.receipt?.key) match.receipt = entry.receipt;
}

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const CHUNK_BYTES = 64 * 1024;
let lastPrefixLookup: { key: string; match: ArchiveAuditMatch } | undefined;

/** The tail loader already inspected bytes after end. Read only the omitted
 * physical prefix, keeping at most one JSONL row and a single lookup in memory. */
export function readArchiveAuditPrefix(
  path: string,
  end: number,
  expectedStamp: string,
  query: ArchiveAuditQuery,
): ArchiveAuditMatch {
  const fd = openSync(path, READ_FLAGS);
  try {
    const verify = () => {
      const stat = fstatSync(fd, { bigint: true });
      if (
        !stat.isFile() ||
        transcriptAuditStamp(stat) !== expectedStamp ||
        transcriptAuditStamp(lstatSync(path, { bigint: true })) !== expectedStamp
      ) {
        throw new Error("Archive transcript changed during admission");
      }
    };
    verify();
    if (!query.inputKey && !query.boundary) return { accepted: false, containsBoundary: false };
    const key = JSON.stringify([path, expectedStamp, end, query.inputKey, query.boundary]);
    if (lastPrefixLookup?.key === key) return lastPrefixLookup.match;

    const match: ArchiveAuditMatch = { accepted: false, containsBoundary: false };
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (let offset = 0; offset < end; ) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (!count) throw new Error("Archive transcript prefix ended during admission");
      offset += count;
      let start = 0;
      for (let newline = buffer.indexOf(10); newline >= 0 && newline < count; ) {
        const final = buffer.subarray(start, newline);
        const line = (chunks.length ? Buffer.concat([...chunks, final]) : final).toString("utf8");
        chunks.length = 0;
        if (line.trim()) {
          const event = JSON.parse(line) as TranscriptEvent;
          if (!event || typeof event.id !== "string" || typeof event.type !== "string") {
            throw new Error("Archive transcript contains an unrecognized event");
          }
          includeArchiveAuditEntry(match, query, archiveAuditEntry(event));
        }
        start = newline + 1;
        newline = buffer.indexOf(10, start);
      }
      if (start < count) chunks.push(Buffer.from(buffer.subarray(start, count)));
    }
    if (chunks.length) throw new Error("Archive transcript prefix has an incomplete final event");
    verify();
    lastPrefixLookup = { key, match };
    return match;
  } finally {
    closeSync(fd);
  }
}
