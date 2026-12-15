import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { lstat, open } from "node:fs/promises";

/** Room-local history coordinates. These are never native Session/Run cursors. */
export interface RoomHistoryPage<T = unknown> {
  snapshotId: string;
  throughSeq: number;
  messages: T[];
  nextCursor?: string;
  complete: boolean;
}
export interface RoomHistoryRequest {
  sinceSeq?: number;
  cursor?: string;
  limit?: number;
}

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

function regular(path: string): Stats {
  return assertRegular(lstatSync(path));
}
function assertRegular(stat: Stats): Stats {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error("room history must be a private regular file");
  }
  return stat;
}
function stamp(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}
/** The device/inode of a file this call created, read from its own descriptor. */
export interface StagedIdentity {
  dev: number;
  ino: number;
}

export function stagedIdentity(fd: number): StagedIdentity {
  const { dev, ino } = fstatSync(fd);
  return { dev, ino };
}

function namesStaged(path: string, identity: StagedIdentity): boolean {
  const info = lstatSync(path);
  return info.isFile() && info.dev === identity.dev && info.ino === identity.ino;
}

/** Throws unless `path` still names the staged file. A check before rename, not an atomic CAS. */
export function assertStagedSync(path: string, identity: StagedIdentity): void {
  if (!namesStaged(path, identity)) throw new Error("staged room file was replaced before commit");
}

/** Failure cleanup: unlink `path` only while it still names the staged file. Never throws. */
export function discardStagedSync(path: string, identity: StagedIdentity | undefined): void {
  if (!identity) return;
  try {
    if (namesStaged(path, identity)) unlinkSync(path);
  } catch {
    /* the failure already being reported wins */
  }
}

/** Writes, flushes and closes `fd`; the first failure is the one thrown. */
export function writeFlushClose(fd: number, text: string): void {
  let failure: { error: unknown } | undefined;
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } catch (error) {
    failure = { error };
  }
  try {
    closeSync(fd);
  } catch (error) {
    failure ??= { error };
  }
  if (failure) throw failure.error;
}

/** Reads an open regular file, never allocating or reading past `maxBytes + 1`. */
export function readBoundedUtf8Fd(fd: number, maxBytes: number): string {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error("file exceeds the size limit");
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  while (total < buffer.byteLength) {
    const count = readSync(fd, buffer, total, buffer.byteLength - total, total);
    if (count === 0) break;
    total += count;
  }
  if (total > maxBytes) throw new Error("file exceeds the size limit");
  return buffer.subarray(0, total).toString("utf8");
}

function openRegular(path: string): number {
  const before = regular(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  if (stamp(before) !== stamp(fstatSync(fd))) {
    closeSync(fd);
    throw new Error("room history changed while opening");
  }
  return fd;
}
function readBlock(fd: number, offset: number, length: number): Buffer {
  const chunk = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const n = readSync(fd, chunk, count, length - count, offset + count);
    if (!n) throw new Error("room history was truncated while freezing");
    count += n;
  }
  return chunk;
}

