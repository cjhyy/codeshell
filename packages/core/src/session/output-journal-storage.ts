/** Bounded segmented storage retaining the original journal cursor domain. */
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { readDescriptorInto } from "../utils/bounded-file.js";
import {
  capturePersistentFileIdentity,
  isValidPersistentFileIdentity,
  matchesPersistentFileIdentity,
  type PersistentFileIdentity,
} from "./persistent-file-identity.js";
import { stampOutputDescriptor as stamp } from "./output-journal-file-stamp.js";

export interface OutputPosition {
  sequence: number;
  offset: number;
  hash: string;
}
export interface OutputStoragePin {
  version: 1;
  identity: string;
  file: { dev: number; ino: number; stable?: PersistentFileIdentity };
  origin: OutputPosition;
}
interface Segment {
  name: string;
  dev: number;
  ino: number;
  stable?: PersistentFileIdentity;
  start: OutputPosition;
  end?: OutputPosition;
}
/**
 * Committed progress of `history-archive.jsonl`. Bytes past `bytes` are an
 * unfinished attempt: readers ignore them and the next attempt reclaims them.
 */
export interface OutputArchiveProgress {
  version: 1;
  file: { dev: number; ino: number; stable?: PersistentFileIdentity };
  /** The journal start, unless a prefix was retired before any archive existed. */
  start: OutputPosition;
  through: OutputPosition;
  bytes: number;
  /** The last checkpoint line; its hash chains every earlier section. */
  checkpoint: { offset: number; sha256: string };
  sections: number;
  /** Only sections whose original records are still retained, in journal order. */
  retained: OutputArchiveSection[];
}
/** SHA-256 covers [offset, next offset or progress.bytes), including the checkpoint. */
export interface OutputArchiveSection extends SealedOutputRange {
  offset: number;
  sha256: string;
}
/** A whole-event range no append can change any more. */
export interface SealedOutputRange {
  from: OutputPosition;
  through: OutputPosition;
}
interface Manifest {
  version: 1;
  identity: string;
  origin: OutputPosition;
  floor: OutputPosition;
  anchor: { end: OutputPosition; retained: boolean };
  segments: Segment[];
  archive?: OutputArchiveProgress;
}
export const HISTORY_ARCHIVE_NAME = "history-archive.jsonl";
const NAME = "output-journal-segments.json";
const SEGMENT_NAME = /^output-segment-[a-f0-9-]{36}\.jsonl$/;
const MANIFEST_BYTES = 32 * 1024;
const SEGMENT_BYTES = 16 * 1024 * 1024; // Soft threshold; never split a whole event.
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;
const RETAINED_BYTES = 256 * 1024 * 1024;
// Reserve the bounded header/physical marker, manifest and publication block.
const PAYLOAD_BYTES = RETAINED_BYTES - 256 * 1024 - MANIFEST_BYTES - 4096;
const MAX_SEGMENTS = 16;
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const same = (a: OutputPosition, b: OutputPosition) =>
  a.sequence === b.sequence && a.offset === b.offset && a.hash === b.hash;
