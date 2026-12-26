/** Session-owned output, persisted before publication. Transport epochs never enter this log. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { StreamEvent, TerminalReason, TranscriptEvent } from "../types.js";
import { lockSyncWithBoundedRetry } from "../utils/lockfile.js";
import {
  acknowledgeOutputCoverageAnchor,
  outputCoverageIncarnation,
} from "./output-coverage-state.js";
import { neverPublishedOutput } from "./output-journal-creation.js";
import { repairUncommittedOutputTail, wasOutputTailCutAfter } from "./output-journal-repair.js";
import {
  admitPersistentPublishedOutputHead,
  initializePublishedOutputHead,
  outputJournalHeadName,
  readPublishedOutputHead,
  unadmittedOutputSequence,
  updatePublishedOutputHead,
  type PublishedOutputHead,
} from "./output-journal-head.js";
import {
  admitPersistentOutputStorage,
  commitOutputArchive,
  initializeOutputStorage,
  isOutputStorageBarrier,
  pendingOutputArchive,
  releaseOutputResources,
  rotateOutputStorage,
  OutputAppendFiles,
  SegmentedOutputFile,
  shouldSegmentOutput,
  type OutputStoragePin,
  type SealedOutputRange,
} from "./output-journal-storage.js";
import {
  appendHistoryArchive,
  applyHistoryArchiveOps,
  HistoryArchiveError,
  readHistoryArchive,
  type ArchivedFoldOp,
  type HistoryArchiveBatch,
  type HistoryArchiveProgress,
  type HistoryArchiveReplay,
} from "./output-history-archive.js";
import { createFoldState, serializeFoldState } from "./item-fold/index.js";
import { createOutputJournalBinding, type OutputJournalBinding } from "./output-journal-binding.js";
import { capturePersistentFileIdentity } from "./persistent-file-identity.js";
import { hasHistoricalOutputGap } from "./output-history-gap.js";
import { outputEventForJournal, restoreOutputUserMessages } from "./output-history-events.js";
import { isStagedFile, replaceFileAtomically } from "../utils/file-mutex.js";
import { stampOutputDescriptor, stampOutputFileStats } from "./output-journal-file-stamp.js";
import {
  CHUNK_BYTES,
  JournalError,
  MAX_EVENT_BYTES,
  digest,
  invalid,
  isRetriableOutputFailure,
  lines,
  parseRecord,
  recordedEnd,
  validProducer,
  type Fragment,
  type OutputFile,
  type OutputJournalProducer,
  type OutputJournalStatus,
  type Position,
  type RecordValue,
} from "./output-journal-records.js";

import {
  LEGACY_BASE_MAX_BYTES,
  metadataStamp,
  openRegular,
  readHeader,
  sessionLocation,
  type Header,
} from "./output-journal-location.js";

export type { OutputJournalProducer };
// The Host history index reads through these; none of them takes a lock or writes.
export {
  readPublishedOutputStream,
  type OutputStreamEvent,
  type OutputStreamIdentity,
  type OutputStreamOptions,
  type OutputStreamPosition,
  type OutputStreamRead,
} from "./output-journal-stream.js";
export { foldHistoryEvent, type HistoryAttachmentRef } from "./output-history-attachments.js";
export { applyHistoryArchiveOps, type ArchivedFoldOp, type HistoryArchiveBatch };

const MAX_JOURNAL_BYTES = 128 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_PAGE_FRAMES = 512;
const MAX_REQUESTED_PAGE_FRAMES = 2048;
// A frozen transcript base has its own budget; transport pages/cutover stay small.
const LEGACY_BASE_MAX_EVENTS = 262144;

interface Checkpoint extends Position {
  committed: boolean;
}
interface VerifiedFile {
  stamp: string;
  head: Position;
  checkpoints: Checkpoint[];
  requiresHead: boolean;
  lastLegacySequence: number;
}
// Only verified positions/hashes are cached, never output bodies. Eviction
// affects performance only; the journal is always sufficient to rebuild them.
const verifiedFiles = new Map<string, VerifiedFile>();
const MAX_VERIFIED_FILES = 16;
const MAX_EXTENDED_CHECKPOINTS = 4096;
const outputSize = (fd: OutputFile): number =>
  typeof fd === "number" ? fstatSync(fd).size : fd.currentSize();
function fileStamp(fd: OutputFile): string {
  if (typeof fd !== "number") return fd.stamp();
  return stampOutputDescriptor(fd);
}
/**
 * Cheap identity of everything owner verification reads: the canonical root,
 * the Session directory, the repair barrier, state.json and the published
 * watermark. Captured BEFORE a full verification, so a change racing that
 * verification can only cause another full check, never a stale success.
 */
interface OwnerKey {
  base: string;
  head: string;
}
function headStamp(
  location: ReturnType<typeof sessionLocation>,
  state: ReturnType<typeof sessionLocation>["state"],
): string {
  const pin = state.outputJournalHead;
  if (!pin || pin.version === 1) return "inline";
  return metadataStamp(join(location.directory, outputJournalHeadName(pin)));
}
function ownerKey(
  location: ReturnType<typeof sessionLocation>,
  state: ReturnType<typeof sessionLocation>["state"],
): OwnerKey {
  const directory = lstatSync(location.directory, { bigint: true });
  return {
    base: [
      realpathSync.native(location.root),
      directory.isDirectory() && !directory.isSymbolicLink()
        ? `${directory.dev}:${directory.ino}`
        : "invalid",
      metadataStamp(join(location.directory, "output-journal-repair-pending.json")),
      metadataStamp(location.statePath),
    ].join("|"),
    head: headStamp(location, state),
  };
}
interface Cursor extends Position {
  identity: string;
}
export interface OutputJournalFrame {
  cursor: string;
  sequence: number;
  runId?: string;
  producer?: OutputJournalProducer;
  event?: StreamEvent;
  fragment?: Fragment;
}
export interface OutputJournalOptions {
  after?: string;
  through?: string;
  /** Read the page ending at before (or the published head). */
  backward?: { before?: string };
  /** Allow an implicit forward start at the retained floor. */
  retainedStart?: boolean;
  /** Project complete user messages on their first frame, without changing pagination. */
  restoreUserMessages?: boolean;
  maxBytes?: number;
  maxFrames?: number;
}
export interface OutputJournalPage {
  version: 1;
  /** Host coverage binds this prefix to the current Session directory incarnation. */
  coverageIdentity?: string;
  historicalGap?: true;
  earlier?: boolean;
  status: OutputJournalStatus;
  /** All pages in a recovery use the same frozen through cursor. */
  from?: string;
  through?: string;
  next?: string;
  coverageStart?: string;
  legacyBaseThroughEventId?: string;
  frames: OutputJournalFrame[];
  /** Pagination coverage only: never means a model run completed. */
  complete: boolean;
  uncommittedTail?: boolean;
  /** A retained cursor range expired; the response is always incomplete. */
  reason?: "retention_expired";
}

function boundedInt(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    invalid("Invalid output journal page bound");
  }
  return value as number;
}
function token(identity: string, position: Position): string {
  return Buffer.from(JSON.stringify({ identity, ...position })).toString("base64url");
}
/** Of a cursor this module just issued. */
const headHash = (through: string): string =>
  (JSON.parse(Buffer.from(through, "base64url").toString("utf8")) as Cursor).hash;
function cursor(value: unknown, identity: string): Cursor {
  if (typeof value !== "string" || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value))
    invalid("Invalid output cursor");
  let result: Cursor;
  try {
    result = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return invalid("Invalid output cursor");
  }
  if (
    !result ||
    result.identity !== identity ||
    !Number.isSafeInteger(result.sequence) ||
    result.sequence < 0 ||
    !Number.isSafeInteger(result.offset) ||
    result.offset < 0 ||
    !/^[a-f0-9]{64}$/.test(result.hash)
  )
    invalid("Output cursor belongs to another journal");
  return result;
}

