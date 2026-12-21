import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  readSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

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

export async function scanLegacyInputs<T extends { seq: number }>(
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