function valid(position: OutputPosition): boolean {
  return (
    !!position &&
    Number.isSafeInteger(position.sequence) &&
    position.sequence >= 0 &&
    Number.isSafeInteger(position.offset) &&
    position.offset >= 0 &&
    /^[a-f0-9]{64}$/.test(position.hash)
  );
}
function validArchive(archive: OutputArchiveProgress): boolean {
  return (
    archive.version === 1 &&
    Number.isSafeInteger(archive.file?.dev) &&
    Number.isSafeInteger(archive.file.ino) &&
    (archive.file.stable === undefined || isValidPersistentFileIdentity(archive.file.stable)) &&
    valid(archive.start) &&
    valid(archive.through) &&
    archive.through.sequence > archive.start.sequence &&
    Number.isSafeInteger(archive.sections) &&
    archive.sections > 0 &&
    Number.isSafeInteger(archive.bytes) &&
    Number.isSafeInteger(archive.checkpoint?.offset) &&
    archive.checkpoint.offset > 0 &&
    archive.checkpoint.offset < archive.bytes &&
    /^[a-f0-9]{64}$/.test(archive.checkpoint.sha256) &&
    Array.isArray(archive.retained) &&
    archive.retained.length <= MAX_SEGMENTS &&
    archive.retained.length <= archive.sections &&
    archive.retained.every(
      (section, i) =>
        valid(section?.from) &&
        valid(section.through) &&
        Number.isSafeInteger(section.offset) &&
        section.offset > (archive.retained[i - 1]?.offset ?? -1) &&
        section.offset < archive.checkpoint.offset &&
        /^[a-f0-9]{64}$/.test(section.sha256),
    )
  );
}
/** Persisted identities survive remounts; open-vs-name checks below stay boot-local. */
function matchesFile(
  path: string,
  pin: { dev: number; ino: number; stable?: PersistentFileIdentity },
  stat: Stats,
): boolean {
  return pin.stable !== undefined
    ? matchesPersistentFileIdentity(path, pin.stable, stat)
    : stat.dev === pin.dev && stat.ino === pin.ino;
}
function open(path: string, flags: number): number {
  const fd = openSync(
    path,
    flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Output segment is not a regular file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
function write(fd: number, data: Buffer, position = 0): void {
  let offset = 0;
  while (offset < data.length) {
    const count = writeSync(fd, data, offset, data.length - offset, position + offset);
    if (!count) throw new Error("Output storage write made no progress");
    offset += count;
  }
}
function directorySync(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function marker(identity: string): Buffer {
  // Actual historical parsers require sequence/runId/event/previousHash here.
  // This physical format barrier is never a logical output record or cursor.
  return Buffer.from(
    JSON.stringify({ storage: "codeshell-output-segments", version: 1, identity }) + "\n",
  );
}
/** A prepared, not-yet-admitted migration may still expose its earlier proved prefix. */
export function isOutputStorageBarrier(fd: number, position: number, identity: string): boolean {
  const barrier = marker(identity);
  if (fstatSync(fd).size !== position + barrier.length) return false;
  const data = Buffer.alloc(barrier.length);
  return readSync(fd, data, 0, data.length, position) === data.length && data.equals(barrier);
}
export function encodeOutputManifest(manifest: Manifest): Buffer {
  const text = JSON.stringify(manifest);
  const value = Buffer.from(JSON.stringify({ manifest, sha256: hash(text) }));
  if (value.length > MANIFEST_BYTES) throw new Error("Output storage manifest exceeds its bound");
  const block = Buffer.alloc(MANIFEST_BYTES, 0x20);
  value.copy(block);
  return block;
}
function writeManifest(fd: number, manifest: Manifest): void {
  const block = encodeOutputManifest(manifest);
  // A torn update is a damaged manifest, never a fallback to an older floor.
  write(fd, block);
  fsyncSync(fd);
}
function readManifest(fd: number, identity: string, pin: OutputStoragePin): Manifest {
  if (fstatSync(fd).size !== MANIFEST_BYTES)
    throw new Error("Output storage manifest was truncated");
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = stamp(fd);
    const block = Buffer.alloc(MANIFEST_BYTES);
    if (readDescriptorInto(fd, block, 0) !== block.length)
      throw new Error("Output storage manifest changed");
    if (before !== stamp(fd)) continue;
    if (fstatSync(fd).size !== MANIFEST_BYTES)
      throw new Error("Output storage manifest changed size");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(block));
    const manifest = value?.manifest as Manifest;
    if (
      !manifest ||
      manifest.version !== 1 ||
      manifest.identity !== identity ||
      !valid(manifest.origin) ||
      !same(manifest.origin, pin.origin) ||
      !valid(manifest.floor) ||
      !valid(manifest.anchor?.end) ||
      typeof manifest.anchor.retained !== "boolean" ||
      !Array.isArray(manifest.segments) ||
      !manifest.segments.length ||
      manifest.segments.length > MAX_SEGMENTS ||
      (manifest.archive !== undefined && !validArchive(manifest.archive)) ||
      value.sha256 !== hash(JSON.stringify(manifest))
    )
      throw new Error("Output storage manifest proof is damaged");
    return manifest;
  }
  throw new Error("Output storage manifest changed");
}
interface Region {
  fd: number;
  name: string;
  start: number;
  end: number;
  base: number;
}

/**
 * A single writer may issue many synchronous batches before yielding. Reopening
 * the growing payload for every batch can dominate both writes and fsync.
 * Retain only descriptors we just wrote successfully, never proofs or locks.
 * Other writers and readers always open their own files. A microtask drains
 * the retained set before the next event-loop turn.
 */
const MAX_BURST_FILES = 32;
let retainedFiles = 0;
export class OutputAppendFiles {
  private readonly files = new Map<string, number>();

  borrow(path: string, writable: boolean): number | undefined {
    const fd = this.files.get(path);
    if (fd === undefined) return;
    // A descriptor can survive unlink, chmod or replacement. Check the name
    // under the new state lease, including access for this particular use.
    const named = lstatSync(path, { bigint: true });
    const opened = fstatSync(fd, { bigint: true });
    if (!named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino)
      throw new Error("Output journal file was replaced during append");
    accessSync(path, constants.R_OK | (writable ? constants.W_OK : 0));
    return fd;
  }

  retain(path: string, fd: number): void {
    // Windows sharing rules can prevent other processes from moving files.
    // access(2) uses real IDs, whereas open(2) uses effective IDs.
    if (
      process.platform === "win32" ||
      process.getuid?.() !== process.geteuid?.() ||
      process.getgid?.() !== process.getegid?.() ||
      retainedFiles >= MAX_BURST_FILES ||
      this.files.has(path)
    )
      return;
    if (!this.files.size) queueMicrotask(() => this.clear());
    this.files.set(path, fd);
    retainedFiles++;
  }

  release(path: string, fd: number): void {
    if (this.files.get(path) !== fd) closeSync(fd);
  }

  forget(path: string): void {
    const fd = this.files.get(path);
    if (fd === undefined) return;
    this.files.delete(path);
    retainedFiles--;
    closeSync(fd);
  }

  clear(): void {
    for (const path of this.files.keys()) {
      try {
        this.forget(path);
      } catch {
        // Publication already completed both fsyncs. A deferred close cannot
        // undo it or be retried safely on a potentially reassigned fd.
        process.emitWarning("Could not close a retained output journal descriptor");
      }
    }
  }
}

/** A late close error must not strand other descriptors or the state lease. */
export function releaseOutputResources(...actions: Array<() => void>): void {
  const errors: unknown[] = [];
  for (const release of actions) {
    try {
      release();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Output journal cleanup failed");
}

/** The caller owns the anchor. A view closes only the segments it opened itself. */
export class SegmentedOutputFile {
  private readonly manifestFd: number;
  private closed = false;
  private readonly regions: Region[] = [];
  readonly manifest: Manifest;
  readonly floor: OutputPosition;
  readonly size: number;
  constructor(
    readonly anchorFd: number,
    private readonly directory: string,
    private readonly anchorPath: string,
    private readonly headerEnd: number,
    readonly pin: OutputStoragePin,
    identity: string,
    private readonly burst?: OutputAppendFiles,
  ) {
    if (
      pin.version !== 1 ||
      pin.identity !== identity ||
      !valid(pin.origin) ||
      !pin.file ||
      !Number.isSafeInteger(pin.file.dev) ||
      !Number.isSafeInteger(pin.file.ino) ||
      (pin.file.stable !== undefined && !isValidPersistentFileIdentity(pin.file.stable))
    )
      throw new Error("Invalid output storage admission pin");
    this.manifestFd = open(join(directory, NAME), constants.O_RDONLY);
    try {
      const at = fstatSync(this.manifestFd);
      if (!matchesFile(join(directory, NAME), pin.file, at))
        throw new Error("Output storage manifest was replaced");
      this.manifest = readManifest(this.manifestFd, identity, pin);
      this.floor = this.manifest.floor;
      const barrier = marker(identity);
      const matches = (position: number) => {
        const data = Buffer.alloc(barrier.length);
        return (
          readSync(anchorFd, data, 0, data.length, position) === data.length && data.equals(barrier)
        );
      };
      if (
        this.manifest.anchor.retained
          ? !matches(this.manifest.anchor.end.offset)
          : !matches(headerEnd) && !matches(this.manifest.anchor.end.offset)
      )
        throw new Error("Output storage legacy format barrier was lost");
      if (
        !this.manifest.anchor.retained &&
        (this.floor.sequence < this.manifest.anchor.end.sequence ||
          this.floor.offset < this.manifest.anchor.end.offset)
      )
        throw new Error("Output storage retention floor moved backwards");
      if (this.manifest.anchor.retained) {
        if (this.floor.sequence !== 0 || this.floor.offset !== headerEnd)
          throw new Error("Invalid retained anchor floor");
        this.regions.push({
          fd: anchorFd,
          name: anchorPath,
          start: headerEnd,
          end: this.manifest.anchor.end.offset,
          base: 0,
        });
      }
      let expected = this.manifest.anchor.retained ? this.manifest.anchor.end : this.floor;
      for (let index = 0; index < this.manifest.segments.length; index++) {
        const segment = this.manifest.segments[index]!;
        if (
          !SEGMENT_NAME.test(segment.name) ||
          !valid(segment.start) ||
          !same(segment.start, expected) ||
          !Number.isSafeInteger(segment.dev) ||
          !Number.isSafeInteger(segment.ino) ||
          (segment.stable !== undefined && !isValidPersistentFileIdentity(segment.stable)) ||
          (index === this.manifest.segments.length - 1
            ? segment.end !== undefined
            : !valid(segment.end!))
        )
          throw new Error("Output segment chain is damaged");
        const path = join(directory, segment.name);
        const fd = this.burst?.borrow(path, false) ?? open(path, constants.O_RDONLY);
        const region = {
          fd,
          name: path,
          start: segment.start.offset,
          end: segment.start.offset,
          base: segment.start.offset,
        };
        this.regions.push(region);
        const stat = fstatSync(fd);
        region.end += stat.size;
        if (
          !matchesFile(path, segment, stat) ||
          stat.size > MAX_SEGMENT_BYTES ||
          (segment.end &&
            (segment.end.offset !== segment.start.offset + stat.size ||
              segment.end.sequence < segment.start.sequence))
        )
          throw new Error("Output segment was lost, truncated or replaced");
        if (segment.end) expected = segment.end;
      }
      if (this.manifest.archive) pendingOutputArchive(this.manifest);
      this.size = this.regions.at(-1)!.end;
      if (this.size - this.floor.offset > PAYLOAD_BYTES)
        throw new Error("Output retained storage exceeds its bound");
      this.assertNamed();
    } catch (cause) {
      this.close();
      throw cause;
    }
  }
  read(buffer: Buffer, offset: number, length: number, position: number): number {
    if (position < this.floor.offset)
      throw Object.assign(new Error("Output cursor retention expired"), {
        code: "CODESHELL_OUTPUT_RETENTION_EXPIRED",
      });
    let region = this.regions.find((item) => position >= item.start && position < item.end);
    let end = region?.end;
    if (!region) {
      // currentSize() can observe a durable append after this view opened its
      // descriptors. Closed regions keep their manifest bounds; only the last
      // active descriptor can extend, and only by bytes really present there.
      // Otherwise the newer scan bound would hit an artificial EOF at the
      // constructor's older active size and invalidate an intact frozen cursor.
      const active = this.regions.at(-1)!;
      const currentEnd = this.currentSize();
      if (position >= active.end && position < currentEnd) {
        region = active;
        end = currentEnd;
      }
    }
    if (!region) return 0;
    return readSync(
      region.fd,
      buffer,
      offset,
      Math.min(length, end! - position),
      position - region.base,
    );
  }
  stamp(retained?: Map<string, string>): string {
    return [
      stamp(this.anchorFd),
      stamp(this.manifestFd),
      ...this.regions.map(({ name, fd }) => {
        const value = stamp(fd);
        retained?.set(name, value);
        return value;
      }),
    ].join("|");
  }
  assertRetained(prior: ReadonlyMap<string, string>): void {
    // Only the last segment can receive new records. Removed regions (including
    // a retired anchor) no longer contribute to the retained prefix.
    for (const region of this.regions.slice(0, -1)) {
      if (prior.get(region.name) !== stamp(region.fd))
        throw new Error("Retained output changed during append");
    }
  }
  currentSize(): number {
    const last = this.regions.at(-1)!;
    return last.base + fstatSync(last.fd).size;
  }
  assertNamed(): void {
    for (const [path, fd] of [
      [join(this.directory, NAME), this.manifestFd],
      [this.anchorPath, this.anchorFd],
      ...this.regions.map((item) => [item.name, item.fd]),
    ] as [string, number][]) {
      const named = lstatSync(path),
        current = fstatSync(fd);
      if (
        named.isSymbolicLink() ||
        !named.isFile() ||
        named.dev !== current.dev ||
        named.ino !== current.ino
      )
        throw new Error("Output storage file was replaced during recovery");
    }
  }
  /** Resolve the active writable descriptor under state.lock. */
  active(): { fd: number; start: OutputPosition } {
    const segment = this.manifest.segments.at(-1)!;
    const path = join(this.directory, segment.name);
    const fd = this.burst?.borrow(path, true) ?? open(path, constants.O_RDWR);
    try {
      if (!matchesFile(path, segment, fstatSync(fd)))
        throw new Error("Active output segment was replaced");
      return { fd, start: segment.start };
    } catch (error) {
      this.release(path, fd);
      throw error;
    }
  }
  /** Give back a descriptor from active(); a retained one stays open. */
  release(path: string, fd: number): void {
    if (this.burst) this.burst.release(path, fd);
    else closeSync(fd);
  }
  retire(path: string): void {
    const index = this.regions.findIndex((region) => region.name === path);
    if (index >= 0) {
      const [region] = this.regions.splice(index, 1);
      this.release(path, region!.fd);
      this.burst?.forget(path);
    }
  }
  close(): void {
    // Rotation and its caller can both unwind after close throws. The fd
    // numbers may already have been reassigned by a subsequent open.
    if (this.closed) return;
    this.closed = true;
    const segments = this.regions.splice(0).filter((region) => region.fd !== this.anchorFd);
    releaseOutputResources(
      ...segments.map(
        ({ name, fd }) =>
          () =>
            this.release(name, fd),
      ),
      () => closeSync(this.manifestFd),
    );
  }
}

function createSegment(directory: string, start: OutputPosition): Segment {
  const name = `output-segment-${randomUUID()}.jsonl`;
  const fd = open(join(directory, name), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL);
  try {
    fsyncSync(fd);
    const at = fstatSync(fd);
    directorySync(directory);
    return {
      name,
      dev: at.dev,
      ino: at.ino,
      stable: capturePersistentFileIdentity(join(directory, name), at),
      start: { ...start },
    };
  } finally {
    closeSync(fd);
  }
}
/**
 * Remove what a first migration left when it stopped before any Session state
 * named its manifest. With the published head at the end of the anchor nothing
 * was published in a segment yet; one that holds bytes contradicts that.
 */
function discardUnadmittedStorage(directory: string): void {
  const names = readdirSync(directory).filter((name) => name === NAME || SEGMENT_NAME.test(name));
  for (const name of names) {
    const at = lstatSync(join(directory, name));
    if (!at.isFile() || (name !== NAME && at.size))
      throw new Error("Output segment exists without an admitted manifest");
  }
  for (const name of names) unlinkSync(join(directory, name));
}
/** Caller owns state.lock and has verified the complete published anchor. */
export function initializeOutputStorage(
  anchorFd: number,
  directory: string,
  identity: string,
  header: OutputPosition,
  head: OutputPosition,
  origin: OutputPosition,
  admit: (pin: OutputStoragePin) => void,
): OutputStoragePin {
  discardUnadmittedStorage(directory);
  const segment = createSegment(directory, head);
  const manifest: Manifest = {
    version: 1,
    identity,
    origin: { ...origin },
    floor: { ...header },
    anchor: { end: { ...head }, retained: true },
    segments: [segment],
  };
  const fd = open(join(directory, NAME), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL);
  try {
    writeManifest(fd, manifest);
    directorySync(directory);
    const barrier = marker(identity);
    write(anchorFd, barrier, head.offset);
    fsyncSync(anchorFd);
    const at = fstatSync(fd);
    const pin: OutputStoragePin = {
      version: 1,
      identity,
      origin: { ...origin },
      file: {
        dev: at.dev,
        ino: at.ino,
        stable: capturePersistentFileIdentity(join(directory, NAME), at),
      },
    };
    admit(pin);
    return pin;
  } finally {
    closeSync(fd);
  }
}
/**
 * Caller owns state.lock and has already verified the complete logical chain.
 * Upgrade physical proof only after every old pin still identifies its original file.
 */
export function admitPersistentOutputStorage(
  directory: string,
  pin: OutputStoragePin,
  identity: string,
): OutputStoragePin {
  const anchorPath = join(directory, "output-journal.jsonl");
  const anchor = open(anchorPath, constants.O_RDONLY);
  let view: SegmentedOutputFile | undefined;
  try {
    const header = Buffer.alloc(Math.min(fstatSync(anchor).size, 256 * 1024));
    const count = readSync(anchor, header, 0, header.length, 0);
    const newline = header.subarray(0, count).indexOf(10);
    if (newline < 0) throw new Error("Output storage anchor header is missing");
    view = new SegmentedOutputFile(anchor, directory, anchorPath, newline + 1, pin, identity);
    const manifest = structuredClone(view.manifest);
    let changed = false;
    for (const segment of manifest.segments) {
      if (segment.stable) continue;
      segment.stable = capturePersistentFileIdentity(join(directory, segment.name));
      changed = true;
    }
    const next: OutputStoragePin = {
      ...pin,
      file: {
        ...pin.file,
        stable: pin.file.stable ?? capturePersistentFileIdentity(join(directory, NAME)),
      },
    };
    if (changed) {
      view.assertNamed();
      const fd = open(join(directory, NAME), constants.O_RDWR);
      try {
        if (!matchesFile(join(directory, NAME), pin.file, fstatSync(fd)))
          throw new Error("Output storage manifest was replaced");
        writeManifest(fd, manifest);
        view.assertNamed();
      } finally {
        closeSync(fd);
      }
    }
    view.assertNamed();
    return next;
  } finally {
    releaseOutputResources(
      () => view?.close(),
      () => closeSync(anchor),
    );
  }
}
function sealedRanges(manifest: Manifest): SealedOutputRange[] {
  const ranges: SealedOutputRange[] = [];
  if (manifest.anchor.retained && manifest.anchor.end.sequence > manifest.floor.sequence)
    ranges.push({ from: manifest.floor, through: manifest.anchor.end });
  for (const segment of manifest.segments)
    if (segment.end) ranges.push({ from: segment.start, through: segment.end });
  return ranges;
}

/** The retained proofs must cover exactly the sealed prefix from floor to through. */
export function pendingOutputArchive(manifest: Manifest): SealedOutputRange[] {
  const ranges = sealedRanges(manifest);
  const progress = manifest.archive;
  if (!progress) {
    if (manifest.floor.sequence)
      throw new Error("Output history archive is missing its retired prefix");
    return ranges;
  }
  const { retained, through } = progress;
  if (
    !same(retained.at(-1)?.through ?? manifest.floor, through) ||
    retained.some((section, i) => {
      const range = ranges[i];
      return !range || !same(section.from, range.from) || !same(section.through, range.through);
    })
  )
    throw new Error("Output history archive does not match retained ranges");
  return ranges.slice(retained.length);
}

/**
 * Under state.lock, before even creating a segment. Hash exactly the sections
 * about to lose their originals, including their checkpoint lines. This also
 * re-reads a synchronous catch-up after fsync, independent of the callback.
 */
function verifyRetirement(directory: string, progress: OutputArchiveProgress, count: number): void {
  const path = join(directory, HISTORY_ARCHIVE_NAME);
  const fd = open(path, constants.O_RDONLY);
  try {
    const before = stamp(fd);
    const at = fstatSync(fd);
    if (at.nlink !== 1 || at.size < progress.bytes || !matchesFile(path, progress.file, at))
      throw new Error("Output history archive was lost, truncated or replaced");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let i = 0; i < count; i++) {
      const section = progress.retained[i]!;
      const end = progress.retained[i + 1]?.offset ?? progress.bytes;
      const sha = createHash("sha256");
      for (let pos = section.offset; pos < end; ) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, end - pos), pos);
        if (!n) throw new Error("Output history archive truncated during retirement");
        sha.update(buffer.subarray(0, n));
        pos += n;
      }
      if (sha.digest("hex") !== section.sha256)
        throw new Error("Output history archive section or checkpoint changed before retirement");
    }
    const named = lstatSync(path);
    if (!named.isFile() || named.dev !== at.dev || named.ino !== at.ino || stamp(fd) !== before)
      throw new Error("Output history archive changed during retirement");
  } finally {
    closeSync(fd);
  }
}
/** Caller owns state.lock and has made the archive payload durable. */
export function commitOutputArchive(
  view: SegmentedOutputFile,
  directory: string,
  archive: OutputArchiveProgress,
): void {
  const fd = open(join(directory, NAME), constants.O_RDWR);
  try {
    if (!matchesFile(join(directory, NAME), view.pin.file, fstatSync(fd)))
      throw new Error("Output storage manifest was replaced");
    writeManifest(fd, { ...view.manifest, archive });
    view.manifest.archive = archive;
  } finally {
    closeSync(fd);
  }
}
/**
 * Whole-event rotation. Durable floor precedes deletion; original anchor inode survives.
 * A range leaves the journal only after `archive` made its folded form durable;
 * this manifest write then commits that progress together with the new floor.
 */
