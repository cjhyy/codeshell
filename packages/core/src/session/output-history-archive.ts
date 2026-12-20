/**
 * `history-archive.jsonl`: the folded form of output ranges that are sealed and
 * may later leave the journal. Append-only, one section per sealed range:
 *
 *   {"archive":"codeshell-history-archive","version":1,"kind":"begin",sessionId,identity,from}
 *   {"kind":"ops","ordinal":<sequence of the event's last record>,"ops":[...],"attachmentRefs":[...]}   (0..n)
 *   {"kind":"checkpoint","version":1,sessionId,identity,from,through,events,
 *    sha256:<of this section's bytes above>,previous:<hash of the prior checkpoint line>,
 *    texts,foldState}
 *
 * Operations are the item fold's own output. Only a text append is re-encoded,
 * so that a long stream stores its 64 KiB preview once instead of every delta.
 * The manifest pins the last checkpoint hash and the digest of each still-live
 * section including its checkpoint. Bytes beyond the committed length are an
 * unfinished attempt. Only file references, never original events, accompany ops.
 */
import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync } from "node:fs";
import { join } from "node:path";
import {
  appendLargeText,
  applyFoldOps,
  createFoldState,
  parseFoldState,
  serializeFoldState,
  sessionItemLimits,
  type FoldEvent,
  type FoldInput,
  type FoldOp,
  type FoldSnapshot,
  type FoldState,
} from "./item-fold/index.js";
import { turnItems } from "./item-fold/apply.js";
import type { LargeText } from "./item-fold/types.js";
import { utf8Length } from "./item-fold/utf8.js";
import {
  foldHistoryEvent,
  validHistoryAttachmentRefs,
  type HistoryAttachmentRef,
} from "./output-history-attachments.js";
import { outputHistoryEvents } from "./output-history-events.js";
import {
  lines,
  MAX_RECORD_BYTES,
  parseRecord,
  type OutputFile,
  type RecordValue,
} from "./output-journal-records.js";
import {
  HISTORY_ARCHIVE_NAME,
  matchesOutputFile,
  openOutputFile,
  sameOutputPosition as same,
  syncOutputDirectory,
  validOutputPosition as valid,
  writeOutputFile,
  type OutputArchiveProgress,
  type OutputPosition,
  type SealedOutputRange,
} from "./output-journal-storage.js";
import { capturePersistentFileIdentity } from "./persistent-file-identity.js";

export { HISTORY_ARCHIVE_NAME };
export type HistoryArchiveProgress = OutputArchiveProgress;

/** Restore cursor for the projector. Only the retired prefix has been applied. */
export interface HistoryArchiveReplay {
  foldState: string;
  /** Exclusive archive byte offset immediately after the floor checkpoint. */
  archivedThrough: number;
  /** Applied batches, excluding still-retained sections. */
  batches: number;
  /** Entire verified archive, including sections still in the journal. */
  sections: number;
  bytes: number;
}
const FORMAT = "codeshell-history-archive";
/** The folded operations of one event (itself at most 16 MiB), or one checkpoint. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const IO_BYTES = 1024 * 1024;
const FIRST = "0".repeat(64);
const HASH = /^[a-f0-9]{64}$/;

/**
 * `gap`: the retired prefix has no archive record. `damaged`: the file does
 * not match what the manifest committed. Neither is ever an empty history.
 */
export class HistoryArchiveError extends Error {
  constructor(
    readonly code: "gap" | "damaged",
    message: string,
  ) {
    super(message);
  }
}
const damaged = (message: string) => new HistoryArchiveError("damaged", message);

/**
 * A text append as archived. Without `cut` it is the fold's own operation
 * (`offset` is the text's length so far). With `cut` the preview is full:
 * `delta` is only what the preview still took, after dropping `trim` trailing
 * UTF-16 units of it, and the remaining fields are the text's new measures.
 */
export type ArchivedTextAppend = Extract<FoldOp, { op: "appendItem" }> & {
  cut?: Pick<LargeText, "totalLength" | "utf16Length" | "trailingHighSurrogate"> & {
    trim?: number;
  };
};
export type ArchivedFoldOp = Exclude<FoldOp, { op: "appendItem" }> | ArchivedTextAppend;
export interface HistoryArchiveBatch {
  /** Journal sequence of the last record of the event these operations come from. */
  ordinal: number;
  ops: ArchivedFoldOp[];
  /** Never include these in public items or snapshots. */
  attachmentRefs: HistoryAttachmentRef[];
}

