import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { DamagedFileError, keepDamagedFile } from "@cjhyy/code-shell-core/extension/host";
import { dlog } from "./log.js";

/** A state file only its owner can put right. */
export interface StateTrouble {
  file: string;
  /**
   * `stopped`: damaged, so what it holds stays unavailable until it is repaired or moved.
   * `restarted`: damaged, and its store went on from empty.
   * `full`: nothing more can be written until something in it is cleared.
   * `skipped`: some of its entries cannot be used; they stay in it, and the others work.
   */
  kind: "stopped" | "restarted" | "full" | "skipped";
  /** Where a damaged file's exact bytes are kept; absent when no copy could be made. */
  copy?: string;
}

let stateTroubleListener: ((trouble: StateTrouble) => void) | undefined;
const reported = new Set<string>();

/** One per process; the Host installs it to tell the owner. */
export function installStateTroubleListener(
  next: ((trouble: StateTrouble) => void) | undefined,
): void {
  stateTroubleListener = next;
}

/** Each trouble is told once per process: the calls that hit it keep failing. */
export function reportStateTrouble(trouble: StateTrouble, error: Error): void {
  const key = [trouble.kind, trouble.file, trouble.copy].join("\0");
  if (reported.has(key)) return;
  reported.add(key);
  dlog("main", "pet.state.trouble", { kind: trouble.kind, error: error.message });
  stateTroubleListener?.(trouble);
}

function reportDamage(error: DamagedFileError, kind: "stopped" | "restarted"): void {
  const { file, copy } = error;
  reportStateTrouble({ file, kind, ...(copy ? { copy } : {}) }, error);
}

export interface StateFormat<T> {
  maxBytes: number;
  /** The newest `version` this build writes; absent for a file without one. */
  version?: number;
  /** What `parse` looks for: "a rule list". */
  holds: string;
  /** Undefined when the content is something else altogether. */
  parse(value: unknown): T | undefined;
}

/**
 * Read one state file. `undefined` only when there is none. A store may neither
 * answer nor write while this throws:
 * - the file could not be read: the error as it is, and the next call tries again;
 * - a newer build wrote it;
 * - its content cannot be used: a DamagedFileError, once the exact bytes are kept.
 */
export async function readState<T>(path: string, format: StateFormat<T>): Promise<T | undefined> {
  try {
    return await readFormat(path, format);
  } catch (error) {
    if (error instanceof DamagedFileError) reportDamage(error, "stopped");
    throw error;
  }
}

/**
 * {@link readState} for records that are worth less than the feature they serve:
 * a damaged file counts as absent once its exact bytes are kept beside it.
 */
export async function readStateOrStartOver<T>(
  path: string,
  format: StateFormat<T>,
): Promise<T | undefined> {
  try {
    return await readFormat(path, format);
  } catch (error) {
    startOver(error);
    return undefined;
  }
}

/** Returns when a damaged file may count as absent: its exact bytes are kept. Throws otherwise. */
export function startOver(error: unknown): void {
  if (!(error instanceof DamagedFileError)) throw error;
  reportDamage(error, error.copy ? "restarted" : "stopped");
  if (!error.copy) throw error;
}

async function readFormat<T>(path: string, format: StateFormat<T>): Promise<T | undefined> {
  const value = await readBoundedJson(path, format.maxBytes);
  if (value === undefined) return undefined;
  const version = (value as { version?: unknown } | null)?.version;
  if (format.version !== undefined && typeof version === "number" && version > format.version)
    throw new Error(`${path} was written by a newer version and was left unchanged`);
  const state = format.parse(value);
  if (state === undefined) throw keepDamagedFile(path, `it does not contain ${format.holds}`);
  return state;
}

/** Runs `load` until it has succeeded once; a failure is forgotten and tried again. */
export function untilLoaded(load: () => Promise<void>): () => Promise<void> {
  let current: Promise<void> | undefined;
  return () =>
    (current ??= load().catch((error: unknown) => {
      current = undefined;
      throw error;
    }));
}

/** The rows `parse` understands, and every other one as it was, to be written back. */
export function knownRows<T>(
  rows: readonly unknown[],
  parse: (row: unknown) => T | null | undefined,
): { known: T[]; carried: unknown[] } {
  const known: T[] = [];
  const carried: unknown[] = [];
  for (const row of rows) {
    const value = parse(row);
    if (value === undefined || value === null) carried.push(row);
    else known.push(value);
  }
  return { known, carried };
}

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
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw keepDamagedFile(path, "it is not valid JSON");
    }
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
 * The exact bytes {@link writeOwnerJsonAtomic} writes. `compact` drops the
 * indentation, for stores rewritten on every event (notices, rules).
 */
export function serializeOwnerJson(value: unknown, options: { compact?: boolean } = {}): string {
  return `${options.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`;
}

export class StateTooLargeError extends Error {
  constructor(readonly excessBytes: number) {
    super("state is too large");
    this.name = "StateTooLargeError";
  }
}

export async function writeOwnerJsonAtomic(
  path: string,
  value: unknown,
  maxBytes: number,
  options: { compact?: boolean; replaceFile?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  const serialized = serializeOwnerJson(value, options);
  const excessBytes = Buffer.byteLength(serialized, "utf8") - maxBytes;
  if (excessBytes > 0) throw new StateTooLargeError(excessBytes);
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
