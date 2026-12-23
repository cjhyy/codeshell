import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import type { TranscriptEvent } from "@cjhyy/code-shell-core";
import { openRegularSessionListFile } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";

import type { OrphanedExternalReceipt } from "./external-runtime-receipt.js";

const CHUNK_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const ANCHOR_BYTES = 4096;
const INDEX_FILE = ".external-submissions-v1.sqlite";
const INDEX_SCHEMA_VERSION = 3;

type Span = { start: number; bytes: number };
type Checkpoint = {
  identity: string;
  revision: string;
  offset: number;
  size: number;
  anchor: string;
  damaged: number;
};
type SubmissionHistory = {
  complete: boolean;
  accepted?: TranscriptEvent;
  receipt?: Record<string, unknown>;
  orphaned?: OrphanedExternalReceipt;
};

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function revision(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readBytes(fd: number, start: number, buffer: Buffer): void {
  for (let read = 0; read < buffer.length; ) {
    const count = readSync(fd, buffer, read, buffer.length - read, start + read);
    if (!count) throw new Error("Transcript changed while indexing submissions");
    read += count;
  }
}

function readSpan(fd: number, span: Span, size: number): Buffer {
  if (
    !Number.isSafeInteger(span.start) ||
    !Number.isSafeInteger(span.bytes) ||
    span.start < 0 ||
    span.bytes < 0 ||
    span.bytes > MAX_RECORD_BYTES ||
    span.start + span.bytes >= size
  )
    throw new Error("Invalid submission record offset");
  const line = Buffer.allocUnsafe(span.bytes);
  readBytes(fd, span.start, line);
  return line;
}

function anchor(fd: number, offset: number): string {
  const bytes = Buffer.allocUnsafe(Math.min(ANCHOR_BYTES, offset));
  readBytes(fd, offset - bytes.length, bytes);
  return createHash("sha256").update(bytes).digest("hex");
}

function parseRecord(line: Buffer): TranscriptEvent | undefined {
  const text = line.toString("utf8");
  if (!text.trim()) return undefined;
  const event = JSON.parse(text) as TranscriptEvent;
  if (
    typeof event?.id !== "string" ||
    typeof event.type !== "string" ||
    !event.data ||
    typeof event.data !== "object" ||
    Array.isArray(event.data)
  )
    throw new Error("Invalid transcript record");
  return event;
}

/** Scan the append suffix with one record in memory. An unsealed line is retried
 * from its start, since the transcript writer may still be completing it. */
function scan(
  fd: number,
  start: number,
  size: number,
  visit: (event: TranscriptEvent | undefined, span: Span) => void,
): number {
  const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - start));
  let position = start;
  let lineStart = start;
  for (; position < size; ) {
    const window = chunk.subarray(0, Math.min(chunk.length, size - position));
    readBytes(fd, position, window);
    for (let from = 0; from < window.length; ) {
      const newline = window.indexOf(0x0a, from);
      if (newline === -1) break;
      const bytes = position + newline - lineStart;
      const span = { start: lineStart, bytes };
      let event: TranscriptEvent | undefined;
      let damaged = bytes > MAX_RECORD_BYTES;
      if (!damaged) {
        const line =
          bytes === newline - from ? window.subarray(from, newline) : readSpan(fd, span, size);
        try {
          event = parseRecord(line);
        } catch {
          damaged = true;
        }
      }
      if (damaged || event) visit(event, span);
      from = newline + 1;
      lineStart = position + from;
    }
    position += window.length;
  }
  return lineStart;
}

function createPrivateIndex(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = lstatSync(path);
    if (!existing.isFile() || existing.nlink !== 1)
      throw new Error("Invalid submission index file", { cause: error });
  }
}

/** The transcript is authoritative. The disposable index holds offsets, with the
 * first accepted ID and newest result per logical run in physical record order. */
