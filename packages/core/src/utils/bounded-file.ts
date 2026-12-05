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

    // A soft size check followed by readFileSync can allocate beyond the limit
    // when another writer grows the file. Read one extra byte to detect growth.
    const chunks: Buffer[] = [];
    let remaining = maxBytes + 1;
    let chunkSize = opened.size + 1;
    while (remaining > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (count === 0) break;
        offset += count;
      }
      if (offset < buffer.length) {
        const tail = buffer.subarray(0, offset);
        return chunks.length === 0 ? tail : Buffer.concat([...chunks, tail]);
      }
      chunks.push(buffer);
      remaining -= offset;
      chunkSize = 64 * 1024;
    }
    throw new Error(invalidFileMessage);
  } finally {
    closeSync(fd);
  }
}
