import { createHash, randomUUID, type Hash } from "node:crypto";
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
  applyHistoryToolResult,
  claudeHistoryMessage,
  claudeTranscriptEvents,
  codexHistoryMessage,
  codexTranscriptEvents,
  encodeCwd,
  findCodexRolloutFile,
  TranscriptStreamEvents,
  type HistoryMessage,
  type SessionTailEvent,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type { CcTranscriptSnapshot, StreamEvent } from "@cjhyy/code-shell-core";
import type { RoomKind, RoomManager, RoomMessage } from "@cjhyy/code-shell-host/external-rooms";
import { TranscriptCheckpointStore, type TranscriptCheckpoint } from "./transcript-checkpoints.js";

/** Host composition stays with the follower; Electron window custody stays in Main. */
export function createRoomTranscriptSubscriptions(options: {
  roomManager: Pick<
    RoomManager,
    | "hasTranscriptHistory"
    | "beginTranscriptFollow"
    | "endTranscriptFollow"
    | "latestSeq"
    | "getTranscriptActivity"
    | "ingestTranscriptMessages"
  >;
  checkpointDir: string;
  broadcast(event: { type: "room.recovery"; roomId: string; message: string }): void;
  /** The room Session's journal for what the CLI's own transcript shows. */
  journal?(roomId: string): { write(events: readonly StreamEvent[]): void } | undefined;
}): TranscriptSubscriptionManager {
  const { roomManager, checkpointDir, broadcast, journal } = options;
  return new TranscriptSubscriptionManager({
    checkpointDir,
    hasTranscriptHistory: (roomId) => roomManager.hasTranscriptHistory(roomId),
    onStart: (roomId) => roomManager.beginTranscriptFollow(roomId),
    onStop: (roomId) => roomManager.endTranscriptFollow(roomId),
    roomCursor: (roomId) => roomManager.latestSeq(roomId),
    roomActivity: (target, throughSeq) =>
      roomManager.getTranscriptActivity(target.roomId, target.sessionId, throughSeq),
    onMessages: (roomId, messages, events) => {
      // While the room's driver runs a turn, the driver journals that output.
      if (roomManager.ingestTranscriptMessages(roomId, messages) && events.length)
        journal?.(roomId)?.write(events);
    },
    onFailure: (roomId, message) => {
      broadcast({ type: "room.recovery", roomId, message });
    },
  });
}