/** Length and tail of one open text, enough to continue it without its body. */
interface TextMeasure {
  turnId: string;
  itemId: string;
  /** UTF-16 units and UTF-8 bytes of the full text. */
  units: number;
  bytes: number;
  /** The 64 KiB preview is full. */
  cut?: true;
  /** A trailing high surrogate, which the next delta may complete. */
  tail?: string;
}
const isHigh = (unit: string) => unit >= "\ud800" && unit <= "\udbff";
const key = (turnId: string, itemId: string) => JSON.stringify([turnId, itemId]);

function measure(turnId: string, itemId: string, text: LargeText): TextMeasure {
  const last = text.text.slice(-1);
  const high = text.truncated ? text.trailingHighSurrogate === true : isHigh(last);
  return {
    turnId,
    itemId,
    units: text.truncated
      ? (text.utf16Length ?? text.totalLength ?? text.text.length)
      : text.text.length,
    bytes: (text.truncated ? text.totalLength : undefined) ?? utf8Length(text.text),
    ...(text.truncated ? { cut: true as const } : {}),
    ...(high ? { tail: text.truncated ? "\ud800" : last } : {}),
  };
}

/**
 * Re-encodes text appends against the measures of the texts still open. The
 * arithmetic is `appendLargeText` itself, run on a stand-in that has the real
 * text's lengths and tail but not its body.
 */
export class ArchivedTexts {
  private readonly open = new Map<string, TextMeasure>();
  constructor(stored: readonly TextMeasure[] = []) {
    for (const entry of stored) {
      if (
        typeof entry?.turnId !== "string" ||
        typeof entry.itemId !== "string" ||
        !Number.isSafeInteger(entry.units) ||
        !Number.isSafeInteger(entry.bytes) ||
        entry.units < 0 ||
        entry.bytes < entry.units ||
        (entry.tail !== undefined && (typeof entry.tail !== "string" || entry.tail.length !== 1))
      )
        throw damaged("Invalid archived text measure");
      this.open.set(key(entry.turnId, entry.itemId), { ...entry });
    }
  }

  convert(op: FoldOp): ArchivedFoldOp {
    if (op.op === "upsertItem") {
      const { item } = op;
      if (item.type === "agentMessage" || item.type === "reasoning")
        this.open.set(key(item.turnId, item.itemId), measure(item.turnId, item.itemId, item.text));
    } else if (op.op === "patchItem") {
      const text = op.fields.text as LargeText | undefined;
      const id = key(op.turnId, op.itemId);
      if (this.open.has(id) && text && typeof text.text === "string")
        this.open.set(id, measure(op.turnId, op.itemId, text));
    } else if (op.op === "removeItems") {
      for (const itemId of op.itemIds) this.open.delete(key(op.turnId, itemId));
    } else if (op.op === "appendItem") return this.append(op);
    return op;
  }

  private append(op: Extract<FoldOp, { op: "appendItem" }>): ArchivedTextAppend {
    const entry = this.open.get(key(op.turnId, op.itemId));
    if (!entry) throw new Error("A text append has no open archived item");
    if (op.offset > entry.units) throw new RangeError("Missing text before delta");
    const fresh = op.delta.slice(entry.units - op.offset);
    const plain = { ...op, offset: entry.units, delta: fresh };
    if (!fresh) return plain;
    const last = fresh.slice(-1);
    const tail = entry.cut ? "" : (entry.tail ?? "");
    let kept = "";
    let trim = 0;
    if (entry.cut) {
      // Nothing more is kept, so only the lengths move: the bytes of the new
      // units, less the two a completed surrogate pair saves. The unit test
      // holds this to `appendLargeText` for every append of a full preview.
      const low = fresh.charCodeAt(0) >= 0xdc00 && fresh.charCodeAt(0) <= 0xdfff;
      entry.bytes += Buffer.byteLength(fresh) - (entry.tail && low ? 2 : 0);
    } else {
      const next = appendLargeText(
        { text: tail, totalLength: entry.bytes, utf16Length: entry.units },
        op.offset,
        op.delta,
      );
      entry.bytes = next.totalLength ?? utf8Length(next.text);
      // A pair that no longer fits takes its already stored first half with it.
      trim = next.text.startsWith(tail) ? 0 : tail.length;
      kept = trim ? next.text : next.text.slice(tail.length);
    }
    entry.units += fresh.length;
    if (isHigh(last)) entry.tail = last;
    else delete entry.tail;
    if (!entry.cut && entry.bytes <= sessionItemLimits.largeField) return plain;
    entry.cut = true;
    return {
      ...plain,
      delta: kept,
      cut: {
        totalLength: entry.bytes,
        ...(entry.units !== entry.bytes ? { utf16Length: entry.units } : {}),
        ...(entry.tail ? { trailingHighSurrogate: true as const } : {}),
        ...(trim ? { trim } : {}),
      },
    };
  }