function verifyFrozenPrefix(fd: number, path: string, initial: Stats, hashes: string[]): void {
  const after = fstatSync(fd);
  const named = regular(path);
  if (stamp(after) === stamp(initial) && stamp(named) === stamp(initial)) return;
  const appended = (s: Stats) =>
    s.dev === initial.dev && s.ino === initial.ino && s.size > initial.size;
  if (!appended(after) || !appended(named)) throw new Error("room history changed while freezing");
  // A resident CLI can append in another process while the reader freezes its
  // initial length. Only accept that append when the entire captured prefix
  // still matches the original private inode. New messages belong to the next snapshot.
  for (let i = 0; i < hashes.length; i++) {
    const offset = i * 65536;
    const chunk = readBlock(fd, offset, Math.min(65536, initial.size - offset));
    if (createHash("sha256").update(chunk).digest("hex") !== hashes[i])
      throw new Error("room history changed while freezing");
  }
  if (!appended(fstatSync(fd)) || !appended(regular(path)))
    throw new Error("room history changed while freezing");
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Bounded memory, strict complete records, exact physical offsets. */
function* lines(
  fd: number,
  start: number,
  end: number,
  hashes?: string[],
): Generator<{ text: string; end: number }> {
  let offset = start;
  let carry = Buffer.alloc(0);
  while (offset < end) {
    const blockStart = hashes ? Math.floor(offset / 65536) * 65536 : offset;
    const data = Buffer.allocUnsafe(Math.min(65536, end - blockStart));
    let total = 0;
    while (total < data.length) {
      const count = readSync(fd, data, total, data.length - total, blockStart + total);
      if (!count) throw new Error("room history was truncated while reading");
      total += count;
    }
    if (hashes && createHash("sha256").update(data).digest("hex") !== hashes[blockStart / 65536]) {
      throw new Error("room history snapshot checksum mismatch");
    }
    const available = data.subarray(offset - blockStart);
    const count = available.length;
    offset += count;
    const chunk = Buffer.concat([carry, available]);
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, from);
      if (newline < 0) break;
      if (newline - from > MAX_LINE) throw new Error("room history record exceeds size limit");
      yield {
        text: decoder.decode(chunk.subarray(from, newline)),
        end: offset - chunk.length + newline + 1,
      };
      from = newline + 1;
    }
    carry = Buffer.from(chunk.subarray(from));
    if (carry.length > MAX_LINE) throw new Error("room history record exceeds size limit");
  }
  if (carry.length) throw new Error("room history has an incomplete final record");
}

export function scanRoomHistory<T extends { seq: number }>(
  file: string,
  parse: (value: unknown) => T | undefined,
  visit?: (message: T) => void,
): number {
  const fd = openRegular(file);
  try {
    const before = fstatSync(fd);
    if (before.size > MAX_BYTES)
      throw new Error("room history exceeds 256 MiB; archive it before continuing");
    let seq = 0;
    for (const line of lines(fd, 0, before.size)) {
      const msg = parse(JSON.parse(line.text));
      if (!msg || msg.seq !== seq + 1)
        throw new Error(`room history is corrupt at sequence ${seq + 1}`);
      seq = msg.seq;
      visit?.(msg);
    }
    if (stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(regular(file))) {
      throw new Error("room history changed while scanning");
    }
    return seq;
  } finally {
    closeSync(fd);
  }
}

/** Same strict snapshot proof as scanRoomHistory, yielding between bounded reads. */
export async function scanRoomHistoryAsync<T extends { seq: number }>(
  file: string,
  parse: (value: unknown) => T | undefined,
  visit?: (message: T) => void,
): Promise<{ sequence: number; stamp: string }> {
  const initial = assertRegular(await lstat(file));
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = assertRegular(await handle.stat());
    if (stamp(initial) !== stamp(before)) throw new Error("room history changed while opening");
    if (before.size > MAX_BYTES)
      throw new Error("room history exceeds 256 MiB; archive it before continuing");
    let offset = 0,
      seq = 0,
      partialBytes = 0;
    let parts: Buffer[] = [];
    while (offset < before.size) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, before.size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) throw new Error("room history was truncated while reading");
      offset += bytesRead;
      let from = 0;
      while (from < bytesRead) {
        const next = chunk.indexOf(0x0a, from);
        const newline = next >= 0 && next < bytesRead ? next : -1;
        const end = newline < 0 ? bytesRead : newline;
        const piece = chunk.subarray(from, end);
        partialBytes += piece.length;
        if (partialBytes > MAX_LINE) throw new Error("room history record exceeds size limit");
        parts.push(piece);
        if (newline < 0) break;
        const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts, partialBytes);
        const message = parse(JSON.parse(decoder.decode(bytes)));
        if (!message || message.seq !== seq + 1)
          throw new Error(`room history is corrupt at sequence ${seq + 1}`);
        seq = message.seq;
        visit?.(message);
        parts = [];
        partialBytes = 0;
        from = newline + 1;
      }
    }
    if (partialBytes) throw new Error("room history has an incomplete final record");
    if (
      stamp(before) !== stamp(await handle.stat()) ||
      stamp(before) !== stamp(assertRegular(await lstat(file)))
    )
      throw new Error("room history changed while scanning");
    return { sequence: seq, stamp: stamp(before) };
  } finally {
    await handle.close();
  }
}