interface TranscriptTarget {
  roomId: string;
  cwd: string;
  sessionId: string;
  kind: RoomKind;
}
export interface TranscriptSubscribeRequest extends TranscriptTarget {
  subscriberId: string;
  limit: number;
}
export interface TranscriptSubscriptionSnapshot extends CcTranscriptSnapshot {
  messages: HistoryMessage[];
  /** Index of messages[0] in the full transcript parse (earlier-page cursor). */
  startIndex: number;
  /** Room-local boundary; never a native Session or Run cursor. */
  roomCursor: number;
}
type RoomMessageInput = Omit<RoomMessage, "seq" | "ts">;
export interface TranscriptSubscriptionOptions {
  onStart(roomId: string): void;
  onStop(roomId: string): void;
  roomCursor(roomId: string): number;
  roomActivity?(target: TranscriptTarget, throughSeq: number): CcTranscriptSnapshot["roomActivity"];
  /** `events` are the same records as stream events with the CLI's own ids. */
  onMessages(roomId: string, messages: RoomMessageInput[], events: StreamEvent[]): void;
  /** Production supplies owned Host state; tests may deliberately use RAM only. */
  checkpointDir?: string;
  hasTranscriptHistory?(roomId: string): boolean;
  onFailure?(roomId: string, message: string): void;
  resolveFile?: (target: TranscriptTarget) => string | undefined;
  pollIntervalMs?: number;
}
type History = { messages: HistoryMessage[]; totalCount: number };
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
  subscribers: Set<string>;
  listener: (curr: Stats, prev: Stats) => void;
  observedStamp?: string;
  polling?: Promise<void>;
  pollAgain?: boolean;
  history: History;
  stream: TranscriptStreamEvents;
}
/** A stopped follower's proven position, reused by the next open in this Host. */
interface RetainedFollow extends TranscriptTarget {
  file: string;
  checkpoint: TranscriptCheckpoint;
  prefix: VerifiedPrefix;
  history: History;
  stream: TranscriptStreamEvents;
}
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const ANCHOR_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const ASYNC_CHUNK_BYTES = 256 * 1024;
const HISTORY_RING = 500;
const MAX_RETAINED_FOLLOWS = 8;
const decoder = new TextDecoder("utf-8", { fatal: true });
const identity = (stat: Stats) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const stamp = (stat: Stats) => `${identity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const digestOf = (prefix: VerifiedPrefix) => prefix.hash.copy().digest("hex");

/** Shared observer of actual external CLI files, with crash-retry provenance. */
export class TranscriptSubscriptionManager {
  private readonly follows = new Map<string, FollowRecord>();
  private readonly retained = new Map<string, RetainedFollow>();
  private readonly roomBySubscriber = new Map<string, string>();
  private readonly failures = new Map<string, Error>();
  private readonly checkpoints?: TranscriptCheckpointStore;
  private readonly resolveFile: (target: TranscriptTarget) => string | undefined;
  private readonly pollIntervalMs: number;
  constructor(private readonly opts: TranscriptSubscriptionOptions) {
    this.resolveFile = opts.resolveFile ?? resolveTranscriptFile;
    this.pollIntervalMs = opts.pollIntervalMs ?? 200;
    if (opts.checkpointDir) this.checkpoints = new TranscriptCheckpointStore(opts.checkpointDir);
  }
  subscribe(request: TranscriptSubscribeRequest): TranscriptSubscriptionSnapshot {
    if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 500)
      throw new Error("invalid transcript history limit");
    const prior = this.follows.get(request.roomId);
    if (prior && !sameTarget(prior, request))
      throw new Error("transcript identity does not match the followed room");
    // A repeat subscription from the only viewer must not stop/rebaseline its
    // live follower before draining the bytes appended since the previous poll.
    if (this.roomBySubscriber.get(request.subscriberId) !== request.roomId)
      this.unsubscribeSubscriber(request.subscriberId);
    const failed = this.failures.get(request.roomId);
    if (failed) throw failed;
    let record = this.follows.get(request.roomId);
    if (record) {
      this.drain(record);
      const snapshot = this.snapshot(record, request.limit);
      record.subscribers.add(request.subscriberId);
      this.roomBySubscriber.set(request.subscriberId, request.roomId);
      return snapshot;
    }
    const file = this.resolveFile(request);
    if (!file) throw new Error("external transcript is missing");
    let checkpoint = this.checkpoints?.load(request.roomId);
    if (checkpoint && (!sameTarget(checkpoint, request) || checkpoint.file !== file))
      throw new Error("transcript checkpoint identity mismatch");
    if (checkpoint?.status === "failed")
      throw new Error(checkpoint.reason ?? "transcript requires recovery");
    if (!checkpoint && this.opts.hasTranscriptHistory?.(request.roomId))
      throw new Error("transcript checkpoint is missing; recovery is required");
    const kept = this.takeRetained(request, file, checkpoint);
    const stream = kept?.stream ?? new TranscriptStreamEvents(request.kind);
    let opened: { prefix: VerifiedPrefix; history: History };
    try {
      opened = kept ?? openTranscript(file, request.kind, request.limit, checkpoint);
    } catch (error) {
      if (checkpoint) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.failures.set(request.roomId, failure);
        this.checkpoints?.save({
          ...checkpoint,
          status: "failed",
          reason: failure.message.slice(0, 1024),
        });
        this.opts.onFailure?.(request.roomId, failure.message);
      }
      throw error;
    }
    if (checkpoint) {
      if (this.opts.roomCursor(request.roomId) < checkpoint.roomCursor)
        throw new Error("room history is behind its transcript checkpoint");
      if (checkpoint.historyCount === undefined && checkpoint.status === "committed") {
        // Older checkpoints lack the count that lets the next cold open read only the tail.
        checkpoint = { ...checkpoint, historyCount: opened.history.totalCount };
        this.checkpoints?.save(checkpoint);
      }
    } else {
      // A fresh baseline starts at the current newline; earlier output is history only.
      if (kept) {
        try {
          const current = readTranscriptSync(file, kept.prefix);
          opened = {
            prefix: advance(kept.prefix, current),
            history: foldHistory(kept.history, current.records, request.kind),
          };
          // Records skipped into the baseline still number later Claude blocks.
          for (const { value } of current.records) stream.events(value);
        } catch {
          opened = openTranscript(file, request.kind, request.limit);
        }
      }
      checkpoint = {
        version: 1,
        roomId: request.roomId,
        cwd: request.cwd,
        sessionId: request.sessionId,
        kind: request.kind,
        file,
        identity: opened.prefix.identity,
        sourceId: randomUUID(),
        offset: opened.prefix.offset,
        digest: digestOf(opened.prefix),
        roomCursor: this.opts.roomCursor(request.roomId),
        status: "committed",
        historyCount: opened.history.totalCount,
      };
      this.checkpoints?.save(checkpoint);
    }
    const listener = (_curr: Stats, _prev: Stats) => {
      const active = this.follows.get(request.roomId);
      if (!active) return;
      void this.poll(active);
    };
    record = {
      ...request,
      file,
      checkpoint,
      prefix: opened.prefix,
      subscribers: new Set([request.subscriberId]),
      listener,
      history: opened.history,
      stream,
    };
    this.opts.onStart(request.roomId);
    this.follows.set(request.roomId, record);
    this.roomBySubscriber.set(request.subscriberId, request.roomId);
    try {
      // A pending checkpoint replays from its previous committed newline, and
      // output appended while nobody followed is read from the same offset.
      // Room persistence deduplicates the actual incarnation/line/event coordinates.
      this.drain(record);
      const snapshot = this.snapshot(record, request.limit);
      watchFile(file, { interval: this.pollIntervalMs, persistent: false }, listener);
      this.drain(record);
      return snapshot;
    } catch (error) {
      this.stopRecord(record);
      throw error;
    }
  }
  private snapshot(record: FollowRecord, limit: number): TranscriptSubscriptionSnapshot {
    const roomCursor = this.opts.roomCursor(record.roomId);
    const roomActivity = this.opts.roomActivity?.(record, roomCursor);
    return {
      active: true,
      ...recentSnapshot(record.history, limit),
      roomCursor,
      ...(roomActivity?.length ? { roomActivity } : {}),
    };
  }
  unsubscribe(subscriberId: string, roomId: string): void {
    if (this.roomBySubscriber.get(subscriberId) === roomId)
      this.unsubscribeSubscriber(subscriberId);
  }
  unsubscribeSubscriber(subscriberId: string): void {
    const roomId = this.roomBySubscriber.get(subscriberId);
    if (!roomId) return;
    this.roomBySubscriber.delete(subscriberId);
    const record = this.follows.get(roomId);
    if (!record) return;
    record.subscribers.delete(subscriberId);
    if (!record.subscribers.size) {
      // Do not lose the final append in the unsubscribe -> next subscribe gap.
      try {
        this.drain(record);
      } catch {
        /* onFailure already surfaced the barrier */
      } finally {
        this.stopRecord(record);
      }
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
  closeAll(): void {
    for (const record of [...this.follows.values()]) {
      try {
        this.drain(record);
      } catch {
        /* onFailure reports the durable barrier */
      }
      this.stopRecord(record);
    }
    this.retained.clear();
  }
  /** Reuse a stopped follower only when it is exactly the durable position. */
  private takeRetained(
    request: TranscriptTarget,
    file: string,
    checkpoint: TranscriptCheckpoint | undefined,
  ): { prefix: VerifiedPrefix; history: History; stream: TranscriptStreamEvents } | undefined {
    const kept = this.retained.get(request.roomId);
    if (!kept) return undefined;
    this.retained.delete(request.roomId);
    if (!sameTarget(kept, request) || kept.file !== file) return undefined;
    if (
      checkpoint &&
      (checkpoint.sourceId !== kept.checkpoint.sourceId ||
        checkpoint.identity !== kept.prefix.identity ||
        checkpoint.offset !== kept.prefix.offset ||
        checkpoint.digest !== kept.checkpoint.digest)
    )
      return undefined;
    return { prefix: kept.prefix, history: kept.history, stream: kept.stream };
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
          // A repeat subscription or final drain may have advanced the cursor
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
          this.fail(record, error, true);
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
      this.fail(record, error, true);
      throw error;
    }
    const before = record.checkpoint;
    if (current.complete === before.offset && before.status !== "pending") {
      record.observedStamp = current.stamp;
      return;
    }
    const messages: RoomMessageInput[] = [];
    const stream: StreamEvent[] = [];
    try {
      for (const { end, value } of current.records) {
        stream.push(...record.stream.events(value));
        const events =
          record.kind === "codex" ? codexTranscriptEvents(value) : claudeTranscriptEvents(value);
        messages.push(
          ...events.map((event, index) => ({
            ...tailEventToRoomMessage(event),
            transcriptSource: `${before.sourceId}:${end}:${index}`,
          })),
        );
        if (messages.length > 10_000)
          throw new Error("external transcript catchup exceeds 10,000 normalized events");
      }
    } catch (error) {
      this.fail(record, error, true);
      throw error;
    }
    try {
      this.checkpoints?.save({ ...before, status: "pending" });
      if (messages.length || stream.length) this.opts.onMessages(record.roomId, messages, stream);
      const prefix = advance(record.prefix, current);
      const history = foldHistory(record.history, current.records, record.kind);
      const committed: TranscriptCheckpoint = {
        ...before,
        status: "committed",
        offset: current.complete,
        digest: digestOf(prefix),
        roomCursor: this.opts.roomCursor(record.roomId),
        historyCount: history.totalCount,
      };
      this.checkpoints?.save(committed);
      record.checkpoint = committed;
      record.prefix = prefix;
      record.history = history;
      record.observedStamp = current.stamp;
    } catch (error) {
      // Keep the last committed offset in the durable pending checkpoint. A
      // fresh Host retries it against idempotent Room provenance, never EOF.
      this.fail(record, error, false);
      throw error;
    }
  }
  private fail(record: FollowRecord, error: unknown, permanent: boolean): void {
    if (this.failures.has(record.roomId)) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    this.failures.set(record.roomId, failure);
    this.retained.delete(record.roomId);
    if (permanent) {
      try {
        this.checkpoints?.save({
          ...record.checkpoint,
          status: "failed",
          reason: failure.message.slice(0, 1024),
        });
      } catch {
        /* preserve the original failure; subscribers still see a barrier */
      }
    }
    this.stopRecord(record);
    this.opts.onFailure?.(record.roomId, failure.message);
  }
  private stopRecord(record: FollowRecord): void {
    if (this.follows.get(record.roomId) !== record) return;
    unwatchFile(record.file, record.listener);
    this.follows.delete(record.roomId);
    for (const subscriberId of record.subscribers)
      if (this.roomBySubscriber.get(subscriberId) === record.roomId)
        this.roomBySubscriber.delete(subscriberId);
    if (!this.failures.has(record.roomId)) {
      this.retained.delete(record.roomId);
      this.retained.set(record.roomId, {
        roomId: record.roomId,
        cwd: record.cwd,
        sessionId: record.sessionId,
        kind: record.kind,
        file: record.file,
        checkpoint: record.checkpoint,
        prefix: record.prefix,
        history: record.history,
        stream: record.stream,
      });
      for (const roomId of this.retained.keys()) {
        if (this.retained.size <= MAX_RETAINED_FOLLOWS) break;
        this.retained.delete(roomId);
      }
    }
    this.opts.onStop(record.roomId);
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
const rewritten = () => new Error("external transcript prefix was rewritten; recovery is required");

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
/** Older consumed lines were validated when committed; history tolerates noise. */
function parseTolerant(bytes: Buffer): unknown {
  try {
    const line = decoder.decode(bytes);
    return line.trim() ? JSON.parse(line) : undefined;
  } catch {
    return undefined;
  }
}

/** Absolute offset just past the final newline; the partial writer tail is excluded. */
function lastNewline(fd: number, size: number): number {
  let end = size;
  while (end > 0 && size - end <= MAX_LINE_BYTES) {
    const start = Math.max(0, end - ANCHOR_BYTES);
    const newline = readExact(fd, start, end - start).lastIndexOf(0x0a);
    if (newline >= 0) {
      const complete = start + newline + 1;
      if (size - complete > MAX_LINE_BYTES)
        throw new Error("external transcript partial line exceeds 4 MiB");
      return complete;
    }
    end = start;
  }
  if (size > MAX_LINE_BYTES) throw new Error("external transcript partial line exceeds 4 MiB");
  return 0;
}

/**
 * The newest lines before `end` holding at least `limit` history messages,
 * read backwards in growing blocks. A Codex window starts at a text message,
 * because a tool-only line merges into whichever assistant turn precedes it.
 */
function scanWindow(
  fd: number,
  end: number,
  limit: number,
  kind: RoomKind,
): { start: number; bytes: Buffer; records: ParsedRecord[] } {
  let size = Math.min(end, READ_CHUNK_BYTES);
  for (;;) {
    const from = end - size;
    const bytes = readExact(fd, from, size);
    const first = from > 0 ? bytes.indexOf(0x0a) + 1 : 0;
    const records: ParsedRecord[] = [];
    if (from === 0 || first > 0) {
      let start = first;
      while (start < bytes.length) {
        const newline = bytes.indexOf(0x0a, start);
        const value = parseTolerant(bytes.subarray(start, newline));
        if (value !== undefined)
          records.push({ start: from + start, end: from + newline + 1, value });
        start = newline + 1;
      }
    }
    let count = 0;
    for (let index = records.length - 1; index >= 0; index--) {
      const message = historyMessage(kind, records[index].value);
      // Codex text messages always start a message; tool-only lines may merge.
      if (!message || (kind === "codex" && !message.text)) continue;
      if (++count >= limit) {
        const start = records[index].start;
        return { start, bytes: bytes.subarray(start - from), records: records.slice(index) };
      }
    }
    if (from === 0) return { start: 0, bytes, records };
    size = Math.min(end, size * 4);
  }
}
/** Copy the part of `chunk` (at absolute `position`) that falls inside `target`. */
function copyOverlap(target: Buffer, targetStart: number, chunk: Buffer, position: number): void {
  const from = Math.max(targetStart, position);
  const to = Math.min(targetStart + target.length, position + chunk.length);
  if (from < to) chunk.copy(target, from - targetStart, from - position, to - position);
}
function overlapEquals(window: Buffer, windowStart: number, chunk: Buffer, position: number) {
  const from = Math.max(windowStart, position);
  const to = Math.min(windowStart + window.length, position + chunk.length);
  return (
    from >= to ||
    window
      .subarray(from - windowStart, to - windowStart)
      .equals(chunk.subarray(from - position, to - position))
  );
}

/**
 * Prove [0, target) against the durable digest in one bounded forward pass and
 * build the opening history. With a stored history count only the newest lines
 * are parsed (each once); otherwise the same pass parses every line once.
 */
function openTranscript(
  file: string,
  kind: RoomKind,
  limit: number,
  checkpoint?: TranscriptCheckpoint,
  countOnly = checkpoint?.historyCount !== undefined,
): { prefix: VerifiedPrefix; history: History } {
  const { fd, before } = openTranscriptFile(file);
  try {
    let target: number;
    if (checkpoint) {
      assertPrefixPosition(before, checkpoint);
      target = checkpoint.offset;
    } else target = lastNewline(fd, before.size);
    const window = countOnly ? scanWindow(fd, target, limit, kind) : undefined;
    // Without a checkpoint every line becomes the baseline and is validated
    // like any committed line; a legacy checkpoint's prefix was validated before.
    const strict = !checkpoint;
    const hash = createHash("sha256");
    const head = Buffer.allocUnsafe(Math.min(ANCHOR_BYTES, target));
    const tail = Buffer.allocUnsafe(Math.min(ANCHOR_BYTES, target));
    const fold = { messages: [] as HistoryMessage[], totalCount: 0 };
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, target)));
    let carry: Buffer[] = [];
    let carryBytes = 0;
    const line = (bytes: Buffer) => {
      if (strict && bytes.length > MAX_LINE_BYTES)
        throw new Error("external transcript line exceeds 4 MiB");
      let value: unknown;
      if (strict) {
        const text = decoder.decode(bytes);
        if (!text.trim()) return;
        value = JSON.parse(text);
        validateRecord(value);
      } else value = parseTolerant(bytes);
      if (value !== undefined) appendHistoryRecord(fold, value, kind);
    };
    for (let position = 0; position < target; ) {
      const data = readExact(fd, position, Math.min(chunk.length, target - position), chunk);
      hash.update(data);
      copyOverlap(head, 0, data, position);
      copyOverlap(tail, target - tail.length, data, position);
      if (window) {
        if (!overlapEquals(window.bytes, window.start, data, position))
          throw new Error("external transcript captured prefix was rewritten while reading");
      } else {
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
          if (strict && carryBytes > MAX_LINE_BYTES)
            throw new Error("external transcript line exceeds 4 MiB");
        }
      }
      position += data.length;
    }
    if (checkpoint && hash.copy().digest("hex") !== checkpoint.digest) throw rewritten();
    assertStillCaptured(before, fstatSync(fd), lstatSync(file));
    const prefix: VerifiedPrefix = { identity: identity(before), offset: target, hash, head, tail };
    if (!window) return { prefix, history: fold };
    const recent = foldHistory({ messages: [], totalCount: 0 }, window.records, kind);
    const stored = checkpoint!.historyCount!;
    // A count that cannot hold this window (or a whole-file window that
    // disagrees) is not trusted: parse the prefix once instead.
    if (recent.totalCount > stored || (window.start === 0 && recent.totalCount !== stored))
      return openTranscript(file, kind, limit, checkpoint, false);
    return { prefix, history: { messages: recent.messages, totalCount: stored } };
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
function historyMessage(kind: RoomKind, value: unknown): HistoryMessage | undefined {
  return kind === "codex" ? codexHistoryMessage(value) : claudeHistoryMessage(value);
}
function foldHistory(
  previous: History,
  records: Iterable<{ value: unknown }>,
  kind: RoomKind,
): History {
  const next = { messages: previous.messages.slice(), totalCount: previous.totalCount };
  for (const { value } of records) appendHistoryRecord(next, value, kind);
  return next;
}
/** Fold one parsed line into an owned bounded ring (the per-line full-parse semantics). */
function appendHistoryRecord(history: History, value: unknown, kind: RoomKind): void {
  const { messages } = history;
  // Lines are folded one at a time, so a Claude tool_result is paired here
  // with its earlier tool_use; unpaired calls stay open (e.g. a question
  // still waiting in the terminal).
  if (kind !== "codex") {
    for (const event of claudeTranscriptEvents(value))
      if (event.type === "tool_result") applyHistoryToolResult(messages, event);
  }
  const message = historyMessage(kind, value);
  if (!message) return;
  const last = messages.at(-1);
  // The maintained Codex parser emits a tool-only assistant for a single
  // function line; preserve its cross-line grouping in this bounded ring.
  if (
    kind === "codex" &&
    message.role === "assistant" &&
    !message.text &&
    message.tools?.length &&
    last?.role === "assistant"
  ) {
    const tools = [...(last.tools ?? []), ...message.tools];
    if (tools.length > 10_000)
      throw new Error("external transcript snapshot tool count exceeds limit");
    messages[messages.length - 1] = { ...last, tools };
  } else {
    messages.push(message);
    history.totalCount++;
    if (messages.length > HISTORY_RING) messages.shift();
  }
}
function recentSnapshot(history: History, limit: number) {
  const messages = history.messages.slice(-limit);
  return {
    messages,
    totalCount: history.totalCount,
    hasMore: history.totalCount > messages.length,
    startIndex: history.totalCount - messages.length,
  };
}

function tailEventToRoomMessage(event: SessionTailEvent): RoomMessageInput {
  switch (event.type) {
    case "user":
      return { from: "user", type: "text", text: event.text };
    case "assistant":
      return { from: "agent", type: "text", text: event.text };
    case "tool":
      return {
        from: "agent",
        type: "tool",
        tool: event.name,
        summary: event.summary,
        toolId: event.id,
        args: event.args,
      };
    case "tool_result":
      return {
        from: "agent",
        type: "tool_result",
        summary: event.result,
        isError: event.isError,
        toolId: event.id,
      };
    case "turn_end":
      return { from: "agent", type: "turn_end", reason: event.reason };
  }
}