  /** What a later range needs: the texts the fold can still append to. */
  checkpoint(state: FoldState): TextMeasure[] {
    const live = new Set<string>();
    for (const owner of [...Object.values(state.turns), ...Object.values(state.agents)])
      for (const text of [owner.scope.text, owner.scope.reasoning]) if (text) live.add(text.itemId);
    for (const [id, entry] of this.open) if (!live.has(entry.itemId)) this.open.delete(id);
    return [...this.open.values()].map((entry) => ({ ...entry }));
  }

  get size(): number {
    return this.open.size;
  }
}

/** The text an archived append leaves; a `cut` append needs the preview only. */
export function archivedText(current: LargeText, op: ArchivedTextAppend): LargeText {
  if (!op.cut) return appendLargeText(current, op.offset, op.delta);
  const held = current.utf16Length ?? current.totalLength ?? current.text.length;
  if (held !== op.offset) throw new RangeError("Archived text append does not continue its item");
  const { trim = 0, totalLength, utf16Length, trailingHighSurrogate } = op.cut;
  return {
    text: current.text.slice(0, current.text.length - trim) + op.delta,
    truncated: true,
    totalLength,
    ...(utf16Length !== undefined ? { utf16Length } : {}),
    ...(trailingHighSurrogate ? { trailingHighSurrogate: true as const } : {}),
  };
}

/** `applyFoldOps` for archived operations. The index projector follows the same rule. */
export function applyHistoryArchiveOps(
  snapshot: FoldSnapshot,
  ops: readonly ArchivedFoldOp[],
): FoldSnapshot {
  for (const op of ops) {
    if (op.op !== "appendItem" || !op.cut) {
      applyFoldOps(snapshot, [op]);
      continue;
    }
    const items = turnItems(snapshot, op.turnId);
    const item = items?.[op.itemId];
    if (
      !items ||
      !item ||
      item.updatedOrdinal > op.updatedOrdinal ||
      (item.type !== "agentMessage" && item.type !== "reasoning")
    )
      continue;
    items[op.itemId] = {
      ...item,
      text: archivedText(item.text, op),
      updatedOrdinal: Math.max(item.updatedOrdinal, op.updatedOrdinal),
    };
  }
  return snapshot;
}

function assertNamed(path: string, fd: number): void {
  const named = lstatSync(path),
    opened = fstatSync(fd);
  if (
    named.isSymbolicLink() ||
    !named.isFile() ||
    named.dev !== opened.dev ||
    named.ino !== opened.ino ||
    opened.nlink !== 1
  )
    throw damaged("History archive was replaced");
}

/** Whole events of one sealed range, with the range's own hash chain re-verified. */
function* sealedEvents(output: OutputFile, range: SealedOutputRange): Generator<FoldInput> {
  let current = range.from;
  let group: RecordValue[] = [];
  for (const line of lines(
    output,
    range.from.offset,
    range.through.offset,
    MAX_RECORD_BYTES,
    IO_BYTES,
  )) {
    const parsed = parseRecord(line, current);
    current = parsed.position;
    group.push(parsed.value);
    const part = parsed.value.fragment;
    if (part && group.length < part.total) continue;
    const events = outputHistoryEvents(group);
    if (events.length !== 1) throw new Error("Sealed output range has a damaged event");
    group = [];
    yield { event: events[0] as FoldEvent, ordinal: current.sequence };
  }
  if (group.length || !same(current, range.through))
    throw new Error("Sealed output range does not end at its recorded boundary");
}

