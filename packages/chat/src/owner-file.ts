import { randomUUID } from "node:crypto";
import { constants, copyFileSync } from "node:fs";
import { lstat, open, rename, rm, type FileHandle } from "node:fs/promises";

/**
 * Read an open handle whose size the caller already observed: the observed
 * size plus one probe byte, then at most the remaining budget. Growth below
 * `maxBytes` is included; undefined means the content exceeds the limit.
 */
export async function readHandleTextWithin(
  handle: FileHandle,
  observedSize: number,
  maxBytes: number,
): Promise<string | undefined> {
  if (observedSize > maxBytes) return undefined;
  const fill = async (buffer: Buffer): Promise<number> => {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset;
  };
  const first = Buffer.allocUnsafe(observedSize + 1);
  const count = await fill(first);
  if (count < first.length) return first.toString("utf8", 0, count);
  if (count > maxBytes) return undefined;
  const tail = Buffer.allocUnsafe(maxBytes + 1 - count);
  const extra = await fill(tail);
  if (extra === tail.length) return undefined;
  return Buffer.concat([first, tail.subarray(0, extra)]).toString("utf8");
}

/** Keep the exact bytes of a file with unusable content beside it, before it is replaced. */
export function keepDamagedCopy(path: string): string {
  const copy = `${path}.corrupt-${Date.now()}`;
  copyFileSync(path, copy, constants.COPYFILE_EXCL);
  return copy;
}

interface StagedIdentity {
  dev: number;
  ino: number;
}

/**
 * Stage `data` in an exclusively created owner-only sibling and rename it over
 * `path`. A temporary name this writer did not create is never written,
 * published or removed, and a staged file replaced before the rename is not
 * published. After a successful rename nothing touches the temporary name.
 */
export async function publishOwnerFile(path: string, data: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let staged: StagedIdentity | undefined;
  try {
    let own: StagedIdentity;
    try {
      const info = await handle.stat();
      own = { dev: info.dev, ino: info.ino };
      staged = own;
      await handle.writeFile(data, "utf-8");
    } finally {
      await handle.close();
    }
    const current = await lstat(temporary);
    if (!current.isFile() || current.dev !== own.dev || current.ino !== own.ino) {
      staged = undefined;
      throw new Error(`staged file was replaced before publication: ${temporary}`);
    }
    await rename(temporary, path);
  } catch (error) {
    await removeOwnStagedFile(temporary, staged);
    throw error;
  }
}

async function removeOwnStagedFile(
  temporary: string,
  staged: StagedIdentity | undefined,
): Promise<void> {
  if (!staged) return;
  try {
    const current = await lstat(temporary);
    if (current.isFile() && current.dev === staged.dev && current.ino === staged.ino) {
      await rm(temporary, { force: true });
    }
  } catch {
    // Already gone or unreadable: nothing of ours to clean up.
  }
}
