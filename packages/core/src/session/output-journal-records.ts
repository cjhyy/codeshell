/** Record-level primitives of the Session output journal: bounded lines and the hash chain. */
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import type { StreamEvent, TerminalReason } from "../types.js";
import type { SegmentedOutputFile } from "./output-journal-storage.js";

export const MAX_RECORD_BYTES = 256 * 1024;
export const MAX_EVENT_BYTES = 16 * 1024 * 1024;
export const CHUNK_BYTES = 64 * 1024;
export const SAFE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export interface Position {
  sequence: number;
  offset: number;
  hash: string;
}
export type OutputFile = number | SegmentedOutputFile;
export interface Fragment {
  id: string;
  index: number;
  total: number;
  data: string;
}
/** A real publisher identity, independent of model-run ownership. */
export interface OutputJournalProducer {
  kind: "protocol" | "host";
  id: string;
}
export interface RecordValue {
  version?: 2;
  sequence: number;
  runId?: string;
  run?: { id: string };
  producer?: OutputJournalProducer;
  event?: StreamEvent;
  fragment?: Fragment;
  previousHash: string;
}
export type OutputJournalStatus = "ok" | "unavailable" | "cursor_invalid" | "incomplete";

export class JournalError extends Error {
  constructor(
    readonly status: OutputJournalStatus,
    message: string,
  ) {
    super(message);
  }
}
/** Storage said no this time. Every other failure is a proof that did not hold. */
const RETRIABLE_WRITE_CODES = new Set([
  "EACCES",
  "EAGAIN",
  "EBUSY",
  "EDQUOT",
  "EINTR",
  "EIO",
  "ELOCKED",
  "EMFILE",
  "ENFILE",
  "ENOSPC",
  "EPERM",
  "ETIMEDOUT",
]);
export function isRetriableOutputFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    !(error instanceof JournalError) &&
    RETRIABLE_WRITE_CODES.has(String((error as NodeJS.ErrnoException).code))
  );
}
/** What a person must know when output could not be stored because no space is left. */
export const DISK_FULL_OUTPUT_MESSAGE =
  "电脑磁盘空间已满，这一轮的输出没有存完，任务已停止。请清理空间后重新打开会话。" +
  " The computer's disk is full, so this turn's output was not fully saved and the task stopped." +
  " Free some space, then reopen the conversation.";
export function isDiskFullError(error: unknown): boolean {
  const code = error instanceof Error && (error as NodeJS.ErrnoException).code;
  return code === "ENOSPC" || code === "EDQUOT";
}
/** The outcome text of a run whose output could not be recorded. */
export function outputFailureMessage(error: unknown): string {
  return isDiskFullError(error)
    ? DISK_FULL_OUTPUT_MESSAGE
    : "Session output recovery is incomplete; no further CLI request was started.";
}
export function invalid(message: string): never {
  throw new JournalError("cursor_invalid", message);
}

/** Constant-memory, bounded-record reader. It never skips malformed committed records. */
export function* lines(
  fd: OutputFile,
  start: number,
  end: number,
  maxRecordBytes = MAX_RECORD_BYTES,
  chunkBytes = CHUNK_BYTES,
): Generator<{ text: string; end: number; raw: Buffer }> {
  let offset = start;
  let pending = Buffer.alloc(0);
  while (offset < end) {
    const buffer = Buffer.alloc(Math.min(chunkBytes, end - offset));
    const n =
      typeof fd === "number"
        ? readSync(fd, buffer, 0, buffer.length, offset)
        : fd.read(buffer, 0, buffer.length, offset);
    if (!n) invalid("Output journal was truncated");
    offset += n;
    pending = Buffer.concat([pending, buffer.subarray(0, n)]);
    let newline: number;
    while ((newline = pending.indexOf(0x0a)) >= 0) {
      const record = pending.subarray(0, newline);
      if (record.length > maxRecordBytes)
        throw new JournalError("incomplete", "Output record exceeds its bound");
      // Fatal decoding prevents a split/corrupt UTF-8 record from changing its identity.
      const text = new TextDecoder("utf-8", { fatal: true }).decode(record);
      const raw = pending.subarray(0, newline + 1);
      pending = pending.subarray(newline + 1);
      yield { text, end: offset - pending.length, raw };
    }
    if (pending.length > maxRecordBytes)
      throw new JournalError("incomplete", "Output record exceeds its bound");
  }
}
export function validProducer(value: unknown): value is OutputJournalProducer {
  const producer = value as OutputJournalProducer | undefined;
  return (
    !!producer &&
    ["protocol", "host"].includes(producer.kind) &&
    typeof producer.id === "string" &&
    SAFE_ID.test(producer.id)
  );
}
export function parseRecord(
  line: { text: string; end: number },
  previous: Position,
): { value: RecordValue; position: Position } {
  const stored = JSON.parse(line.text) as RecordValue & { hash: string };
  const { hash, ...value } = stored;
  if (
    value.sequence !== previous.sequence + 1 ||
    value.previousHash !== previous.hash ||
    !(
      (value.version === undefined &&
        !value.run &&
        ((typeof value.runId === "string" && !value.producer) ||
          (value.runId === undefined && validProducer(value.producer)))) ||
      (value.version === 2 &&
        value.runId === undefined &&
        ((typeof value.run?.id === "string" && !!value.run.id && !value.producer) ||
          (!value.run && validProducer(value.producer))))
    ) ||
    !!value.event === !!value.fragment ||
    hash !== digest(JSON.stringify(value))
  )
    throw new JournalError("incomplete", "Output journal continuity failed");
  if (value.event && (typeof value.event !== "object" || typeof value.event.type !== "string"))
    throw new JournalError("incomplete", "Invalid output event");
  if (
    value.fragment &&
    (typeof value.fragment.id !== "string" ||
      !Number.isSafeInteger(value.fragment.index) ||
      !Number.isSafeInteger(value.fragment.total) ||
      value.fragment.total < 2 ||
      value.fragment.total > MAX_EVENT_BYTES / CHUNK_BYTES ||
      value.fragment.index < 0 ||
      value.fragment.index >= value.fragment.total ||
      typeof value.fragment.data !== "string" ||
      value.fragment.data.length > Math.ceil(CHUNK_BYTES / 3) * 4)
  )
    throw new JournalError("incomplete", "Invalid output fragment");
  return { value, position: { sequence: value.sequence, offset: line.end, hash } };
}
/**
 * How a run ended, going back from the newest of these records: undefined when
 * only earlier ones can tell, as its background work may have recorded any
 * amount of output since, and without a reason when it recorded no end.
 */
export function recordedEnd(
  records: ReadonlyArray<Pick<RecordValue, "runId" | "event">>,
  runId: string | undefined,
): { reason?: TerminalReason } | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const { runId: owner, event } = records[index]!;
    if (owner === undefined) continue;
    if (owner !== runId) return {};
    if (event?.type === "turn_complete") return { reason: event.reason };
  }
  return undefined;
}