interface Manifest {
  version: 1;
  roomId: string;
  snapshotId: string;
  bytes: number;
  throughSeq: number;
  sinceSeq: number;
  key: string;
  stamp: string;
  hashes: string[];
}
function validateManifest(value: Manifest, roomId: string, snapshotId: string): void {
  if (
    !value ||
    value.version !== 1 ||
    value.roomId !== roomId ||
    value.snapshotId !== snapshotId ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 0 ||
    value.bytes > MAX_BYTES ||
    !Number.isSafeInteger(value.throughSeq) ||
    value.throughSeq < 0 ||
    !Number.isSafeInteger(value.sinceSeq) ||
    value.sinceSeq < 0 ||
    value.sinceSeq > value.throughSeq ||
    typeof value.key !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.key) ||
    typeof value.stamp !== "string" ||
    !/^[0-9:.]+$/.test(value.stamp) ||
    !Array.isArray(value.hashes) ||
    value.hashes.length !== Math.ceil(value.bytes / 65536) ||
    value.hashes.some((hash) => typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
  )
    throw new Error("invalid history manifest");
}

interface Cursor {
  snapshotId: string;
  offset: number;
  afterSeq: number;
}

/**
 * Sequence of the final complete record, read from the file tail only. Returns
 * undefined (caller takes the strict full path) for an empty log, a torn final
 * record, or anything that does not parse as a room message.
 */