/** Includes BOM, CR and LF exactly as stored. Never decodes a partial record. */
function scanLegacyBase(fd: number, end: number, throughId: string) {
  const events: TranscriptEvent[] = [];
  const sha = createHash("sha256");
  for (const line of lines(fd, 0, end, MAX_PAGE_BYTES)) {
    const event = JSON.parse(line.text) as TranscriptEvent;
    if (
      !event ||
      typeof event.id !== "string" ||
      !event.id.length ||
      event.id.length > 512 ||
      typeof event.type !== "string" ||
      !event.type.length ||
      !event.data ||
      typeof event.data !== "object" ||
      Array.isArray(event.data) ||
      (!events.length && event.type !== "session_meta") ||
      events.length >= LEGACY_BASE_MAX_EVENTS
    )
      invalid("Invalid legacy base event");
    events.push(event);
    sha.update(line.raw);
    if (event.id === throughId) return { events, endOffset: line.end, sha256: sha.digest("hex") };
  }
  invalid("Legacy base prefix is incomplete");
}
function assertNamedRegular(path: string, fd: number) {
  const named = lstatSync(path),
    opened = fstatSync(fd);
  if (
    !named.isFile() ||
    named.isSymbolicLink() ||
    named.dev !== opened.dev ||
    named.ino !== opened.ino
  )
    invalid("Legacy base file was replaced");
}
function assertLegacyLocation(location: ReturnType<typeof sessionLocation>, fd: number) {
  const final = sessionLocation(location.root, location.state.sessionId!);
  if (
    final.stat.dev !== location.stat.dev ||
    final.stat.ino !== location.stat.ino ||
    final.state.startedAt !== location.state.startedAt
  )
    invalid("Legacy base Session was replaced");
  assertNamedRegular(join(location.directory, "transcript.jsonl"), fd);
  return final;
}
/** A live transcript may grow. Only the frozen prefix must remain unchanged. */
function verifyLegacyPrefix(
  fd: number,
  before: BigIntStats,
  base: { endOffset: number; sha256: string },
) {
  const assertFile = (stat: BigIntStats) => {
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size < BigInt(base.endOffset))
      invalid("Legacy base was replaced or truncated");
  };
  const current = fstatSync(fd, { bigint: true });
  assertFile(current);
  if (
    current.size === before.size &&
    current.mtimeNs === before.mtimeNs &&
    current.ctimeNs === before.ctimeNs
  )
    return;
  // Metadata changes trigger a bounded raw-prefix recheck, not a rejection of
  // legitimate tail appends. This also detects a rewrite after a chunk was read,
  // including equal-length edits and edits followed by growth, on old headers.
  const sha = createHash("sha256"),
    buffer = Buffer.alloc(CHUNK_BYTES);
  for (let offset = 0; offset < base.endOffset; ) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, base.endOffset - offset), offset);
    if (!n) invalid("Legacy base was truncated");
    sha.update(buffer.subarray(0, n));
    offset += n;
  }
  if (sha.digest("hex") !== base.sha256) invalid("Legacy base changed during recovery");
  assertFile(fstatSync(fd, { bigint: true }));
}
/** Best effort only, before taking the short state lock. Pinned journals never rescan. */
function captureLegacyBase(location: ReturnType<typeof sessionLocation>, throughId?: string) {
  let fd: number | undefined;
  try {
    if (!throughId || throughId.length > 512 || location.state.outputJournalIdentity) return;
    fd = openRegular(join(location.directory, "transcript.jsonl"), constants.O_RDONLY);
    assertLegacyLocation(location, fd);
    const before = fstatSync(fd, { bigint: true });
    const scanned = scanLegacyBase(
      fd,
      Math.min(fstatSync(fd).size, LEGACY_BASE_MAX_BYTES),
      throughId,
    );
    verifyLegacyPrefix(fd, before, scanned);
    assertLegacyLocation(location, fd);
    const result = { fd, endOffset: scanned.endOffset, sha256: scanned.sha256 };
    fd = undefined;
    return result;
  } catch {
    // Failure cannot prevent a new Run. Old headers remain recoverable within the same bound.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** First independent producer uses an exact existing, bounded transcript cutover. */
export function outputJournalCutover(
  root: string,
  sessionId: string,
): {
  startedAt: number;
  incarnation: string;
  root: string;
  legacy?: string;
} {
  const location = sessionLocation(root, sessionId);
  const incarnation = outputCoverageIncarnation(
    location.root,
    sessionId,
    location.state.startedAt!,
  );
  if (location.state.outputJournalIdentity)
    return { startedAt: location.state.startedAt!, incarnation, root: location.root };
  const fd = openRegular(join(location.directory, "transcript.jsonl"), constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    if (size > MAX_PAGE_BYTES)
      throw new JournalError("incomplete", "Output cutover exceeds its bound");
    let legacy: string | undefined;
    let count = 0;
    let offset = 0;
    for (const line of lines(fd, 0, size, MAX_PAGE_BYTES)) {
      const event = JSON.parse(line.text) as TranscriptEvent;
      if (
        ++count > 4096 ||
        (count === 1 && event.type !== "session_meta") ||
        typeof event.id !== "string" ||
        !event.data
      )
        throw new JournalError("incomplete", "Output cutover is unavailable");
      legacy = event.id;
      offset = line.end;
    }
    if (!legacy || offset !== size)
      throw new JournalError("incomplete", "Output cutover is incomplete");
    const final = sessionLocation(root, sessionId);
    if (
      final.stat.dev !== location.stat.dev ||
      final.stat.ino !== location.stat.ino ||
      final.state.startedAt !== location.state.startedAt
    )
      invalid("Session changed during output cutover");
    return { startedAt: location.state.startedAt!, incarnation, legacy, root: location.root };
  } finally {
    closeSync(fd);
  }
}
/** Exact bounded cutover base; reads the old prefix, never the current huge reply. */
export function readOutputJournalLegacyBase(
  root: string,
  sessionId: string,
  throughEventId: string | undefined,
  options: { maxBytes?: number } = {},
): {
  complete: boolean;
  events: TranscriptEvent[];
  identity?: { endOffset: number; sha256: string };
} {
  let fd: number | undefined;
  let journalFd: number | undefined;
  try {
    const maxBytes = boundedInt(options.maxBytes, LEGACY_BASE_MAX_BYTES, LEGACY_BASE_MAX_BYTES);
    if (!throughEventId || throughEventId.length > 512) return { complete: false, events: [] };
    const location = sessionLocation(root, sessionId);
    journalFd = openRegular(location.file, constants.O_RDONLY);
    assertNamedRegular(location.file, journalFd);
    const loaded = readHeader(journalFd, location);
    const { header } = loaded;
    if (header.legacyBaseThroughEventId !== throughEventId) invalid("Legacy base id changed");
    fd = openRegular(join(location.directory, "transcript.jsonl"), constants.O_RDONLY);
    assertLegacyLocation(location, fd);
    const offset = header.legacyBaseEndOffset;
    if (offset !== undefined && (offset > maxBytes || offset > fstatSync(fd).size))
      invalid("Legacy base offset exceeds its bound");
    const before = fstatSync(fd, { bigint: true });
    const base = scanLegacyBase(
      fd,
      offset ?? Math.min(fstatSync(fd).size, maxBytes),
      throughEventId,
    );
    if (
      offset !== undefined &&
      (base.endOffset !== offset || base.sha256 !== header.legacyBaseSha256)
    )
      invalid("Legacy base prefix changed");
    verifyLegacyPrefix(fd, before, base);
    const final = assertLegacyLocation(location, fd);
    assertNamedRegular(location.file, journalFd);
    if (readHeader(journalFd, final).start.hash !== loaded.start.hash)
      invalid("Legacy base journal changed during recovery");
    return {
      complete: true,
      events: base.events,
      identity: { endOffset: base.endOffset, sha256: base.sha256 },
    };
  } catch {
    /* A partial base never releases the recovery barrier. */
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (journalFd !== undefined) closeSync(journalFd);
  }
  return { complete: false, events: [] };
}
function journalFrame(
  { value, position }: ReturnType<typeof parseRecord>,
  identity: string,
): OutputJournalFrame {
  return {
    cursor: token(identity, position),
    sequence: position.sequence,
    ...(value.runId !== undefined || value.run ? { runId: value.runId ?? value.run!.id } : {}),
    ...(value.producer ? { producer: value.producer } : {}),
    ...(value.event ? { event: value.event } : { fragment: value.fragment }),
  };
}
function scan(
  fd: OutputFile,
  start: Position,
  size: number,
  checkpoints?: Checkpoint[],
  format?: { requiresHead: boolean; lastLegacySequence: number },
): Position {
  if (typeof fd === "number" && size > MAX_JOURNAL_BYTES)
    throw new JournalError("incomplete", "Output journal exceeds its storage budget");
  let current = start;
  let committed = start;
  let fragment: { id: string; index: number; total: number } | undefined;
  let checkpoint = start;
  for (const line of lines(fd, start.offset, size)) {
    const parsed = parseRecord(line, current);
    current = parsed.position;
    if (format) {
      if (parsed.value.version === 2) format.requiresHead = true;
      else format.lastLegacySequence = current.sequence;
    }
    const part = parsed.value.fragment;
    if (part) {
      if (!fragment && part.index !== 0)
        throw new JournalError("incomplete", "Output fragment has no beginning");
      if (
        fragment &&
        (part.id !== fragment.id ||
          part.total !== fragment.total ||
          part.index !== fragment.index + 1)
      )
        throw new JournalError("incomplete", "Output fragment continuity failed");
      fragment = part;
      if (part.index === part.total - 1) {
        fragment = undefined;
        committed = current;
      }
    } else {
      if (fragment) throw new JournalError("incomplete", "Output fragment was interrupted");
      committed = current;
    }
    if (
      checkpoints &&
      (current.sequence - checkpoint.sequence >= MAX_PAGE_FRAMES ||
        current.offset - checkpoint.offset >= MAX_PAGE_BYTES)
    ) {
      checkpoints.push({ ...current, committed: !fragment });
      checkpoint = current;
    }
  }
  // An isolated unfinished final whole-event group cannot become coverage.
  while (checkpoints?.length && checkpoints.at(-1)!.sequence > committed.sequence)
    checkpoints.pop();
  return committed;
}
function verifiedFile(fd: OutputFile, file: string, start: Position, size: number): VerifiedFile {
  const stamp = fileStamp(fd),
    cached = verifiedFiles.get(file);
  if (cached?.stamp === stamp) {
    verifiedFiles.delete(file);
    verifiedFiles.set(file, cached);
    return cached;
  }
  if (typeof fd !== "number") start = fd.floor;
  const checkpoints: Checkpoint[] = [{ ...start, committed: true }];
  const format = { requiresHead: false, lastLegacySequence: 0 };
  const head = scan(fd, start, size, checkpoints, format);
  // The scan already proved this complete event boundary. Reuse its hash for
  // the frozen watermark instead of rereading the same final partial interval
  // for both publication and `through` on every page.
  if (checkpoints.at(-1)!.sequence !== head.sequence)
    checkpoints.push({ ...head, committed: true });
  const result = { stamp, head, checkpoints, ...format };
  // A concurrent append may leave the frozen scan valid, but its new stamp
  // cannot certify the unseen tail. Rebuild on the next request instead.
  if (fileStamp(fd) === stamp && outputSize(fd) === size) {
    // The caller captured `size` before reading the header. A worker may
    // finish an append before this function captures `stamp`; never certify
    // that older scan bound with the newer full-file cache identity.
    verifiedFiles.delete(file);
    verifiedFiles.set(file, result);
    if (verifiedFiles.size > MAX_VERIFIED_FILES)
      verifiedFiles.delete(verifiedFiles.keys().next().value!);
  }
  return result;
}
/**
 * Carry the process-wide proof forward across our own append, so a sibling
 * writer or reader of the same file need not rescan the committed prefix.
 * Only a proof of exactly the bytes we appended to is extended; anything
 * else (another writer, a storage reshape) drops it and forces a rescan.
 */
function extendVerifiedFile(
  file: string,
  previousStamp: string,
  previous: Position,
  next: Position,
  stamp: string,
  reshaped: boolean,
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
  cached.head = next;
  cached.stamp = stamp;
  cached.requiresHead = true;
  verifiedFiles.delete(file);
  verifiedFiles.set(file, cached);
}
function checkpointAt(verified: VerifiedFile, sequence: number): Checkpoint {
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

function verifyPosition(
  fd: OutputFile,
  value: Position,
  verified: VerifiedFile,
  wholeEvent: boolean,
) {
  const checkpoint = checkpointAt(verified, value.sequence);
  let current: Position = checkpoint;
  let committed = checkpoint.committed;
  if (current.sequence !== value.sequence) {
    for (const line of lines(fd, checkpoint.offset, value.offset)) {
      const parsed = parseRecord(line, current);
      current = parsed.position;
      committed =
        !parsed.value.fragment || parsed.value.fragment.index === parsed.value.fragment.total - 1;
      if (current.sequence >= value.sequence) break;
    }
  }
  if (
    current.sequence !== value.sequence ||
    current.offset !== value.offset ||
    current.hash !== value.hash ||
    (wholeEvent && !committed)
  )
    invalid("Output cursor no longer identifies a committed prefix");
}

function publishedHead(
  fd: OutputFile,
  location: ReturnType<typeof sessionLocation>,
  loaded: ReturnType<typeof readHeader>,
  verified: VerifiedFile,
  capturedHead?: PublishedOutputHead,
): Position {
  const pin = location.state.outputJournalHead;
  if (pin === undefined) {
    if (loaded.header.durableHead === 1 || verified.requiresHead)
      throw new JournalError("incomplete", "Published output watermark is missing");
    return verified.head; // Historical v1 data remains readable, without repair authority.
  }
  const head = capturedHead ?? readPublishedOutputHead(location.directory, pin);
  // The immutable admission floor is itself a committed prefix, never merely
  // a hint for locating a newer sidecar watermark.
  const floor = cursor(Buffer.from(JSON.stringify(pin)).toString("base64url"), loaded.identity);
  if (floor.offset > verified.head.offset || floor.sequence > verified.head.sequence)
    throw new JournalError("incomplete", "Published output admission prefix was lost");
  if (typeof fd !== "number" && floor.sequence < fd.floor.sequence) {
    if (
      floor.sequence !== fd.pin.origin.sequence ||
      floor.offset !== fd.pin.origin.offset ||
      floor.hash !== fd.pin.origin.hash
    )
      throw new JournalError("incomplete", "Output admission no longer matches storage origin");
  } else verifyPosition(fd, floor, verified, true);
  const position = cursor(Buffer.from(JSON.stringify(head)).toString("base64url"), loaded.identity);
  if (
    position.offset > verified.head.offset ||
    position.sequence > verified.head.sequence ||
    verified.lastLegacySequence > position.sequence
  )
    throw new JournalError("incomplete", "Published output prefix was lost or has an old writer");
  verifyPosition(fd, position, verified, true);
  return { sequence: position.sequence, offset: position.offset, hash: position.hash };
}

/** Reads only this Session root. The returned cursor survives Main/Hub/worker restarts. */
export function readOutputJournal(
  root: string,
  sessionId: string,
  options: OutputJournalOptions = {},
): OutputJournalPage {
  return readOutputJournalAttempt(root, sessionId, options, 2);
}

export type OutputJournalRecoveryProof =
  | {
      ok: true;
      /** Coverage incarnation of the verified journal, for the caller's registration check. */
      coverageIdentity: string;
      /** Reason of the current run's last committed terminal, if it recorded one. */
      lastTerminal?: TerminalReason;
      /** An earlier repair cut unpublished output right after the published head. */
      tailCut?: true;
    }
  | { ok: false; reason: string };

/**
 * Prove a Session that recorded an output persistence failure (sticky
 * `outputRecoveryIncomplete`) against its journal, exactly as an ordinary
 * read would prove it: the pinned header and identity, the hash chain from
 * the floor through the end of the file, the published head (sidecar) at
 * that end with no uncommitted tail, and the persistent binding. Unpaired
 * coverage says that something shown was not recorded; it does not make the
 * record unreadable, so it is left to the caller. Read-only and lock-free like any journal read; a caller that
 * clears the barrier must call it under the Session state lock, where the
 * barrier itself keeps every journal writer out.
 */
export function verifyOutputJournalForRecovery(
  root: string,
  sessionId: string,
): OutputJournalRecoveryProof {
  let state: ReturnType<typeof sessionLocation>["state"];
  try {
    const location = sessionLocation(root, sessionId);
    state = location.state;
    // The Session's very first output failed: there is nothing to prove.
    if (state.outputRecoveryIncomplete && neverPublishedOutput(location))
      return {
        ok: true,
        coverageIdentity: outputCoverageIncarnation(root, sessionId, state.startedAt!, null),
      };
  } catch (error) {
    return { ok: false, reason: String(error) };
  }
  if (!state.outputRecoveryIncomplete) return { ok: false, reason: "not_needed" };
  if (!state.outputJournalIdentity || !state.outputJournalHead)
    return { ok: false, reason: "unpublished_journal" };
  const read = (before?: string) =>
    readOutputJournalAttempt(root, sessionId, { backward: { before } }, 2, true);
  const page = read();
  if (page.status !== "ok" || !page.coverageIdentity)
    return { ok: false, reason: `journal_${page.status}` };
  if (page.uncommittedTail) return { ok: false, reason: "uncommitted_tail" };
  let part = page;
  let end = recordedEnd(part.frames, state.runId);
  while (!end && part.earlier) {
    part = read(part.from);
    if (part.status !== "ok") return { ok: false, reason: `journal_${part.status}` };
    end = recordedEnd(part.frames, state.runId);
  }
  return {
    ok: true,
    coverageIdentity: page.coverageIdentity,
    ...(end?.reason ? { lastTerminal: end.reason } : {}),
    ...(wasOutputTailCutAfter(join(root, sessionId), headHash(page.through!))
      ? { tailCut: true as const }
      : {}),
  };
}

/**
 * Under the state lock: prove everything up to the published head, then cut
 * what follows. A cursor is issued only after the head moved, so a write that
 * stopped before that (killed, or refused by a full disk) was never given to
 * anyone, its whole records included. Nor was the fence of a first segment
 * whose manifest was never admitted. A complete line that does not continue
 * the chain is neither: a newer format may fence this one like that. Refused.
 */
function cutUnpublishedTail(
  output: OutputFile,
  location: ReturnType<typeof sessionLocation>,
  loaded: ReturnType<typeof readHeader>,
  owned?: Position,
): Position {
  const pin = location.state.outputJournalHead!;
  const head = readPublishedOutputHead(location.directory, pin);
  // An inline head is only as recent as its state.json: a file claiming more wins.
  if (pin.version === 1 && (unadmittedOutputSequence(location.directory) ?? 0) > head.sequence)
    throw new JournalError("incomplete", "Published output watermark is newer than its Session");
  const size = outputSize(output);
  const fenced =
    typeof output === "number" && isOutputStorageBarrier(output, head.offset, loaded.identity);
  const verified = verifiedFile(output, location.file, loaded.start, fenced ? head.offset : size);
  if (owned && (typeof output === "number" || owned.sequence >= output.floor.sequence))
    verifyPosition(output, owned, verified, true);
  const published = publishedHead(output, location, loaded, verified, head);
  if (fileStamp(output) !== verified.stamp || outputSize(output) !== size)
    invalid("Output journal changed during owner verification");
  // The receipt tells whoever lifts a barrier that output was lost. Only a new
  // owner, which no barrier holds back, can do without it on a full disk.
  const receiptRequired = owned !== undefined || location.state.outputRecoveryIncomplete === true;
  if (size > published.offset)
    repairUncommittedOutputTail(output, location, loaded.identity, published, receiptRequired);
  return published;
}

/**
 * Remove what a failed write (a full disk) left past the published head of a
 * Session behind the recovery barrier. The caller holds the Session state
 * lock, has a proof of `uncommitted_tail`, and must prove the journal again
 * afterwards.
 */
export function discardUnpublishedOutputTail(root: string, sessionId: string): void {
  const location = sessionLocation(root, sessionId);
  if (!location.state.outputRecoveryIncomplete || !location.state.outputJournalHead)
    invalid("Output tail is not behind a recovery barrier");
  const fd = openRegular(location.file, constants.O_RDWR);
  let storage: SegmentedOutputFile | undefined;
  try {
    const loaded = readHeader(fd, location);
    if (location.state.outputJournalStorage)
      storage = new SegmentedOutputFile(
        fd,
        location.directory,
        location.file,
        loaded.start.offset,
        location.state.outputJournalStorage,
        loaded.identity,
      );
    cutUnpublishedTail(storage ?? fd, location, loaded);
  } finally {
    releaseOutputResources(
      () => storage?.close(),
      () => closeSync(fd),
    );
  }
}

function readOutputJournalAttempt(
  root: string,
  sessionId: string,
  options: OutputJournalOptions,
  admissionRetries: number,
  /** Only verifyOutputJournalForRecovery reads past the sticky failure barrier. */
  allowRecoveryBarrier = false,
): OutputJournalPage {
  let fd: number | undefined;
  let storage: SegmentedOutputFile | undefined;
  let refreshedStorage: SegmentedOutputFile | undefined;
  let pinned = false;
  let initialLocation: ReturnType<typeof sessionLocation> | undefined;
  try {
    if (!options || typeof options !== "object" || Array.isArray(options))
      invalid("Invalid output journal options");
    const maxBytes = boundedInt(options.maxBytes, MAX_PAGE_BYTES, MAX_PAGE_BYTES);
    const maxFrames = boundedInt(options.maxFrames, MAX_PAGE_FRAMES, MAX_REQUESTED_PAGE_FRAMES);
    const location = sessionLocation(root, sessionId);
    initialLocation = location;
    pinned = location.state.outputJournalIdentity !== undefined;
    if (location.state.outputRecoveryIncomplete && !allowRecoveryBarrier)
      throw new JournalError("incomplete", "This Session recorded an output persistence failure");
    if (neverPublishedOutput(location))
      throw new JournalError("unavailable", "This Session has not published output");
    // Capture publication before file length. A concurrent append may advance
    // both; the earlier durable prefix is still a valid frozen recovery view.
    const capturedHead = location.state.outputJournalHead
      ? readPublishedOutputHead(location.directory, location.state.outputJournalHead)
      : undefined;
    fd = openRegular(location.file, constants.O_RDONLY);
    const loaded = readHeader(fd, location);
    if (location.state.outputJournalStorage)
      storage = new SegmentedOutputFile(
        fd,
        location.directory,
        location.file,
        loaded.start.offset,
        location.state.outputJournalStorage,
        loaded.identity,
      );
    const output = storage ?? fd;
    const physicalSize = outputSize(output);
    // First migration fsyncs a rejecting physical marker before admitting its
    // manifest. Only this exact marker beyond an independently fsynced old
    // watermark can be excluded from that still-valid frozen prefix. General
    // damage or complete unpublished records are never treated this way.
    const preparing =
      !storage && capturedHead && isOutputStorageBarrier(fd, capturedHead.offset, loaded.identity);
    const size = preparing ? capturedHead.offset : physicalSize;
    const headerStamp = fileStamp(output);
    const { header, identity, start } = loaded;
    if (!pinned)
      throw new JournalError("incomplete", "Output journal identity was never committed");
    const verified = verifiedFile(output, location.file, start, size);
    const published = publishedHead(output, location, loaded, verified, capturedHead);
    const floor = storage?.floor ?? start;
    const backward = options.backward;
    if (backward && (options.after !== undefined || options.through !== undefined))
      invalid("Cannot combine forward and backward output cursors");
    // A supplied boundary freezes the page even while independent appends
    // advance the current file beyond it.
    const boundary = backward ? backward.before : options.through;
    const through = boundary === undefined ? published : cursor(boundary, identity);
    const firstSequence = Math.max(floor.sequence, through.sequence - maxFrames);
    const seek = backward && checkpointAt(verified, firstSequence);
    // Checkpoints also carry an internal whole-event flag. Keep the opaque
    // cursor identical to the one issued for this position by a forward page.
    let after = seek
      ? { sequence: seek.sequence, offset: seek.offset, hash: seek.hash }
      : options.after === undefined
        ? options.retainedStart
          ? floor
          : start
        : cursor(options.after, identity);
    if (
      storage &&
      (after.sequence < storage.floor.sequence || through.sequence < storage.floor.sequence)
    )
      throw Object.assign(new JournalError("incomplete", "Output cursor retention expired"), {
        code: "CODESHELL_OUTPUT_RETENTION_EXPIRED",
      });
    if (
      after.offset < start.offset ||
      after.sequence > through.sequence ||
      after.offset > through.offset ||
      through.offset > published.offset ||
      through.sequence > published.sequence
    )
      invalid("Output cursor is outside the committed prefix");
    // The entire prefix is verified under this exact file stamp. Sparse
    // positions bound seeks without allowing a cursor to skip damaged output.
    verifyPosition(output, after, verified, false);
    // A history page may end between fragments. Its boundary must identify
    // an exact record in the published prefix, just like a forward 'after'.
    verifyPosition(output, through, verified, !backward);
    const frames: OutputJournalFrame[] = [];
    const sizes: Array<{ bytes: number; end: Position }> = [];
    let bytes = 0;
    let next = after;
    let current = after;
    for (const line of lines(output, after.offset, through.offset)) {
      const parsed = parseRecord(line, current);
      current = parsed.position;
      if (backward && current.sequence <= firstSequence) {
        after = next = current;
        continue;
      }
      const frame = journalFrame(parsed, identity);
      const frameBytes = Buffer.byteLength(JSON.stringify(frame));
      if (backward) {
        if (frameBytes > maxBytes) invalid("Page byte budget is smaller than one output frame");
        // Keep the contiguous suffix that fits, with no more than maxFrames
        // records examined past the sparse checkpoint seek.
        while (bytes + frameBytes > maxBytes) {
          const removed = sizes.shift()!;
          bytes -= removed.bytes;
          after = removed.end;
          frames.shift();
        }
        sizes.push({ bytes: frameBytes, end: current });
      } else if (bytes + frameBytes > maxBytes) {
        // A too-small request cannot falsely return an empty completed page.
        if (!frames.length) invalid("Page byte budget is smaller than one output frame");
        break;
      }
      frames.push(frame);
      bytes += frameBytes;
      next = current;
      if (frames.length >= maxFrames) break;
    }
    const frozenEnd = backward ? published : through;
    if (options.restoreUserMessages) {
      restoreOutputUserMessages(frames, function* () {
        let position = next;
        for (const line of lines(output, position.offset, frozenEnd.offset)) {
          const parsed = parseRecord(line, position);
          position = parsed.position;
          yield journalFrame(parsed, identity);
        }
      });
    }
    if (storage) {
      refreshedStorage = new SegmentedOutputFile(
        fd,
        location.directory,
        location.file,
        loaded.start.offset,
        storage.pin,
        identity,
      );
      if (
        after.sequence < refreshedStorage.floor.sequence ||
        through.sequence < refreshedStorage.floor.sequence
      )
        throw Object.assign(new JournalError("incomplete", "Output cursor retention expired"), {
          code: "CODESHELL_OUTPUT_RETENTION_EXPIRED",
        });
    }
    const finalOutput = refreshedStorage ?? output;
    if (headerStamp !== verified.stamp || fileStamp(finalOutput) !== verified.stamp) {
      // Appends do not invalidate a frozen page. A changed file must re-prove
      // its pinned header and complete old prefix, including before `after`.
      // A worker may keep appending beyond `through` throughout this bounded
      // scan. The verified frozen prefix, not a globally stable file stamp,
      // is the recovery boundary. Arbitrary writes bypassing owner locks have
      // the usual filesystem TOCTOU limit after this validation point.
      const changedHeader = readHeader(fd, location);
      const frozen = scan(
        finalOutput,
        refreshedStorage?.floor ?? changedHeader.start,
        frozenEnd.offset,
      );
      if (
        changedHeader.identity !== identity ||
        changedHeader.start.hash !== start.hash ||
        changedHeader.start.offset !== start.offset ||
        frozen.sequence !== frozenEnd.sequence ||
        frozen.hash !== frozenEnd.hash ||
        frozen.offset !== frozenEnd.offset
      )
        invalid("Output prefix changed during recovery");
    }
    const finalFile = lstatSync(location.file),
      openFile = fstatSync(fd);
    if (
      !finalFile.isFile() ||
      finalFile.isSymbolicLink() ||
      finalFile.dev !== openFile.dev ||
      finalFile.ino !== openFile.ino
    )
      invalid("Output journal was replaced during recovery");
    const finalLocation = sessionLocation(root, sessionId);
    if (
      JSON.stringify(finalLocation.state.outputJournalStorage) !==
      JSON.stringify(location.state.outputJournalStorage)
    )
      throw new JournalError("incomplete", "Output storage admission changed during recovery");
    refreshedStorage?.assertNamed();
    if (
      finalLocation.stat.dev !== location.stat.dev ||
      finalLocation.stat.ino !== location.stat.ino ||
      finalLocation.state.startedAt !== location.state.startedAt ||
      finalLocation.state.outputJournalIdentity !== start.hash ||
      !isDeepStrictEqual(
        finalLocation.state.outputJournalBinding,
        location.state.outputJournalBinding,
      )
    )
      invalid("Session was replaced during recovery");
    if (finalLocation.state.outputRecoveryIncomplete && !allowRecoveryBarrier)
      throw new JournalError("incomplete", "This Session recorded an output persistence failure");
    if (location.state.outputJournalHead !== undefined) {
      const currentPin = finalLocation.state.outputJournalHead;
      if (
        !currentPin ||
        JSON.stringify(currentPin) !== JSON.stringify(location.state.outputJournalHead)
      )
        throw new JournalError("incomplete", "Published output watermark changed during recovery");
      const currentHead = readPublishedOutputHead(finalLocation.directory, currentPin);
      const currentPosition = cursor(
        Buffer.from(JSON.stringify(currentHead)).toString("base64url"),
        identity,
      );
      if (
        currentPosition.sequence < published.sequence ||
        currentPosition.offset < published.offset ||
        currentPosition.offset > outputSize(finalOutput) ||
        (currentPosition.sequence === published.sequence && currentPosition.hash !== published.hash)
      )
        throw new JournalError("incomplete", "Published output watermark changed during recovery");
    }
    return {
      ...(hasHistoricalOutputGap(finalLocation.state) ||
      (floor.sequence > start.sequence && (backward || options.retainedStart))
        ? { historicalGap: true as const }
        : {}),
      ...(backward ? { earlier: after.sequence > floor.sequence } : {}),
      version: 1,
      status: "ok",
      coverageIdentity: outputCoverageIncarnation(
        location.root,
        sessionId,
        finalLocation.state.startedAt!,
        finalLocation.state.outputJournalBinding ?? null,
      ),
      from: token(identity, after),
      through: token(identity, through),
      next: token(identity, next),
      coverageStart: token(identity, start),
      legacyBaseThroughEventId: header.legacyBaseThroughEventId,
      frames,
      complete: next.sequence === through.sequence,
      ...(size > through.offset && options.through === undefined ? { uncommittedTail: true } : {}),
    };
  } catch (error) {
    // A first segment admission can occur between the initial metadata read
    // and a cold prefix scan. Retry only that monotonic, same-Session format
    // transition; ordinary corruption/gaps are never retried into success.
    if (admissionRetries && initialLocation && !initialLocation.state.outputJournalStorage) {
      try {
        const current = sessionLocation(root, sessionId);
        if (
          current.state.outputJournalStorage &&
          !current.state.outputRecoveryIncomplete &&
          current.stat.dev === initialLocation.stat.dev &&
          current.stat.ino === initialLocation.stat.ino &&
          current.state.startedAt === initialLocation.state.startedAt &&
          current.state.outputJournalIdentity === initialLocation.state.outputJournalIdentity
        )
          return readOutputJournalAttempt(
            root,
            sessionId,
            options,
            admissionRetries - 1,
            allowRecoveryBarrier,
          );
      } catch {
        // Preserve the original failure if a Session or proof disappeared.
      }
    }
    const code = (error as NodeJS.ErrnoException).code;
    return {
      version: 1,
      status:
        error instanceof JournalError
          ? error.status
          : code === "ENOENT" && !pinned
            ? "unavailable"
            : "incomplete",
      frames: [],
      complete: false,
      ...(code === "CODESHELL_OUTPUT_RETENTION_EXPIRED"
        ? { reason: "retention_expired" as const }
        : {}),
    };
  } finally {
    releaseOutputResources(
      () => refreshedStorage?.close(),
      () => storage?.close(),
      () => {
        if (fd !== undefined) closeSync(fd);
      },
    );
  }
}

export type OutputHistoryArchiveRestore =
  | (HistoryArchiveReplay & {
      status: "ok";
      /** The retained floor the archive was replayed to. Sequence 0 is the journal start. */
      floor: Position;
      /** Cursor at `floor`: `readOutputJournal({ after })` continues with the next record. */
      after: string;
    })
  | { status: "gap" | "damaged" | "unavailable"; reason: string };

/**
 * Replays the retired prefix of a Session from its history archive: `apply`
 * receives the archived operations of each event up to the checkpoint at
 * exactly the current retention floor. Sealed ranges still in the journal are
 * not replayed, so folding the journal after `after` counts nothing twice.
 * Verification completes only when this returns: unless the status is `ok`,
 * discard whatever `apply` received. `gap` and `damaged` never mean "empty".
 * A consumer error is rethrown as it is. Takes no lock, like a journal read.
 */
export function restoreOutputHistoryArchive(
  root: string,
  sessionId: string,
  apply: (batch: HistoryArchiveBatch) => void,
): OutputHistoryArchiveRestore {
  let fd: number | undefined;
  let storage: SegmentedOutputFile | undefined;
  let consumer: { error: unknown } | undefined;
  try {
    const location = sessionLocation(root, sessionId);
    if (location.state.outputRecoveryIncomplete || !location.state.outputJournalIdentity)
      throw new JournalError("incomplete", "Session output is not recoverable");
    fd = openRegular(location.file, constants.O_RDONLY);
    const { identity, start } = readHeader(fd, location);
    const pin = location.state.outputJournalStorage;
    if (pin)
      storage = new SegmentedOutputFile(
        fd,
        location.directory,
        location.file,
        start.offset,
        pin,
        identity,
      );
    const { sequence, offset, hash } = storage?.floor ?? start;
    const floor = { sequence, offset, hash };
    let replay: HistoryArchiveReplay = {
      archivedThrough: 0,
      foldState: serializeFoldState(createFoldState(sessionId)),
      sections: 0,
      batches: 0,
      bytes: 0,
    };
    if (sequence > 0) {
      const progress = storage!.manifest.archive;
      if (!progress)
        throw new HistoryArchiveError("gap", "The retired output prefix was never archived");
      replay = readHistoryArchive({
        directory: location.directory,
        sessionId,
        identity,
        progress,
        floor,
        apply: (batch) => {
          try {
            apply(batch);
          } catch (error) {
            consumer = { error };
            throw error;
          }
        },
      });
      storage!.assertNamed();
    }
    return { status: "ok", floor, after: token(identity, floor), ...replay };
  } catch (error) {
    if (consumer) throw consumer.error;
    return {
      status: error instanceof HistoryArchiveError ? error.code : "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    releaseOutputResources(
      () => storage?.close(),
      () => {
        if (fd !== undefined) closeSync(fd);
      },
    );
  }
}

/** One run owner. Each append holds the same short synchronous lock as state CAS. */
export class SessionOutputJournal {
  private readonly location: ReturnType<typeof sessionLocation>;
  private readonly identity: string;
  private position: Position;
  private readonly fileIdentity: { dev: bigint; ino: bigint };
  private verifiedStamp: string;
  /** This writer's last append may have left bytes past the published head. */
  private failedAppend = false;
  /** The last watermark read under the state lock can be ahead of our own position. */
  private observedHead?: Position;
  private readonly burst = new OutputAppendFiles();
  /** Last full owner verification and the metadata identity it was proved against. */
  private ownerMemo?: { key: OwnerKey; current: ReturnType<typeof sessionLocation> };
  /** Header proof of the anchor file, valid while its stamp and the owner proof hold. */
  private headerMemo?: { stamp: string; loaded: ReturnType<typeof readHeader> };
  private archiveDeferred?: unknown;
  readonly identityPin: string;
  constructor(
    root: string,
    sessionId: string,
    private readonly owner: string | OutputJournalProducer,
    legacyBaseThroughEventId?: string,
    expectedIncarnation?: string,
  ) {
    if (typeof owner !== "string" && !validProducer(owner)) invalid("Invalid output producer");
    this.location = sessionLocation(root, sessionId);
    const base = captureLegacyBase(this.location, legacyBaseThroughEventId);
    let release: (() => void) | undefined;
    let fd: number | undefined;
    let storage: SegmentedOutputFile | undefined;
    try {
      release = lockSyncWithBoundedRetry(this.location.statePath, { realpath: false, retries: 0 });
      this.location.state = this.assertOwner(true).state;
      // Resolve the volume before materializing any output file. A platform
      // lookup failure must not strand a newly created, unadmitted journal.
      capturePersistentFileIdentity(this.location.directory, this.location.stat);
      if (
        expectedIncarnation !== undefined &&
        outputCoverageIncarnation(this.location.root, sessionId, this.location.state.startedAt!) !==
          expectedIncarnation
      )
        invalid("Output publisher Session was replaced before admission");
      const unpublished = neverPublishedOutput(this.location);
      const pinned = this.location.state.outputJournalIdentity !== undefined;
      if (!pinned && !unpublished)
        throw new JournalError("incomplete", "Unpinned output journal contains published records");
      try {
        fd = openRegular(
          this.location.file,
          constants.O_RDWR | (pinned ? 0 : constants.O_CREAT | constants.O_EXCL),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        fd = openRegular(this.location.file, constants.O_RDWR);
        // An interrupted creation no state refers to: start over, with this run's base.
        ftruncateSync(fd, 0);
      }
      if (!fstatSync(fd).size) {
        if (pinned)
          throw new JournalError("incomplete", "Pinned output journal was lost or truncated");
        let proof: Pick<Header, "legacyBaseEndOffset" | "legacyBaseSha256"> | undefined;
        if (base) {
          try {
            assertLegacyLocation(this.location, base.fd);
            if (fstatSync(base.fd).size < base.endOffset) invalid("Legacy base was truncated");
            proof = { legacyBaseEndOffset: base.endOffset, legacyBaseSha256: base.sha256 };
          } catch {
            // Capture is optional; retain the old base id if its named file changed.
          }
        }
        const header: Header = {
          version: 1,
          durableHead: 1,
          storageScope: digest(this.location.root),
          sessionIncarnation: randomUUID(),
          journalId: randomUUID(),
          sessionId,
          startedAt: this.location.state.startedAt!,
          ...(legacyBaseThroughEventId ? { legacyBaseThroughEventId } : {}),
          ...proof,
        };
        this.write(fd, JSON.stringify(header) + "\n", 0);
        fsyncSync(fd);
        // Make first materialization durable along with its directory entry.
        if (process.platform !== "win32") {
          const dir = openSync(this.location.directory, constants.O_RDONLY);
          try {
            fsyncSync(dir);
          } finally {
            closeSync(dir);
          }
        }
      }
      if (process.platform !== "win32") {
        // A redundant chmod can advance ctime and discard the entire verified
        // prefix on every writer restart. Keep the ownership check for other UIDs.
        const at = fstatSync(fd);
        if ((at.mode & 0o7777) !== 0o600 || at.uid !== process.geteuid?.()) fchmodSync(fd, 0o600);
      }
      const loaded = readHeader(fd, this.location);
      this.identity = loaded.identity;
      this.identityPin = loaded.start.hash;
      if (this.location.state.outputJournalStorage)
        storage = new SegmentedOutputFile(
          fd,
          this.location.directory,
          this.location.file,
          loaded.start.offset,
          this.location.state.outputJournalStorage,
          loaded.identity,
        );
      const output = storage ?? fd;
      const head = this.location.state.outputJournalHead;
      if (head) this.position = cutUnpublishedTail(output, this.location, loaded);
      else {
        const size = outputSize(output);
        const verified = verifiedFile(output, this.location.file, loaded.start, size);
        this.position = verified.head;
        if (fileStamp(output) !== verified.stamp || outputSize(output) !== size)
          invalid("Output journal changed during owner verification");
        const needsHead = loaded.header.durableHead === 1 || verified.requiresHead;
        if (!unpublished && (needsHead || this.position.offset !== size))
          throw new JournalError("incomplete", "Output tail has no published watermark authority");
        if (!pinned) this.persistPin(this.identityPin);
      }
      const prepareAdmission = () =>
        !this.location.state.outputJournalBinding
          ? {
              binding: createOutputJournalBinding(
                this.location.root,
                this.location.directory,
                fd!,
                this.identity,
                outputCoverageIncarnation(
                  this.location.root,
                  sessionId,
                  this.location.state.startedAt!,
                ),
              ),
              storage: this.location.state.outputJournalStorage
                ? admitPersistentOutputStorage(
                    this.location.directory,
                    this.location.state.outputJournalStorage,
                    this.identity,
                  )
                : undefined,
            }
          : undefined;
      let admission: ReturnType<typeof prepareAdmission>;
      if (!head || head.version === 1) {
        admission = prepareAdmission();
        this.persistHead(this.position, admission);
      }
      this.fileIdentity = fstatSync(fd, { bigint: true });
      this.verifiedStamp = fileStamp(output);
      // First admission is made only after the existing physical pins and the
      // complete retained hash chain have passed their original checks. A
      // legacy device mismatch requires explicit offline migration instead.
      if (!this.location.state.outputJournalBinding) {
        admission ??= prepareAdmission();
        const current = this.assertOwner(true);
        const pin = current.state.outputJournalHead!;
        const head = admitPersistentPublishedOutputHead(current.directory, pin);
        const patch = {
          outputJournalBinding: admission!.binding,
          outputJournalHead: head,
          ...(admission!.storage ? { outputJournalStorage: admission!.storage } : {}),
        };
        this.persistProof(patch);
        Object.assign(this.location.state, patch);
        // Admission may have added physical manifest proofs; cache its new stamp.
        this.verifiedStamp = fileStamp(output);
      }
    } finally {
      releaseOutputResources(
        () => storage?.close(),
        () => {
          if (fd !== undefined) closeSync(fd);
        },
        () => {
          if (base) closeSync(base.fd);
        },
        () => release?.(),
      );
    }
  }
  private assertOwner(allowUnpinned = false): ReturnType<typeof sessionLocation> {
    const memo = this.ownerMemo;
    if (memo && (allowUnpinned || this.position !== undefined)) {
      const key = ownerKey(this.location, memo.current.state);
      if (key.base === memo.key.base && key.head === memo.key.head) return memo.current;
    }
    const key = ownerKey(this.location, memo?.current.state ?? this.location.state);
    this.ownerMemo = undefined;
    this.headerMemo = undefined;
    const current = this.verifyOwner(allowUnpinned);
    // An unpinned admission proof says nothing about a later pinned watermark.
    if (!allowUnpinned && this.position !== undefined) this.ownerMemo = { key, current };
    return current;
  }
  private verifyOwner(allowUnpinned: boolean): ReturnType<typeof sessionLocation> {
    const current = sessionLocation(this.location.root, this.location.state.sessionId!);
    if (current.state.outputRecoveryIncomplete)
      throw new JournalError(
        "incomplete",
        "Session output recovery is incomplete; repair is required",
      );
    if (
      current.stat.dev !== this.location.stat.dev ||
      current.stat.ino !== this.location.stat.ino ||
      current.state.startedAt !== this.location.state.startedAt ||
      (typeof this.owner === "string" && current.state.runId !== this.owner)
    )
      invalid("Output owner was superseded or deleted");
    if (
      this.identityPin !== undefined &&
      current.state.outputJournalIdentity !== this.identityPin &&
      !(allowUnpinned && current.state.outputJournalIdentity === undefined)
    )
      invalid("Output journal identity pin was removed or replaced");
    if (!allowUnpinned && this.position !== undefined) {
      if (
        !isDeepStrictEqual(
          current.state.outputJournalBinding,
          this.location.state.outputJournalBinding,
        )
      )
        invalid("Output journal Session binding changed");
      const pin = current.state.outputJournalHead;
      // The head block can advance. Its admission pin cannot. A state-only
      // rewrite does not change the payload stamp or force another scan.
      if (!pin || !isDeepStrictEqual(pin, this.location.state.outputJournalHead))
        throw new JournalError("incomplete", "Published output watermark was removed or replaced");
      const head = readPublishedOutputHead(current.directory, pin);
      const position = cursor(
        Buffer.from(JSON.stringify(head)).toString("base64url"),
        this.identity,
      );
      if (
        position.sequence < this.position.sequence ||
        position.offset < this.position.offset ||
        (position.sequence === this.position.sequence &&
          (position.offset !== this.position.offset || position.hash !== this.position.hash))
      )
        throw new JournalError("incomplete", "Published output watermark was removed or replaced");
      this.observedHead = position;
    }
    return current;
  }
  private persistPin(pin: string): void {
    this.persistProof({ outputJournalIdentity: pin });
  }
  private persistHead(
    position: Position,
    admission?: { binding: OutputJournalBinding; storage?: OutputStoragePin },
    // A caller that has just verified ownership under the same state lock may
    // pass that result instead of re-reading state.json and the head again.
    verified?: ReturnType<typeof sessionLocation>,
  ): void {
    const current = verified ?? this.assertOwner(true);
    const head = { version: 1 as const, identity: this.identity, ...position };
    const pin = current.state.outputJournalHead;
    if (pin?.version === 2 || pin?.version === 3) {
      const written = updatePublishedOutputHead(current.directory, pin, head);
      this.observedHead = position;
      if (this.ownerMemo?.current === current)
        this.ownerMemo.key = { ...this.ownerMemo.key, head: written };
    } else {
      const next = initializePublishedOutputHead(current.directory, head);
      const patch = {
        outputJournalHead: next,
        ...(admission ? { outputJournalBinding: admission.binding } : {}),
        ...(admission?.storage ? { outputJournalStorage: admission.storage } : {}),
      };
      this.persistProof(patch);
      Object.assign(this.location.state, patch);
    }
  }
  private persistProof(patch: Partial<ReturnType<typeof sessionLocation>["state"]>): void {
    const proof = ownerKey(this.location, this.location.state);
    const current = this.assertOwner(true);
    this.ownerMemo = undefined;
    this.headerMemo = undefined;
    const temporary = join(this.location.directory, `.output-pin-${randomUUID()}.tmp`);
    const fd = openRegular(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    let staged: BigIntStats | undefined;
    try {
      try {
        staged = fstatSync(fd, { bigint: true });
        this.write(fd, JSON.stringify({ ...current.state, ...patch }) + "\n", 0);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // A late failure receipt or a replaced Session must survive a pin flush.
      if (!isDeepStrictEqual(proof, ownerKey(this.location, this.location.state)))
        invalid("Output owner changed while staging the proof");
      replaceFileAtomically(temporary, this.location.statePath, staged);
      staged = undefined;
      if (process.platform !== "win32") {
        const dir = openSync(this.location.directory, constants.O_RDONLY);
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      }
    } finally {
      try {
        if (staged && isStagedFile(temporary, staged)) unlinkSync(temporary);
      } catch {
        // Preserve the primary pin/flush failure. Any leftover bounded private
        // temporary file remains inside this Session's deletion boundary.
      }
    }
  }
  private write(fd: number, text: string, offset: number): void {
    const data = Buffer.from(text);
    let written = 0;
    while (written < data.length) {
      const n = writeSync(fd, data, written, data.length - written, offset + written);
      if (!n) throw new Error("Output journal write made no progress");
      written += n;
    }
  }
  private archiveSealed(
    storage: SegmentedOutputFile,
    current: ReturnType<typeof sessionLocation>,
    ranges: SealedOutputRange[],
  ): HistoryArchiveProgress {
    const progress = storage.manifest.archive;
    return appendHistoryArchive({
      directory: current.directory,
      sessionId: current.state.sessionId!,
      identity: this.identity,
      output: storage,
      progress,
      ranges,
    });
  }
  /**
   * After publication, still under the state lock: archive the oldest sealed
   * range not archived yet (the one this append sealed, or an earlier failure)
   * and commit that progress to the manifest. A failure never fails the append
   * that is already published; the next append retries, and retention refuses
   * to retire the range until it succeeds. Returns the stamp to carry forward.
   */
  private archiveEarly(
    storage: SegmentedOutputFile,
    current: ReturnType<typeof sessionLocation>,
    written: string,
  ): string {
    try {
      const [oldest] = pendingOutputArchive(storage.manifest);
      if (!oldest) {
        this.archiveDeferred = undefined;
        return written;
      }
      commitOutputArchive(
        storage,
        current.directory,
        this.archiveSealed(storage, current, [oldest]),
      );
      this.archiveDeferred = undefined;
    } catch (error) {
      this.archiveDeferred = error;
    }
    try {
      // Only our own manifest write may differ from the stamp just published.
      const before = written.split("|");
      const after = storage.stamp().split("|");
      if (after.length === before.length && after.every((part, i) => i === 1 || part === before[i]))
        return after.join("|");
    } catch {
      // An unverifiable stamp makes the next append re-prove the prefix.
    }
    return written;
  }
  /** Why the oldest sealed range is not archived yet; every append retries it. */
  get historyArchiveDeferred(): unknown {
    return this.archiveDeferred;
  }
  append(event: StreamEvent): string {
    return this.appendBatch([event])[0];
  }
  /** All cursors become publishable only after the entire batch and head are durable. */
  appendBatch(events: readonly StreamEvent[]): string[] {
    if (!events.length || events.length > 64) throw new Error("Invalid output batch bound");
    const values: Array<Pick<RecordValue, "event" | "fragment"> & { eventEnd: boolean }> = [];
    let bytes = 0;
    for (const event of events) {
      // Hidden, withheld and sensitive bodies stop here: neither the journal
      // nor anything derived from it (history archive, item reads) has them.
      const serialized = JSON.stringify({
        ...outputEventForJournal(event),
        outputCursor: undefined,
        outputRecovery: undefined,
      });
      const data = Buffer.from(serialized);
      bytes += data.length;
      if (data.length > MAX_EVENT_BYTES)
        throw new JournalError("incomplete", "Output event exceeds the 16 MiB recovery bound");
      if (events.length > 1 && bytes > 256 * 1024)
        throw new JournalError("incomplete", "Output batch exceeds its 256 KiB recovery bound");
      if (data.length <= CHUNK_BYTES)
        values.push({ event: JSON.parse(serialized), eventEnd: true });
      else {
        const id = randomUUID();
        const total = Math.ceil(data.length / CHUNK_BYTES);
        for (let index = 0; index < total; index++)
          values.push({
            fragment: {
              id,
              index,
              total,
              data: data
                .subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)
                .toString("base64"),
            },
            eventEnd: index === total - 1,
          });
      }
    }
    // As Codex's rollout writer: keep the records, reopen and write them once
    // more. Each attempt proves the owner and the committed prefix again.
    for (let retried = false; ; retried = true)
      try {
        return this.publishBatch(events, values);
      } catch (error) {
        const retriable = isRetriableOutputFailure(error);
        // Any other failure is left for the next append or owner to judge.
        if (!retriable) this.failedAppend = false;
        if (!retriable || retried) throw error;
      }
  }
  private publishBatch(
    events: readonly StreamEvent[],
    values: ReadonlyArray<Pick<RecordValue, "event" | "fragment"> & { eventEnd: boolean }>,
  ): string[] {
    const release = lockSyncWithBoundedRetry(this.location.statePath, {
      realpath: false,
      retries: 0,
    });
    let fd: number | undefined;
    let storage: SegmentedOutputFile | undefined;
    let activeFd: number | undefined;
    let targetPath = this.location.file;
    let committed = false;
    let writing = false;
    try {
      if (this.failedAppend) {
        this.ownerMemo = undefined;
        this.headerMemo = undefined;
      }
      const current = this.assertOwner();
      fd = this.burst.borrow(targetPath, true) ?? openRegular(targetPath, constants.O_RDWR);
      const stat = fstatSync(fd, { bigint: true });
      if (
        stat.dev !== this.fileIdentity.dev ||
        stat.ino !== this.fileIdentity.ino ||
        (!current.state.outputJournalStorage && stat.size < this.position.offset)
      )
        invalid("Output journal changed under its owner");
      // One descriptor observation supplies identity, length and stamp when
      // no header I/O or segment admission intervenes.
      const anchorStamp = stampOutputFileStats(stat);
      const cached =
        this.headerMemo?.stamp === anchorStamp && this.ownerMemo?.current === current
          ? this.headerMemo.loaded
          : undefined;
      const loaded = cached ?? readHeader(fd, current);
      if (current.state.outputJournalStorage)
        storage = new SegmentedOutputFile(
          fd,
          current.directory,
          current.file,
          loaded.start.offset,
          current.state.outputJournalStorage,
          loaded.identity,
          this.burst,
        );
      const output = storage ?? fd;
      if (this.failedAppend) {
        // Published in its place is that append itself, or what another writer went on with.
        const [line] = lines(output, this.position.offset, this.observedHead!.offset);
        const record = line && parseRecord(line, this.position).value;
        if (record && isDeepStrictEqual(record.run?.id ?? record.producer, this.owner))
          throw new JournalError("incomplete", "A failed append may already be published");
        this.failedAppend = false;
        // The stamp is ours to explain only after a full scan of the prefix.
        this.verifiedStamp = "";
      }
      let size = cached && !storage ? Number(stat.size) : outputSize(output);
      // Left by a write of ours that failed, or by a writer that died.
      if (size > this.observedHead!.offset) {
        this.position = cutUnpublishedTail(output, current, loaded, this.position);
        this.verifiedStamp = fileStamp(output);
        size = this.position.offset;
      }
      // Record the exact stamps used to verify the prefix, before rotation
      // can replace the view, seal its last segment and move the floor.
      let prior = storage ? new Map<string, string>() : undefined;
      const stamp = storage ? storage.stamp(prior) : cached ? anchorStamp : fileStamp(fd);
      if (
        stamp !== this.verifiedStamp ||
        size !== this.position.offset ||
        this.observedHead?.sequence !== this.position.sequence
      ) {
        // A local tool may have changed committed bytes without changing inode
        // or length. Ordinary owned appends carry their own completed stamp
        // forward, so only an unexpected stamp change requires a prefix scan.
        const verified = verifiedFile(output, this.location.file, loaded.start, size);
        if (!storage || this.position.sequence >= storage.floor.sequence)
          verifyPosition(output, this.position, verified, true);
        const published = publishedHead(output, current, loaded, verified);
        if (
          loaded.identity !== this.identity ||
          loaded.start.hash !== this.identityPin ||
          verified.head.offset !== size ||
          published.offset !== verified.head.offset ||
          published.hash !== verified.head.hash ||
          fileStamp(output) !== stamp
        )
          invalid("Output journal committed prefix changed under its owner");
        this.position = verified.head;
      }
      let next = this.position;
      const linesToWrite: string[] = [];
      const cursors: string[] = [];
      for (const { eventEnd, ...payload } of values) {
        const value: RecordValue = {
          version: 2,
          sequence: next.sequence + 1,
          ...(typeof this.owner === "string"
            ? { run: { id: this.owner } }
            : { producer: this.owner }),
          ...payload,
          previousHash: next.hash,
        };
        const hash = digest(JSON.stringify(value));
        const line = JSON.stringify({ ...value, hash }) + "\n";
        next = { sequence: value.sequence, offset: next.offset + Buffer.byteLength(line), hash };
        linesToWrite.push(line);
        if (eventEnd) cursors.push(token(this.identity, next));
      }
      const nextBytes = next.offset - this.position.offset;
      let reshaped = false;
      if (!storage && shouldSegmentOutput(this.position.offset, nextBytes)) {
        reshaped = true;
        const headPin = current.state.outputJournalHead!;
        const pin = initializeOutputStorage(
          fd,
          current.directory,
          this.identity,
          loaded.start,
          this.position,
          headPin,
          (pin) => this.persistProof({ outputJournalStorage: pin }),
        );
        // The first format barrier changes the anchor stamp itself. Re-prove
        // its bounded historical prefix once before trusting that new stamp.
        const migrated = fileStamp(fd);
        const header = readHeader(fd, current);
        if (
          header.identity !== this.identity ||
          header.start.hash !== this.identityPin ||
          !isDeepStrictEqual(scan(fd, header.start, this.position.offset), this.position)
        )
          invalid("Output prefix changed during migration");
        prior = new Map([[current.file, migrated]]);
        storage = new SegmentedOutputFile(
          fd,
          current.directory,
          current.file,
          loaded.start.offset,
          pin,
          this.identity,
          this.burst,
        );
      } else if (
        storage &&
        rotateOutputStorage(
          storage,
          current.directory,
          loaded.start.offset,
          this.position,
          nextBytes,
          // Retiring a range that was not archived early: archive it now or fail this append.
          this.archiveSealed.bind(this, storage, current),
        )
      ) {
        reshaped = true;
        const pin = storage.pin;
        storage.close();
        storage = undefined;
        storage = new SegmentedOutputFile(
          fd,
          current.directory,
          current.file,
          loaded.start.offset,
          pin,
          this.identity,
          this.burst,
        );
      }
      let target = fd,
        offset = this.position.offset;
      if (storage) {
        targetPath = join(current.directory, storage.manifest.segments.at(-1)!.name);
        const active = storage.active();
        activeFd = target = active.fd;
        offset -= active.start.offset;
      }
      writing = true;
      this.write(target, linesToWrite.join(""), offset);
      // Only the bytes and names we wrote can extend the verified prefix. A
      // later stamp might instead belong to a replacement or a damaged prefix.
      const written = fileStamp(storage ?? fd);
      if (storage && prior) storage.assertRetained(prior);
      const checkPayload = () => {
        if (storage) storage.assertNamed();
        if ((storage ? storage.stamp() : metadataStamp(targetPath)) !== written)
          invalid("Output payload changed during publication");
      };
      // Every published cursor covers fsync-completed records; terminal events
      // receive the same guarantee, rather than relying on eventual close.
      fsyncSync(target);
      const owner = this.assertOwner();
      if (
        this.observedHead?.sequence !== this.position.sequence ||
        !isDeepStrictEqual(storage?.pin, owner.state.outputJournalStorage)
      )
        invalid("Output publication changed during append");
      checkPayload();
      this.persistHead(next, undefined, owner);
      checkPayload();
      // The head flush can race a replacement, a repair or a failure receipt.
      // Do not return a cursor or extend either cache under a different proof.
      if (this.assertOwner() !== owner) invalid("Output owner changed during publication");
      for (const event of events)
        if (
          event.type === "session_user_message" &&
          !event.injected &&
          !(event as { agentId?: unknown }).agentId &&
          !["agent", "system", "policy"].includes(String(event.authority))
        )
          try {
            acknowledgeOutputCoverageAnchor(
              this.location.root,
              this.location.state.sessionId!,
              this.identityPin,
              event.clientMessageId,
            );
          } catch {
            // A failed acknowledgement retains pending/invalid coverage. This
            // observational proof must never revoke the next model run.
          }
      // `stamp` is the file identity observed (and, if needed, rescanned)
      // under this lock just before our write.
      const previous = this.position;
      this.position = next;
      this.verifiedStamp = storage ? this.archiveEarly(storage, current, written) : written;
      if (this.ownerMemo?.current === current)
        this.headerMemo = { stamp: storage ? fileStamp(fd) : written, loaded };
      extendVerifiedFile(this.location.file, stamp, previous, next, this.verifiedStamp, reshaped);
      this.burst.retain(targetPath, target);
      committed = true;
      return cursors;
    } finally {
      releaseOutputResources(
        () => {
          if (activeFd !== undefined) this.burst.release(targetPath, activeFd);
        },
        () => storage?.close(),
        () => {
          if (fd !== undefined) this.burst.release(this.location.file, fd);
        },
        () => {
          if (!committed) this.burst.clear();
          if (!committed && writing) this.failedAppend = true;
        },
        release,
      );
    }
  }
}
