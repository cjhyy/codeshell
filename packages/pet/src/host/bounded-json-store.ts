import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export async function readBoundedJson(
  path: string,
  maxBytes: number,
): Promise<unknown | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || !entry.isFile() || entry.size > maxBytes) {
      throw new Error(`state is not a bounded regular file: ${path}`);
    }
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) {
      throw new Error(`state is not a bounded regular file: ${path}`);
    }
    // Accept growth up to the limit but never read the file to EOF.
    const text = await readHandleTextWithin(handle, opened.size, maxBytes);
    if (text === undefined) throw new Error(`state is not a bounded regular file: ${path}`);
    return JSON.parse(text) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read the observed size plus one probe byte, then at most the remaining budget. */
async function readHandleTextWithin(
  handle: FileHandle,
  observedSize: number,
  maxBytes: number,
): Promise<string | undefined> {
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

/**
 * Move unreadable owner state aside before starting from a clean store.
 *
 * A corrupt receipt must not disable every future delivery, but silently
 * overwriting it would destroy the only forensic copy. Rename keeps the bad
 * bytes for diagnosis and makes the original path available for an atomic
 * replacement. A failed quarantine is deliberately surfaced so callers never
 * overwrite a target they could not isolate.
 */
export async function quarantineCorruptJson(path: string): Promise<string | undefined> {
  const quarantinePath = `${path}.${Date.now()}.${randomUUID()}.corrupt`;
  try {
    await rename(path, quarantinePath);
    return quarantinePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The exact bytes {@link writeOwnerJsonAtomic} writes. `compact` drops the
 * indentation, for stores rewritten on every event (notices, rules).
 */
export function serializeOwnerJson(value: unknown, options: { compact?: boolean } = {}): string {
  return `${options.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`;
}

export async function writeOwnerJsonAtomic(
  path: string,
  value: unknown,
  maxBytes: number,
  options: { compact?: boolean; replaceFile?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  const serialized = serializeOwnerJson(value, options);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) throw new Error("state is too large");
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentInfo = await lstat(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error(`state parent must be a real directory: ${parent}`);
  }
  try {
    const targetInfo = await lstat(path);
    if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
      throw new Error(`state target must be a regular file: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  // Exclusive creation: a name we did not create is never written or removed.
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let staged: { dev: number; ino: number } | undefined;
  let published = false;
  try {
    let own: { dev: number; ino: number };
    try {
      const info = await handle.stat();
      own = { dev: info.dev, ino: info.ino };
      staged = own;
      await handle.writeFile(serialized, "utf8");
    } finally {
      await handle.close();
    }
    // Publish only the file this writer created and filled.
    const current = await lstat(temporary);
    if (!current.isFile() || current.dev !== own.dev || current.ino !== own.ino) {
      staged = undefined;
      throw new Error(`staged state file was replaced: ${temporary}`);
    }
    await (options.replaceFile ?? rename)(temporary, path);
    published = true;
    if (process.platform !== "win32") await chmod(path, 0o600);
  } finally {
    if (!published) await removeOwnStagedFile(temporary, staged);
  }
}

/** Remove a staged file only while it is still the inode this writer created. */
async function removeOwnStagedFile(
  temporary: string,
  staged: { dev: number; ino: number } | undefined,
): Promise<void> {
  try {
    const current = await lstat(temporary);
    if (staged && current.isFile() && current.dev === staged.dev && current.ino === staged.ino) {
      await rm(temporary, { force: true });
    }
  } catch {
    // Already gone or unreadable: nothing of ours to clean up.
  }
}

/** JSON with object keys sorted, so equality ignores key order from hand-edited files. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, (item as Record<string, unknown>)[key]]),
        )
      : item,
  );
}