function finalRecordSeq<T extends { seq: number }>(
  path: string,
  parse: (value: unknown) => T | undefined,
): number | undefined {
  let fd: number;
  try {
    fd = openRegular(path);
  } catch {
    return undefined;
  }
  try {
    const before = fstatSync(fd);
    if (!before.size || before.size > MAX_BYTES) return undefined;
    const length = Math.min(before.size, MAX_LINE + 1);
    const tail = readBlock(fd, before.size - length, length);
    if (tail[tail.length - 1] !== 0x0a) return undefined;
    const start = tail.lastIndexOf(0x0a, tail.length - 2) + 1;
    if (start === 0 && length < before.size) return undefined;
    const message = parse(JSON.parse(decoder.decode(tail.subarray(start, tail.length - 1))));
    if (!message || !Number.isSafeInteger(message.seq) || message.seq < 1) return undefined;
    if (stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(regular(path)))
      return undefined;
    return message.seq;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Durable immutable copies keep a frozen page boundary valid across Host restarts. */
export function readRoomHistoryPage<T extends { seq: number }>(
  roomDir: string,
  roomId: string,
  request: RoomHistoryRequest,
  parse: (value: unknown) => T | undefined,
): RoomHistoryPage<T> {
  const limit = request.limit ?? 200;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error("invalid history page limit");
  if (
    request.sinceSeq !== undefined &&
    (!Number.isSafeInteger(request.sinceSeq) || request.sinceSeq < 0)
  ) {
    throw new Error("invalid room sequence");
  }
  // A viewer reopening a room usually already holds every message. Answer that
  // catch-up from the tail record instead of freezing/hashing the whole log;
  // anything new (or an unreadable tail) still takes the strict frozen path.
  if (request.cursor === undefined && request.sinceSeq !== undefined) {
    const latest = finalRecordSeq(join(roomDir, "messages.jsonl"), parse);
    if (latest !== undefined && request.sinceSeq >= latest)
      return { snapshotId: randomUUID(), throughSeq: latest, messages: [], complete: true };
  }
  const directory = join(roomDir, "history-snapshots");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const directoryStat = lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
    throw new Error("invalid history snapshot directory");
  const assertDirectory = () => {
    const current = lstatSync(directory);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== directoryStat.dev ||
      current.ino !== directoryStat.ino
    )
      throw new Error("room history snapshot directory changed");
  };
  let manifest: Manifest;
  let cursor: Cursor;
  if (request.cursor !== undefined) {
    if (request.sinceSeq !== undefined || request.cursor.length > 2048)
      throw new Error("invalid history cursor");
    const [body, signature, extra] = request.cursor.split(".");
    if (!body || !signature || extra) throw new Error("invalid history cursor");
    cursor = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!UUID.test(cursor.snapshotId)) throw new Error("invalid history snapshot id");
    const path = join(directory, `${cursor.snapshotId}.json`);
    const metaFd = openRegular(path);
    try {
      const before = fstatSync(metaFd);
      if (before.size > 512 * 1024) throw new Error("invalid history manifest");
      manifest = JSON.parse(readBoundedUtf8Fd(metaFd, 512 * 1024));
      if (stamp(before) !== stamp(fstatSync(metaFd)) || stamp(before) !== stamp(regular(path)))
        throw new Error("room history manifest changed while reading");
    } finally {
      closeSync(metaFd);
    }
    validateManifest(manifest, roomId, cursor.snapshotId);
    const expected = createHmac("sha256", manifest.key).update(body).digest();
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(expected, received))
      throw new Error("invalid history cursor signature");
  } else {
    const snapshotId = randomUUID();
    const source = join(roomDir, "messages.jsonl");
    const file = join(directory, `${snapshotId}.jsonl`);
    const input = openRegular(source);
    let output: number | undefined;
    // Failure cleanup may only remove entries this freeze created, by identity.
    const created: { data?: StagedIdentity; manifest?: StagedIdentity; published?: boolean } = {};
    const temporary = join(directory, `${snapshotId}.tmp`);
    const closeDescriptors = () => {
      let failure: { error: unknown } | undefined;
      for (const fd of output === undefined ? [input] : [input, output]) {
        try {
          closeSync(fd);
        } catch (error) {
          failure ??= { error };
        }
      }
      return failure;
    };
    try {
      output = openSync(file, "wx", 0o600);
      created.data = stagedIdentity(output);
      const before = fstatSync(input);
      if (before.size > MAX_BYTES)
        throw new Error("room history exceeds 256 MiB; archive it before continuing");
      const hashes: string[] = [];
      let offset = 0;
      while (offset < before.size) {
        const chunk = readBlock(input, offset, Math.min(65536, before.size - offset));
        const count = chunk.length;
        hashes.push(createHash("sha256").update(chunk).digest("hex"));
        let written = 0;
        while (written < count) {
          const progress = writeSync(output, chunk, written, count - written);
          if (!progress) throw new Error("room history freeze write made no progress");
          written += progress;
        }
        offset += count;
      }
      fsyncSync(output);
      verifyFrozenPrefix(input, source, before, hashes);
      const throughSeq = scanRoomHistory(file, parse);
      manifest = {
        version: 1,
        roomId,
        snapshotId,
        bytes: before.size,
        throughSeq,
        sinceSeq: request.sinceSeq ?? 0,
        key: randomBytes(32).toString("hex"),
        stamp: stamp(fstatSync(output)),
        hashes,
      };
      const metaFd = openSync(temporary, "wx", 0o600);
      try {
        created.manifest = stagedIdentity(metaFd);
      } catch (error) {
        try {
          closeSync(metaFd);
        } catch {
          /* the identity failure is the one reported */
        }
        throw error;
      }
      writeFlushClose(metaFd, JSON.stringify(manifest));
      assertDirectory();
      assertStagedSync(file, created.data);
      assertStagedSync(temporary, created.manifest);
      renameSync(temporary, join(directory, `${snapshotId}.json`));
      created.published = true;
      syncDirectory(directory);
      cursor = { snapshotId, offset: 0, afterSeq: 0 };
      // Old cursors fail explicitly when their retained copy expires. Never
      // remove another in-progress copy or an unknown directory entry.
      try {
        const old = readdirSync(directory)
          .filter((name) => UUID.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
          .map((name) => ({ name, time: regular(join(directory, name)).mtimeMs }))
          .sort((a, b) => b.time - a.time)
          .slice(8);
        for (const item of old) {
          if (item.name === `${snapshotId}.json`) continue;
          rmSync(join(directory, item.name));
          rmSync(join(directory, item.name.replace(/\.json$/, ".jsonl")), { force: true });
        }
      } catch {
        /* Retention failure must not invalidate the successfully published snapshot. */
      }
    } catch (error) {
      // Remove the publication marker before its data on an unpublished/failed
      // freeze. Retention failures are isolated after successful publication.
      // A cleanup failure must not replace the freeze failure being reported.
      // An unpublished leftover is never served: it has no manifest.
      discardStagedSync(
        created.published ? join(directory, `${snapshotId}.json`) : temporary,
        created.manifest,
      );
      discardStagedSync(file, created.data);
      // Close errors never replace the freeze failure being reported.
      closeDescriptors();
      throw error;
    }
    const closeFailure = closeDescriptors();
    if (closeFailure) throw closeFailure.error;
  }
  if (
    manifest.version !== 1 ||
    manifest.roomId !== roomId ||
    manifest.snapshotId !== cursor.snapshotId ||
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes < 0 ||
    manifest.bytes > MAX_BYTES ||
    !Number.isSafeInteger(manifest.throughSeq) ||
    manifest.throughSeq < 0 ||
    !Number.isSafeInteger(cursor.offset) ||
    cursor.offset < 0 ||
    cursor.offset > manifest.bytes ||
    !Number.isSafeInteger(cursor.afterSeq) ||
    cursor.afterSeq < 0 ||
    cursor.afterSeq > manifest.throughSeq
  ) {
    throw new Error("invalid room history snapshot");
  }
  assertDirectory();
  validateManifest(manifest, roomId, cursor.snapshotId);
  const file = join(directory, `${cursor.snapshotId}.jsonl`);
  const fd = openRegular(file);
  const messages: T[] = [];
  try {
    if (stamp(fstatSync(fd)) !== manifest.stamp)
      throw new Error("room history snapshot was modified");
    for (const line of lines(fd, cursor.offset, manifest.bytes, manifest.hashes)) {
      const msg = parse(JSON.parse(line.text));
      if (!msg || msg.seq !== cursor.afterSeq + 1)
        throw new Error("room history snapshot is corrupt");
      cursor.offset = line.end;
      cursor.afterSeq = msg.seq;
      if (msg.seq > manifest.sinceSeq) messages.push(msg);
      if (messages.length === limit) break;
    }
    if (stamp(fstatSync(fd)) !== manifest.stamp || stamp(regular(file)) !== manifest.stamp)
      throw new Error("room history snapshot changed while paging");
  } finally {
    closeSync(fd);
  }
  assertDirectory();
  const complete = cursor.offset === manifest.bytes;
  if (complete && cursor.afterSeq !== manifest.throughSeq)
    throw new Error("incomplete room history snapshot");
  const body = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return {
    snapshotId: manifest.snapshotId,
    throughSeq: manifest.throughSeq,
    messages,
    complete,
    ...(!complete
      ? {
          nextCursor: `${body}.${createHmac("sha256", manifest.key).update(body).digest("base64url")}`,
        }
      : {}),
  };
}
