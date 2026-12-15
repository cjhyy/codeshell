import type { FileHandle } from "node:fs/promises";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

/** Read a regular file to a fixed byte budget, including concurrent growth. */
export function readBoundedRegularFile(
  file: string,
  maxBytes: number,
  invalidFileMessage = `Expected a bounded regular file: ${file}`,
): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("File byte limit must be a non-negative safe integer");

  const pathInfo = lstatSync(file);
  if (!pathInfo.isFile() || pathInfo.size > maxBytes) throw new Error(invalidFileMessage);

  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) throw new Error(invalidFileMessage);

    const bytes = readBoundedDescriptor(fd, maxBytes, opened.size + 1);
    if (!bytes) throw new Error(invalidFileMessage);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/**
 * Fill at most the supplied buffer, retrying short reads. The caller owns the
 * descriptor, identity checks, extra probe byte and interpretation of early EOF.
 * Positional reads start at zero and never advance the descriptor cursor.
 */
export function readDescriptorInto(fd: number, buffer: Buffer, position: 0 | null = null): number {
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(
      fd,
      buffer,
      offset,
      buffer.length - offset,
      position === null ? null : offset,
    );
    if (!count) break;
    offset += count;
  }
  return offset;
}

export async function readHandleInto(
  handle: FileHandle,
  buffer: Buffer,
  position: 0 | null = null,
): Promise<number> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      position === null ? null : offset,
    );
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return offset;
}

const CHUNK_BYTES = 64 * 1024;

/** Return undefined only for overflow. Growth within the budget is included. */
export function readBoundedDescriptor(
  fd: number,
  maxBytes: number,
  firstChunk = CHUNK_BYTES,
): Buffer | undefined {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(firstChunk) ||
    firstChunk < 1
  )
    throw new RangeError("Invalid descriptor read bound");
  const chunks: Buffer[] = [];
  let remaining = maxBytes + 1;
  while (remaining > 0) {
    const buffer = Buffer.allocUnsafe(
      Math.min(remaining, chunks.length ? CHUNK_BYTES : firstChunk),
    );
    const count = readDescriptorInto(fd, buffer);
    if (count < buffer.length) {
      const tail = buffer.subarray(0, count);
      return chunks.length ? Buffer.concat([...chunks, tail]) : tail;
    }
    chunks.push(buffer);
    remaining -= count;
  }
  return undefined;
}

/**
 * Read an open handle whose size the caller already observed, accepting growth
 * up to `maxBytes`. Returns undefined when the content exceeds the limit.
 */
export async function readHandleTextWithin(
  handle: FileHandle,
  observedSize: number,
  maxBytes: number,
): Promise<string | undefined> {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(observedSize) ||
    observedSize < 0
  )
    throw new RangeError("Invalid handle read bound");
  if (observedSize > maxBytes) return undefined;
  const first = Buffer.allocUnsafe(observedSize + 1);
  const count = await readHandleInto(handle, first);
  if (count < first.length) return first.toString("utf8", 0, count);
  if (count > maxBytes) return undefined;
  // Growth below the limit is allowed. Read only the remaining budget plus
  // the overflow byte, decoding once even if UTF-8 spans the two buffers.
  const tail = Buffer.allocUnsafe(maxBytes + 1 - count);
  const extra = await readHandleInto(handle, tail);
  if (extra === tail.length) return undefined;
  return Buffer.concat([first, tail.subarray(0, extra)]).toString("utf8");
}

/** Small registries usually need only the observed size plus one byte. */
export async function readBoundedHandleText(
  handle: FileHandle,
  maxBytes: number,
  invalid: string,
): Promise<string> {
  const info = await handle.stat();
  if (!info.isFile() || info.size > maxBytes) throw new Error(invalid);
  const text = await readHandleTextWithin(handle, info.size, maxBytes);
  if (text === undefined) throw new Error(invalid);
  return text;
}