export function readExternalSubmissionHistory(
  transcript: string,
  operationId: string,
  syncInputToken?: string,
): SubmissionHistory {
  const open = sqliteDriver();
  if (!open) return { complete: false };
  try {
    const { fd, size } = openRegularSessionListFile(transcript);
    try {
      const stat = fstatSync(fd, { bigint: true });
      const currentRevision = revision(stat);
      if (stat.size !== BigInt(size) || !Number.isSafeInteger(size)) return { complete: false };
      const assertCurrent = () => {
        if (
          revision(fstatSync(fd, { bigint: true })) !== currentRevision ||
          revision(lstatSync(transcript, { bigint: true })) !== currentRevision
        )
          throw new Error("Transcript changed while indexing submissions");
      };
      const index = join(dirname(transcript), INDEX_FILE);
      createPrivateIndex(index);
      const db = open(index);
      try {
        db.exec(`
          PRAGMA cache_size = -2048;
          CREATE TABLE IF NOT EXISTS checkpoint (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            identity TEXT, revision TEXT, offset INTEGER, size INTEGER, anchor TEXT, damaged INTEGER
          );
          CREATE TABLE IF NOT EXISTS accepted (id TEXT PRIMARY KEY, start INTEGER, bytes INTEGER);
          CREATE TABLE IF NOT EXISTS pending_inputs (
            event_id TEXT PRIMARY KEY, id TEXT NOT NULL, start INTEGER, bytes INTEGER
          );
          CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, start INTEGER, bytes INTEGER);
          CREATE TABLE IF NOT EXISTS operation_receipts (operation_id TEXT PRIMARY KEY, turn_id TEXT);
        `);
        return db.transaction(() => {
          const needsUpgrade =
            db.get<{ user_version: number }>("PRAGMA user_version")?.user_version !==
            INDEX_SCHEMA_VERSION;
          const previous = needsUpgrade
            ? undefined
            : db.get<Checkpoint>("SELECT * FROM checkpoint WHERE singleton = 1");
          let offset = 0;
          let damaged = false;
          // Normal writers append or replace the transcript. Match the old
          // append boundary as well to catch truncation followed by regrowth.
          const reusable =
            previous &&
            Number.isSafeInteger(previous.offset) &&
            previous.offset >= 0 &&
            previous.offset <= previous.size &&
            previous.size <= size &&
            (previous.revision === currentRevision ||
              (previous.identity === identity(stat) &&
                size > previous.size &&
                anchor(fd, previous.offset) === previous.anchor));
          if (reusable) {
            offset = previous.offset;
            damaged = previous.damaged === 1;
          } else {
            db.exec("DELETE FROM pending_inputs; DELETE FROM accepted; DELETE FROM receipts; DELETE FROM operation_receipts;");
          }
          if (!reusable || previous.revision !== currentRevision) {
            offset = scan(fd, offset, size, (event, { start, bytes }) => {
              if (!event) {
                damaged = true;
              } else if (
                event.type === "message" &&
                typeof event.data.clientMessageId === "string"
              ) {
                const input = [event.data.clientMessageId, start, bytes];
                // A reserved Goal is written before Core checks the live revision.
                // Keep its span across incremental scans until Core admits this row.
                if (event.data.pendingRunInput === true)
                  db.run("INSERT OR IGNORE INTO pending_inputs VALUES (?, ?, ?, ?)", [event.id, ...input]);
                else db.run("INSERT OR IGNORE INTO accepted VALUES (?, ?, ?)", input);
              } else if (
                event.type === "run_input_admitted" &&
                typeof event.data.inputEventId === "string"
              ) {
                const args = [event.data.inputEventId];
                db.run(
                  "INSERT OR IGNORE INTO accepted SELECT id, start, bytes FROM pending_inputs WHERE event_id=?",
                  args,
                );
                db.run("DELETE FROM pending_inputs WHERE event_id=?", args);
              } else if (
                event.type === "external_run_result" &&
                event.data.version === 1 &&
                typeof event.data.turnId === "string"
              ) {
                db.run("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?)", [
                  event.data.turnId,
                  start,
                  bytes,
                ]);
                if (typeof event.data.operationId === "string" && event.data.operationId) {
                  db.run(
                    "INSERT INTO operation_receipts VALUES (?, ?) ON CONFLICT(operation_id) DO UPDATE SET " +
                      "turn_id = CASE WHEN turn_id = excluded.turn_id THEN turn_id END",
                    [event.data.operationId, event.data.turnId],
                  );
                }
              }
            });
            db.run("INSERT OR REPLACE INTO checkpoint VALUES (1, ?, ?, ?, ?, ?, ?)", [
              identity(stat),
              currentRevision,
              offset,
              size,
              anchor(fd, offset),
              Number(damaged),
            ]);
            if (needsUpgrade) db.exec("PRAGMA user_version = " + INDEX_SCHEMA_VERSION);
          }
          const read = (span: Span | undefined) => {
            if (!span) return undefined;
            return parseRecord(readSpan(fd, span, size));
          };
          const acceptedSpan = db.get<Span>("SELECT start, bytes FROM accepted WHERE id = ?", [
            operationId,
          ]);
          const accepted = read(acceptedSpan);
          if (
            acceptedSpan &&
            (accepted?.type !== "message" || accepted.data.clientMessageId !== operationId)
          )
            throw new Error("Submission index no longer matches transcript");
          const operation = !accepted
            ? db.get<{ turn_id: string | null }>(
                "SELECT turn_id FROM operation_receipts WHERE operation_id = ?",
                [operationId],
              )
            : undefined;
          const turnId = accepted?.id ?? operation?.turn_id ?? undefined;
          const result = turnId
            ? read(db.get<Span>("SELECT start, bytes FROM receipts WHERE id = ?", [turnId]))
            : undefined;
          const record =
            result?.type === "external_run_result" &&
            result.data.version === 1 &&
            result.data.turnId === turnId
              ? result.data
              : undefined;
          if (syncInputToken && accepted?.data.sessionInputToken === syncInputToken) {
            // A separate process may read the record during the writer's flush.
            // Certify only a complete, synced input for this reservation.
            fsyncSync(fd);
          }
          assertCurrent();
          return {
            accepted,
            receipt: accepted ? record : undefined,
            ...(operation ? { orphaned: { turnId, record } } : {}),
            complete: !damaged && offset === size,
          };
        });
      } finally {
        db.close();
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // Failure to prove coverage never authorizes another physical delivery.
    return { complete: false };
  }
}
