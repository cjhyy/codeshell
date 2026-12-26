import type { Readable, Writable } from "node:stream";

const MAX_INSPECT_BYTES = 16 * 1024 * 1024;

export interface WirePart {
  bytes: Buffer;
  inspect: boolean;
  overflow: boolean;
}

/** Bound inspection memory while preserving arbitrary protocol bytes, including
 * split UTF-8 sequences and messages larger than the observer understands. */
export async function* cuaWireParts(
  source: Readable,
  limit = MAX_INSPECT_BYTES,
): AsyncGenerator<WirePart> {
  let chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  for await (const value of source) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      const end = newline >= 0 ? newline + 1 : chunk.length;
      const part = chunk.subarray(from, end);
      if (overflow) {
        yield { bytes: part, inspect: false, overflow: false };
      } else if (size + part.length > limit) {
        yield { bytes: Buffer.concat([...chunks, part]), inspect: false, overflow: true };
        chunks = [];
        size = 0;
        overflow = true;
      } else {
        chunks.push(part);
        size += part.length;
        if (newline >= 0) {
          yield { bytes: Buffer.concat(chunks, size), inspect: true, overflow: false };
          chunks = [];
          size = 0;
        }
      }
      if (newline >= 0) overflow = false;
      from = end;
    }
  }
  if (size) yield { bytes: Buffer.concat(chunks, size), inspect: true, overflow: false };
}

export function write(destination: Writable, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) =>
    destination.write(bytes, (error) => (error ? reject(error) : resolve())),
  );
}

export function line(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`);
}