class SectionWriter {
  private readonly pending: Buffer[] = [];
  private buffered = 0;
  private sha = createHash("sha256");
  constructor(
    private readonly fd: number,
    private offset: number,
  ) {}
  get position(): number {
    return this.offset + this.buffered;
  }
  /** Returns where the line starts and its own hash. */
  line(value: unknown): { offset: number; sha256: string } {
    const data = Buffer.from(JSON.stringify(value) + "\n");
    if (data.length > MAX_LINE_BYTES) throw new Error("History archive record exceeds its bound");
    const at = this.position;
    this.sha.update(data);
    this.pending.push(data);
    this.buffered += data.length;
    if (this.buffered >= IO_BYTES) this.flush();
    return { offset: at, sha256: createHash("sha256").update(data).digest("hex") };
  }
  /** The checkpoint commits the preceding records. The manifest commits both. */
  payloadDigest(): string {
    return this.sha.copy().digest("hex");
  }
  seal(): string {
    const value = this.sha.digest("hex");
    this.sha = createHash("sha256");
    return value;
  }
  flush(): void {
    if (!this.buffered) return;
    writeOutputFile(this.fd, Buffer.concat(this.pending, this.buffered), this.offset);
    this.offset += this.buffered;
    this.pending.length = 0;
    this.buffered = 0;
  }
}

interface Checkpoint {
  kind: "checkpoint";
  version: 1;
  sessionId: string;
  identity: string;
  from: OutputPosition;
  through: OutputPosition;
  events: number;
  sha256: string;
  previous: string;
  texts: TextMeasure[];
  foldState: string;
}
function checkpointOf(value: any, sessionId: string, identity: string): Checkpoint {
  if (
    value?.kind !== "checkpoint" ||
    value.version !== 1 ||
    value.sessionId !== sessionId ||
    value.identity !== identity ||
    !valid(value.from) ||
    !valid(value.through) ||
    value.through.sequence <= value.from.sequence ||
    !Number.isSafeInteger(value.events) ||
    !HASH.test(value.sha256) ||
    !HASH.test(value.previous) ||
    !Array.isArray(value.texts) ||
    typeof value.foldState !== "string"
  )
    throw damaged("History archive checkpoint is invalid or belongs to another journal");
  return value as Checkpoint;
}

/**
 * Folds `ranges` (contiguous, continuing `progress`) into the archive and
 * makes the bytes durable. Nothing is committed until the caller writes the
 * returned progress into the segment manifest, under the same state lock.
 * Committed bytes are never rewritten; an earlier unfinished tail is reclaimed.
 */
