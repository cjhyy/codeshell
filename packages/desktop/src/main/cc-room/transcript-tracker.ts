import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unwatchFile,
  watchFile,
  type Stats,
} from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  encodeCwd,
  findCodexRolloutFile,
  TranscriptStreamEvents,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { RoomKind } from "@cjhyy/code-shell-host/external-rooms";
import { TranscriptCheckpointStore, type TranscriptCheckpoint } from "./transcript-checkpoints.js";
interface TranscriptTarget {
  roomId: string;
  cwd: string;
  sessionId: string;
  kind: RoomKind;
}
interface ParsedRecord {
  start: number;
  /** Absolute offset just past the record's newline (the Room source key). */
  end: number;
  value: unknown;
}
/**
 * Bytes [0, offset) of one file incarnation, proven once against the durable
 * digest. Later reads start at `offset`; the head/tail anchors are re-read to
 * catch a rewrite of the consumed prefix without hashing all of it again.
 */
interface VerifiedPrefix {
  identity: string;
  offset: number;
  /** sha256 state over [0, offset). Copied before every update. */
  hash: Hash;
  head: Buffer;
  tail: Buffer;
}
/** Bytes after a verified prefix, with each complete line parsed once. */
interface TranscriptCapture {
  base: number;
  bytes: Buffer;
  /** Absolute offset of the last complete newline. */
  complete: number;
  records: ParsedRecord[];
  identity: string;
  stamp: string;
}
interface FollowRecord extends TranscriptTarget {
  file: string;
  checkpoint: TranscriptCheckpoint;
  prefix: VerifiedPrefix;
  listener: (curr: Stats, prev: Stats) => void;
  observedStamp?: string;
  polling?: Promise<void>;
  pollAgain?: boolean;
  stream: TranscriptStreamEvents;
}
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const ANCHOR_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const ASYNC_CHUNK_BYTES = 256 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const identity = (stat: Stats) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const stamp = (stat: Stats) => `${identity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const digestOf = (prefix: VerifiedPrefix) => prefix.hash.copy().digest("hex");

interface TrackerOptions {
  checkpointDir: string;
  resolveFile?(target: TranscriptTarget): string | undefined;
  pollIntervalMs?: number;
  write(roomId: string, events: StreamEvent[]): void;
  onFailure?(roomId: string, reason: string): void;
}

/** One read-only watcher per authorized, dormant external room. */
export class RoomTranscriptTracker {
  private readonly follows = new Map<string, FollowRecord>();
  private readonly checkpoints: TranscriptCheckpointStore;
  constructor(private readonly opts: TrackerOptions) {
    this.checkpoints = new TranscriptCheckpointStore(opts.checkpointDir);
  }
  start(request: TranscriptTarget): void {
    const record = this.follows.get(request.roomId);
    if (record) {
      if (!sameTarget(record, request)) throw Error("transcript target changed");
      return this.drain(record);
    }
    const file = (this.opts.resolveFile ?? resolveTranscriptFile)(request);
    if (!file) throw new Error("external transcript is missing");
    let checkpoint = this.checkpoints.load(request.roomId);
    if (checkpoint && (!sameTarget(checkpoint, request) || checkpoint.file !== file))
      throw new Error("transcript checkpoint identity mismatch");
    if (checkpoint?.status === "failed")
      throw new Error(checkpoint.reason ?? "transcript requires recovery");

    const stream = new TranscriptStreamEvents(request.kind);
    const prefix = openTranscript(file, stream, checkpoint);
    if (!checkpoint) {
      checkpoint = {
        ...request,
        version: 1,
        file,
        identity: prefix.identity,
        offset: 0,
        digest: digestOf(prefix),
        status: "committed",
      };
      this.checkpoints.save(checkpoint);
    } else if (checkpoint.identity !== prefix.identity) {
      // openTranscript has verified the entire saved prefix, including its digest.
      checkpoint = { ...checkpoint, identity: prefix.identity };
      this.checkpoints.save(checkpoint);
    }
    const current: FollowRecord = {
      ...request,
      file,
      checkpoint,
      prefix,
      stream,
      listener: () => {
        if (this.follows.get(request.roomId) === current) void this.poll(current);
      },
    };
    this.follows.set(request.roomId, current);
    try {
      this.drain(current);
      watchFile(
        file,
        { interval: this.opts.pollIntervalMs ?? 200, persistent: false },
        current.listener,
      );
      this.drain(current);
    } catch (error) {
      this.stopRecord(current);
      throw error;
    }
  }
  endRoom(roomId: string): void {
    const record = this.follows.get(roomId);
    if (!record) return;
    try {
      this.drain(record);
    } catch {
      /* terminal hooks must still release the watcher */
    } finally {
      this.stopRecord(record);
    }
  }
  closeAll() {
    for (const roomId of this.follows.keys()) this.endRoom(roomId);
  }
  private poll(record: FollowRecord): Promise<void> {
    record.pollAgain = true;
    if (record.polling) return record.polling;
    const active = () => this.follows.get(record.roomId) === record;
    record.polling = (async () => {
      do {
        record.pollAgain = false;
        const checkpoint = record.checkpoint;
        try {
          const info = await lstat(record.file);
          if (!active()) return;
          if (record.observedStamp === stamp(info)) continue;
          const current = await readTranscriptAsync(record.file, record.prefix, active);
          if (!active()) return;
          // A repeat open or final drain may have advanced the cursor
          // while I/O yielded. Never publish against an obsolete checkpoint.
          if (record.checkpoint !== checkpoint) {
            record.pollAgain = true;
            continue;
          }
          this.drain(record, current);
        } catch (error) {
          if (!active()) return;
          if (record.checkpoint !== checkpoint) {
            record.pollAgain = true;
            continue;
          }
          this.fail(record, error, error instanceof RewrittenPrefixError);
          return;
        }
      } while (record.pollAgain && active());
    })().finally(() => {
      record.polling = undefined;
    });
    return record.polling;
  }
  private drain(record: FollowRecord, captured?: TranscriptCapture): void {
    let current: TranscriptCapture;
    try {
      if (!captured && record.observedStamp === stamp(lstatSync(record.file))) return;
      current = captured ?? readTranscriptSync(record.file, record.prefix);
    } catch (error) {
      this.fail(record, error, error instanceof RewrittenPrefixError);
      throw error;
    }
    const before = record.checkpoint;
    if (current.complete === before.offset && before.status !== "pending") {
      record.observedStamp = current.stamp;
      return;
    }

    try {
      const stream = current.records.flatMap(({ value }) => record.stream.events(value));
      this.checkpoints.save({ ...before, status: "pending" });
      if (stream.length) this.opts.write(record.roomId, stream);
      const prefix = advance(record.prefix, current);
      const committed: TranscriptCheckpoint = {
        ...before,
        status: "committed",
        offset: current.complete,
        digest: digestOf(prefix),
      };
      this.checkpoints.save(committed);
      record.checkpoint = committed;
      record.prefix = prefix;
      record.observedStamp = current.stamp;
    } catch (error) {
      // Keep the last committed offset in the durable pending checkpoint. A
      // fresh Host retries it against idempotent Room provenance, never EOF.
      this.fail(record, error, false);
      throw error;
    }
  }
  private fail(record: FollowRecord, error: unknown, permanent: boolean): void {
    if (this.follows.get(record.roomId) !== record) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    if (permanent) {
      try {
        this.checkpoints.save({
          ...record.checkpoint,
          status: "failed",
          reason: failure.message.slice(0, 1024),
        });
      } catch {
        /* preserve the original failure; stop this watcher */
      }
    }
    this.stopRecord(record);
    this.opts.onFailure?.(record.roomId, failure.message);
  }
  private stopRecord(record: FollowRecord): void {
    if (this.follows.get(record.roomId) !== record) return;
    unwatchFile(record.file, record.listener);
    this.follows.delete(record.roomId);
  }
}
function sameTarget(a: TranscriptTarget, b: TranscriptTarget): boolean {
  return (
    a.roomId === b.roomId && a.kind === b.kind && a.cwd === b.cwd && a.sessionId === b.sessionId
  );
}
function resolveTranscriptFile(target: TranscriptTarget): string | undefined {
  if (target.kind === "claude-code")
    return join(
      homedir(),
      ".claude",
      "projects",
      encodeCwd(target.cwd),
      `${target.sessionId}.jsonl`,
    );
  return findCodexRolloutFile(join(homedir(), ".codex"), target.cwd, target.sessionId);
}

function openTranscriptFile(file: string): { fd: number; before: Stats } {
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    throw new Error("external transcript is unsafe");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    // Appends between lstat and open are expected. Pin incarnation, not size.
    if (!before.isFile() || before.nlink !== 1 || identity(before) !== identity(info))
      throw new Error("external transcript incarnation changed while opening");
    if (before.size > MAX_TRANSCRIPT_BYTES) throw new Error("external transcript exceeds 64 MiB");
    return { fd, before };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
/** Growth after the captured size is harmless; anything else is not. */
function assertStillCaptured(before: Stats, after: Stats, path: Stats): void {
  if (
    !path.isFile() ||
    path.isSymbolicLink() ||
    after.nlink !== 1 ||
    path.nlink !== 1 ||
    identity(after) !== identity(before) ||
    identity(path) !== identity(before) ||
    after.size < before.size ||
    path.size < before.size
  )
    throw new Error("external transcript incarnation changed or shrank while reading");
}
function assertPrefixPosition(before: Stats, prefix: { identity: string; offset: number }): void {
  if (identity(before) !== prefix.identity)
    throw new Error("external transcript file incarnation changed; recovery is required");
  if (before.size < prefix.offset)
    throw new Error("external transcript shrank; recovery is required");
}
function readExact(fd: number, position: number, length: number, into?: Buffer): Buffer {
  const bytes = into ? into.subarray(0, length) : Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, bytes, offset, length - offset, position + offset);
    if (!count) throw new Error("external transcript was truncated while reading");
    offset += count;
  }
  return bytes;
}
async function readExactAsync(
  handle: FileHandle,
  position: number,
  length: number,
  active: () => boolean,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    if (!active()) throw new Error("transcript follower was closed");
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      Math.min(ASYNC_CHUNK_BYTES, length - offset),
      position + offset,
    );
    if (!bytesRead) throw new Error("external transcript was truncated while reading");
    offset += bytesRead;
  }
  return bytes;
}
class RewrittenPrefixError extends Error {}
const rewritten = () =>
  new RewrittenPrefixError("external transcript prefix was rewritten; recovery is required");

/** Read only what follows a verified prefix (plus its two anchors). */
function readTranscriptSync(file: string, prefix: VerifiedPrefix): TranscriptCapture {
  const { fd, before } = openTranscriptFile(file);
  try {
    assertPrefixPosition(before, prefix);
    if (
      !readExact(fd, 0, prefix.head.length).equals(prefix.head) ||
      !readExact(fd, prefix.offset - prefix.tail.length, prefix.tail.length).equals(prefix.tail)
    )
      throw rewritten();
    const bytes = readExact(fd, prefix.offset, before.size - prefix.offset);
    const complete = prefix.offset + bytes.lastIndexOf(0x0a) + 1;
    // Re-read the captured complete lines: changing one while reading is not an append.
    const captured = bytes.subarray(0, complete - prefix.offset);
    if (!readExact(fd, prefix.offset, captured.length).equals(captured))
      throw new Error("external transcript captured prefix was rewritten while reading");
    assertStillCaptured(before, fstatSync(fd), lstatSync(file));
    return captureOf(prefix.offset, bytes, complete, before);
  } finally {
    closeSync(fd);
  }
}

/** The same incremental proof, yielding between bounded reads for live polling. */
async function readTranscriptAsync(
  file: string,
  prefix: VerifiedPrefix,
  active: () => boolean,
): Promise<TranscriptCapture> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    throw new Error("external transcript is unsafe");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || identity(before) !== identity(info))
      throw new Error("external transcript incarnation changed while opening");
    if (before.size > MAX_TRANSCRIPT_BYTES) throw new Error("external transcript exceeds 64 MiB");
    assertPrefixPosition(before, prefix);
    const head = await readExactAsync(handle, 0, prefix.head.length, active);
    const tail = await readExactAsync(
      handle,
      prefix.offset - prefix.tail.length,
      prefix.tail.length,
      active,
    );
    if (!head.equals(prefix.head) || !tail.equals(prefix.tail)) throw rewritten();
    const bytes = await readExactAsync(handle, prefix.offset, before.size - prefix.offset, active);
    const complete = prefix.offset + bytes.lastIndexOf(0x0a) + 1;
    const captured = bytes.subarray(0, complete - prefix.offset);
    const verified = await readExactAsync(handle, prefix.offset, captured.length, active);
    if (!verified.equals(captured))
      throw new Error("external transcript captured prefix was rewritten while reading");
    assertStillCaptured(before, await handle.stat(), await lstat(file));
    if (!active()) throw new Error("transcript follower was closed");
    return captureOf(prefix.offset, bytes, complete, before);
  } finally {
    await handle.close();
  }
}
function captureOf(base: number, bytes: Buffer, complete: number, before: Stats) {
  if (bytes.length - (complete - base) > MAX_LINE_BYTES)
    throw new Error("external transcript partial line exceeds 4 MiB");
  const records: ParsedRecord[] = [];
  let start = 0;
  while (start < complete - base) {
    const end = bytes.indexOf(0x0a, start);
    if (end - start > MAX_LINE_BYTES) throw new Error("external transcript line exceeds 4 MiB");
    const line = decoder.decode(bytes.subarray(start, end));
    if (line.trim()) {
      const value: unknown = JSON.parse(line);
      validateRecord(value);
      records.push({ start: base + start, end: base + end + 1, value });
    }
    start = end + 1;
  }
  return {
    base,
    bytes,
    complete,
    records,
    identity: identity(before),
    stamp: stamp(before),
  } satisfies TranscriptCapture;
}
function validateRecord(record: unknown): void {
  const value = record as any;
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.type !== "string")
    throw new Error("external transcript contains an invalid record");
  if (
    (value.type === "assistant" || value.type === "user") &&
    (!value.message ||
      typeof value.message !== "object" ||
      (typeof value.message.content !== "string" && !Array.isArray(value.message.content)))
  ) {
    throw new Error("external transcript contains an invalid message record");
  }
  if (
    (value.type === "response_item" || value.type === "event_msg") &&
    (!value.payload || typeof value.payload !== "object" || typeof value.payload.type !== "string")
  ) {
    throw new Error("external transcript contains an invalid payload record");
  }
}
function copyOverlap(target: Buffer, targetStart: number, chunk: Buffer, position: number): void {
  const from = Math.max(targetStart, position);
  const to = Math.min(targetStart + target.length, position + chunk.length);
  if (from < to) chunk.copy(target, from - targetStart, from - position, to - position);
}

// Rebuild parser state (Claude block indices and pending tools) while
// verifying the consumed prefix. Only the uncommitted suffix is journaled.
function openTranscript(
  file: string,
  stream: TranscriptStreamEvents,
  checkpoint?: TranscriptCheckpoint,
): VerifiedPrefix {
  const { fd, before } = openTranscriptFile(file);
  try {
    if (checkpoint) {
      // Device numbers can change after a remount. Only on cold open, with
      // the same file number, creation time and a nonempty prefix to verify,
      // allow the device alone to change. A live follower remains strict.
      const [dev, ino, birth, extra] = checkpoint.identity.split(":");
      const remounted =
        checkpoint.offset > 0 &&
        extra === undefined &&
        /^\d+$/.test(dev ?? "") &&
        before.ino > 0 &&
        before.birthtimeMs > 0 &&
        ino === String(before.ino) &&
        birth === String(before.birthtimeMs);
      if (!remounted) assertPrefixPosition(before, checkpoint);
      else if (before.size < checkpoint.offset)
        throw new Error("external transcript shrank; recovery is required");
    }
    const target = checkpoint?.offset ?? 0;
    const hash = createHash("sha256");
    const head = Buffer.allocUnsafe(Math.min(ANCHOR_BYTES, target));
    const tail = Buffer.allocUnsafe(Math.min(ANCHOR_BYTES, target));

    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, target)));
    let carry: Buffer[] = [];
    let carryBytes = 0;
    const line = (bytes: Buffer) => {
      if (bytes.length > MAX_LINE_BYTES) throw new Error("external transcript line exceeds 4 MiB");
      const text = decoder.decode(bytes);
      if (!text.trim()) return;
      const value = JSON.parse(text);
      validateRecord(value);
      stream.events(value);
    };
    for (let position = 0; position < target; ) {
      const data = readExact(fd, position, Math.min(chunk.length, target - position), chunk);
      hash.update(data);
      copyOverlap(head, 0, data, position);
      copyOverlap(tail, target - tail.length, data, position);
      {
        let from = 0;
        for (;;) {
          const newline = data.indexOf(0x0a, from);
          if (newline < 0) break;
          const piece = data.subarray(from, newline);
          line(carry.length ? Buffer.concat([...carry, piece]) : piece);
          carry = [];
          carryBytes = 0;
          from = newline + 1;
        }
        if (from < data.length) {
          carry.push(Buffer.from(data.subarray(from)));
          carryBytes += data.length - from;
          if (carryBytes > MAX_LINE_BYTES)
            throw new Error("external transcript line exceeds 4 MiB");
        }
      }
      position += data.length;
    }
    if (checkpoint && hash.copy().digest("hex") !== checkpoint.digest) throw rewritten();
    assertStillCaptured(before, fstatSync(fd), lstatSync(file));
    return { identity: identity(before), offset: target, head, tail, hash };
  } finally {
    closeSync(fd);
  }
}
function advance(prefix: VerifiedPrefix, capture: TranscriptCapture): VerifiedPrefix {
  const added = capture.bytes.subarray(0, capture.complete - capture.base);
  if (!added.length) return prefix;
  const hash = prefix.hash.copy();
  hash.update(added);
  const offset = capture.complete;
  const head =
    prefix.head.length >= ANCHOR_BYTES
      ? prefix.head
      : Buffer.concat([prefix.head, added.subarray(0, ANCHOR_BYTES - prefix.head.length)]);
  const keep = Math.min(ANCHOR_BYTES, offset);
  const tail =
    added.length >= keep
      ? Buffer.from(added.subarray(added.length - keep))
      : Buffer.concat([prefix.tail.subarray(prefix.tail.length - (keep - added.length)), added]);
  return { identity: prefix.identity, offset, hash, head, tail };
}