export function rotateOutputStorage(
  view: SegmentedOutputFile,
  directory: string,
  headerEnd: number,
  head: OutputPosition,
  nextBytes: number,
  archive: (ranges: SealedOutputRange[]) => OutputArchiveProgress,
): boolean {
  const manifest = structuredClone(view.manifest);
  const active = manifest.segments.at(-1)!;
  if (
    head.offset - active.start.offset + nextBytes <= SEGMENT_BYTES ||
    head.offset === active.start.offset
  )
    return false;
  active.end = { ...head };
  const sealed = structuredClone(manifest);
  const removed: Segment[] = [];
  let retireAnchor = false;
  // The new active segment counts, but exists only once the retired prefix is archived.
  while (
    manifest.segments.length + 1 > MAX_SEGMENTS ||
    head.offset - manifest.floor.offset + nextBytes > PAYLOAD_BYTES
  ) {
    if (manifest.anchor.retained) {
      manifest.anchor.retained = false;
      manifest.floor = { ...manifest.anchor.end };
      retireAnchor = true;
    } else {
      const first = manifest.segments[0];
      if (!first?.end) throw new Error("Output event exceeds retained storage bound");
      removed.push(manifest.segments.shift()!);
      manifest.floor = { ...first.end };
    }
  }
  const floor = manifest.floor.sequence;
  if ((retireAnchor || removed.length) && floor > 0) {
    if (typeof archive !== "function")
      throw new Error("Output rotation requires a history archiver");
    const needed = pendingOutputArchive(sealed).filter((range) => range.through.sequence <= floor);
    if (needed.length) {
      sealed.archive = archive(needed);
      if (!sealed.archive || !validArchive(sealed.archive))
        throw new Error("Invalid output history archive progress");
      pendingOutputArchive(sealed);
    }
    const progress = sealed.archive;
    const retiring =
      progress?.retained.findIndex(({ through }) => same(through, manifest.floor)) ?? -1;
    if (!progress || retiring < 0)
      throw new Error("Output history archive does not cover the retention floor");
    verifyRetirement(directory, progress, retiring + 1);
    manifest.archive = { ...progress, retained: progress.retained.slice(retiring + 1) };
  }
  manifest.segments.push(createSegment(directory, head));
  const fd = open(join(directory, NAME), constants.O_RDWR);
  try {
    const at = fstatSync(fd);
    if (!matchesFile(join(directory, NAME), view.pin.file, at))
      throw new Error("Output storage manifest was replaced");
    writeManifest(fd, manifest);
    if (retireAnchor) {
      const barrier = marker(view.pin.identity);
      // Never expose a header-only anchor to a real historical parser, even
      // across kill/fault: durable rejecting bytes precede the first truncate.
      write(view.anchorFd, barrier, headerEnd);
      fsyncSync(view.anchorFd);
      ftruncateSync(view.anchorFd, headerEnd + barrier.length);
      fsyncSync(view.anchorFd);
    }
    for (const segment of removed) {
      const path = join(directory, segment.name),
        at = lstatSync(path);
      if (at.isSymbolicLink() || !matchesFile(path, segment, at))
        throw new Error("Retired output segment was replaced");
      unlinkSync(path);
      view.retire(path);
    }
    directorySync(directory);
    return true;
  } finally {
    closeSync(fd);
  }
}
export function shouldSegmentOutput(size: number, nextBytes: number): boolean {
  return size + nextBytes > SEGMENT_BYTES;
}
export {
  directorySync as syncOutputDirectory,
  matchesFile as matchesOutputFile,
  open as openOutputFile,
  same as sameOutputPosition,
  valid as validOutputPosition,
  write as writeOutputFile,
};