export function appendHistoryArchive(options: {
  directory: string;
  sessionId: string;
  identity: string;
  /** A verified view holding every range. */
  output: OutputFile;
  progress?: HistoryArchiveProgress;
  ranges: readonly SealedOutputRange[];
}): HistoryArchiveProgress {
  const { directory, sessionId, identity, progress, ranges } = options;
  if (!ranges.length || (progress && !same(ranges[0]!.from, progress.through)))
    throw new Error("Sealed output ranges do not continue the history archive");
  const path = join(directory, HISTORY_ARCHIVE_NAME);
  let fd: number;
  if (progress) fd = openOutputFile(path, constants.O_RDWR);
  else
    try {
      fd = openOutputFile(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      fd = openOutputFile(path, constants.O_RDWR);
    }
  try {
    const at = fstatSync(fd);
    assertNamed(path, fd);
    if (progress && (!matchesOutputFile(path, progress.file, at) || at.size < progress.bytes))
      throw damaged("History archive was lost, truncated or replaced");
    const out = new SectionWriter(fd, progress?.bytes ?? 0);
    let state = createFoldState(sessionId);
    let texts = new ArchivedTexts();
    let previous = FIRST;
    if (progress) {
      const stored = readCommittedCheckpoint(fd, progress, sessionId, identity);
      state = parseFoldState(stored.foldState, sessionId);
      texts = new ArchivedTexts(stored.texts);
      previous = progress.checkpoint.sha256;
    }
    if (at.size > out.position) ftruncateSync(fd, out.position);
    const retained = [...(progress?.retained ?? [])];
    let through = ranges[0]!.from;
    let checkpoint = progress?.checkpoint;
    for (const range of ranges) {
      if (!same(range.from, through) || range.through.sequence <= range.from.sequence)
        throw new Error("Sealed output ranges are not contiguous");
      const offset = out.position;
      out.line({
        archive: FORMAT,
        version: 1,
        kind: "begin",
        sessionId,
        identity,
        from: range.from,
      });
      let events = 0;
      for (const input of sealedEvents(options.output, range)) {
        events++;
        const batch = foldHistoryEvent(state, input);
        if (batch.ops.length)
          out.line({ kind: "ops", ...batch, ops: batch.ops.map((op) => texts.convert(op)) });
        if (texts.size > 4096) texts.checkpoint(state);
      }
      const stored: Checkpoint = {
        kind: "checkpoint",
        version: 1,
        sessionId,
        identity,
        from: range.from,
        through: range.through,
        events,
        sha256: out.payloadDigest(),
        previous,
        texts: texts.checkpoint(state),
        foldState: serializeFoldState(state),
      };
      checkpoint = out.line(stored);
      retained.push({ ...range, offset, sha256: out.seal() });
      previous = checkpoint.sha256;
      through = range.through;
    }
    out.flush();
    fsyncSync(fd);
    // A retry may have reused a file left by a failed first publication.
    if (!progress) syncOutputDirectory(directory);
    assertNamed(path, fd);
    return {
      version: 1,
      file: progress?.file ?? {
        dev: at.dev,
        ino: at.ino,
        stable: capturePersistentFileIdentity(path, at),
      },
      start: progress?.start ?? ranges[0]!.from,
      through,
      bytes: out.position,
      retained,
      checkpoint: checkpoint!,
      sections: (progress?.sections ?? 0) + ranges.length,
    };
  } finally {
    closeSync(fd);
  }
}

function readCommittedCheckpoint(
  fd: number,
  progress: HistoryArchiveProgress,
  sessionId: string,
  identity: string,
): Checkpoint {
  const length = progress.bytes - progress.checkpoint.offset;
  if (length > MAX_LINE_BYTES + 1) throw damaged("History archive checkpoint exceeds its bound");
  let stored: Checkpoint | undefined;
  for (const line of lines(fd, progress.checkpoint.offset, progress.bytes, MAX_LINE_BYTES, length))
    if (
      !stored &&
      line.end === progress.bytes &&
      createHash("sha256").update(line.raw).digest("hex") === progress.checkpoint.sha256
    )
      stored = checkpointOf(JSON.parse(line.text), sessionId, identity);
  if (!stored || !same(stored.through, progress.through))
    throw damaged("History archive no longer ends at its committed checkpoint");
  return stored;
}

/**
 * Streams the committed archive up to the checkpoint at exactly `floor`,
 * handing each archived event's operations to `apply` in order, and returns
 * that checkpoint's fold state. The whole committed file is verified against
 * the manifest (bindings, adjacency, section hashes, checkpoint chain), but
 * only at the end: when this throws, discard everything `apply` received.
 * Ranges after `floor` are still in the journal and are not replayed here.
 */
export function readHistoryArchive(options: {
  directory: string;
  sessionId: string;
  identity: string;
  progress: HistoryArchiveProgress;
  floor: OutputPosition;
  apply: (batch: HistoryArchiveBatch) => void;
}): HistoryArchiveReplay {
  const { progress, floor } = options;
  if (progress.start.sequence !== 0 || progress.through.sequence < floor.sequence)
    throw new HistoryArchiveError("gap", "History archive does not cover the retired prefix");
  const path = join(options.directory, HISTORY_ARCHIVE_NAME);
  let fd: number;
  try {
    fd = openOutputFile(path, constants.O_RDONLY);
  } catch (cause) {
    throw Object.assign(damaged("History archive is missing or not a regular file"), { cause });
  }
  try {
    return readArchiveDescriptor(fd, options, path);
  } finally {
    closeSync(fd);
  }
}

/** Offline repair owns and pins the descriptor. A bundle copy has its own inode. */
export function verifyHistoryArchiveDescriptor(
  fd: number,
  options: Omit<Parameters<typeof readHistoryArchive>[0], "directory" | "apply">,
): void {
  readArchiveDescriptor(fd, {
    ...options,
    floor: options.floor.sequence ? options.floor : options.progress.through,
    apply: () => {},
  });
}

function readArchiveDescriptor(
  fd: number,
  options: Omit<Parameters<typeof readHistoryArchive>[0], "directory">,
  path?: string,
): HistoryArchiveReplay {
  const { sessionId, identity, progress, floor } = options;
  // Offline verification must also prove the checkpoints used by later appends.
  const verifyAll = path === undefined;
  // The consumer's own failure is not evidence about the archive.
  let failure: { cause: unknown } | undefined;
  try {
    const at = fstatSync(fd);
    if (path) assertNamed(path, fd);
    if ((path && !matchesOutputFile(path, progress.file, at)) || at.size < progress.bytes)
      throw damaged("History archive was lost, truncated or replaced");
    let section: { from: OutputPosition; sha: Hash; last: number; offset: number } | undefined;
    const retired = progress.sections - progress.retained.length;
    if (retired < 0) throw damaged("Too many retained history archive sections");
    let archivedThrough = 0;
    let expected = progress.start;
    let previous = FIRST;
    let foldState: string | undefined;
    let sections = 0;
    let batches = 0;
    let lineStart = 0;
    let lastCheckpoint = -1;
    for (const line of lines(fd, 0, progress.bytes, MAX_LINE_BYTES, IO_BYTES)) {
      const value = JSON.parse(line.text);
      if (!section) {
        if (
          value?.archive !== FORMAT ||
          value.version !== 1 ||
          value.kind !== "begin" ||
          value.sessionId !== sessionId ||
          value.identity !== identity ||
          !valid(value.from) ||
          !same(value.from, expected)
        )
          throw damaged("History archive section does not continue this journal");
        section = {
          offset: lineStart,
          from: value.from,
          sha: createHash("sha256"),
          last: value.from.sequence,
        };
        section.sha.update(line.raw);
      } else if (value?.kind === "ops") {
        if (
          !Number.isSafeInteger(value.ordinal) ||
          value.ordinal <= section.last ||
          !Array.isArray(value.ops) ||
          !value.ops.length
        )
          throw damaged("History archive operations are out of order");
        if (!validHistoryAttachmentRefs(value.ordinal, value.ops, value.attachmentRefs))
          throw damaged("Invalid history archive attachment ownership");
        section.sha.update(line.raw);
        section.last = value.ordinal;
        if (foldState === undefined) {
          try {
            options.apply({
              ordinal: value.ordinal,
              ops: value.ops,
              attachmentRefs: value.attachmentRefs,
            });
          } catch (cause) {
            failure = { cause };
            throw cause;
          }
          batches++;
        }
      } else {
        const stored = checkpointOf(value, sessionId, identity);
        if (
          !same(stored.from, section.from) ||
          section.last > stored.through.sequence ||
          stored.sha256 !== section.sha.copy().digest("hex") ||
          stored.previous !== previous
        )
          throw damaged("History archive section failed its checkpoint");
        if (sections >= retired) {
          const proof = progress.retained[sections - retired];
          if (
            !proof ||
            proof.offset !== section.offset ||
            !same(proof.from, stored.from) ||
            !same(proof.through, stored.through) ||
            proof.sha256 !== section.sha.update(line.raw).digest("hex")
          )
            throw damaged("History archive does not match its retained section proof");
        }
        previous = createHash("sha256").update(line.raw).digest("hex");
        expected = stored.through;
        lastCheckpoint = lineStart;
        sections++;
        section = undefined;
        const atFloor = foldState === undefined && stored.through.sequence >= floor.sequence;
        if (atFloor) {
          if (!same(stored.through, floor))
            throw damaged("History archive has no checkpoint at the retention floor");
          foldState = stored.foldState;
          archivedThrough = line.end;
        }
        if (atFloor || verifyAll) parseFoldState(stored.foldState, sessionId);
        if (verifyAll) new ArchivedTexts(stored.texts);
      }
      lineStart = line.end;
    }
    if (
      section ||
      foldState === undefined ||
      lineStart !== progress.bytes ||
      sections !== progress.sections ||
      lastCheckpoint !== progress.checkpoint.offset ||
      previous !== progress.checkpoint.sha256 ||
      !same(expected, progress.through)
    )
      throw damaged("History archive does not match its committed progress");
    if (path) assertNamed(path, fd);
    return { foldState, archivedThrough, sections, batches, bytes: progress.bytes };
  } catch (cause) {
    if (cause instanceof HistoryArchiveError || failure) throw cause;
    throw Object.assign(damaged("History archive is unreadable"), { cause });
  }
}
