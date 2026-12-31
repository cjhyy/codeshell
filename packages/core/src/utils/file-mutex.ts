/**
 * Cross-process read-modify-write for a single JSON file.
 *
 * WHY THIS EXISTS
 * ---------------
 * Several subsystems independently implemented "load → change → save" against a
 * shared file with NO cross-process lock. Atomic tmp+rename protects against a
 * torn file, but not against lost updates: two processes both read revision N,
 * both write N+1, and one change vanishes. Measured on this repo: 48 concurrent
 * writers each setting a distinct settings key left only 17 keys; 48 concurrent
 * AutoDream increments recorded 1–2.
 *
 * CronStore already had the correct shape (directory lock + reload-inside-lock +
 * unique tmp + rename). This module extracts exactly that so every writer shares
 * one implementation instead of re-deriving it — and so the retry/stale tuning
 * lives in one place.
 *
 * The lock is taken on the file's DIRECTORY (proper-lockfile creates
 * `<dir>.lock`), matching CronStore. Locking the directory rather than the file
 * means a writer that creates the file for the first time is still serialized.
 */

import {
  type BigIntStats,
  constants,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { readBoundedHandleText, readBoundedRegularFile } from "./bounded-file.js";
import { lockSync, isLockHeldInProcess } from "./lockfile.js";

/**
 * How long to keep retrying the lock before giving up.
 *
 * Sized for real contention, not the happy path. Every holder does a bounded
 * amount of work (re-read, merge, atomic rename), but with N writers the last
 * one in line waits for all N-1 ahead of it. Measured here: 48 concurrent
 * processes saving memories against one index blew through a 2s budget and up to
 * 46 of them died with ELOCKED. 30s leaves generous headroom while still
 * failing loudly if a holder is genuinely wedged.
 */
const LOCK_WAIT_MS = 30_000;
/** A lock older than this is treated as abandoned by a crashed holder. */
const LOCK_STALE_MS = 10_000;
/** Backoff bounds for the retry loop (see acquireLockOn). */
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 50;
const DEFAULT_JSON_FILE_MAX_BYTES = 16 * 1024 * 1024;

// Atomics.wait only ever reads slot 0, which stays 0, so one shared buffer is
// safe and avoids allocating per retry.
const SLEEP_SIGNAL = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_SIGNAL, 0, 0, ms);
}

/**
 * Acquire the directory lock guarding `file`. Returns the release function.
 *
 * Retries for LOCK_WAIT_MS because contention here is normal (several hosts can
 * write the same file), then throws — a caller must never silently proceed
 * unlocked, since that is precisely the lost-update bug.
 */
export function acquireFileLock(file: string): () => void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return acquireLockOn(dir, LOCK_WAIT_MS);
}

/**
 * Lock one specific path rather than its whole directory.
 *
 * Use when several independent resources live side by side and must NOT
 * serialize against each other — e.g. per-repo clone dirs, where locking the
 * shared parent would make unrelated installs queue behind one another (and
 * would deadlock against any directory-scoped lock taken inside).
 *
 * `target` must already exist; proper-lockfile creates a sibling `<target>.lock`.
 * `timeoutMs` can exceed the default when the critical section legitimately
 * takes a while (network clone + directory swap).
 */
export function acquireLockOnPath(
  target: string,
  timeoutMs = LOCK_WAIT_MS,
  checkWait?: () => void,
): () => void {
  return acquireLockOn(target, timeoutMs, checkWait);
}

/**
 * Whether a failed attempt means "someone else holds it right now". Only that
 * (plus transient busy errors) can succeed on retry. A permission, read-only or
 * full-disk error repeats identically for the whole budget, and because the
 * retry loop sleeps synchronously it would freeze the caller's event loop for
 * all of it — so those fail immediately instead.
 */
function isRetryableLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ELOCKED" || code === "EBUSY" || code === "EAGAIN") return true;
  // Windows reports EPERM while a just-released lock directory is still being
  // deleted, which clears on its own.
  return code === "EPERM" && process.platform === "win32";
}

function acquireLockOn(target: string, timeoutMs: number, checkWait?: () => void): () => void {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let attempt = 0;
  for (;;) {
    try {
      return lockSync(target, { stale: LOCK_STALE_MS, retries: 0 });
    } catch (err) {
      lastError = err;
      if (!isRetryableLockError(err) || Date.now() > deadline) throw lastError;
      // Preserve a caller's revocation reason even when this process owns
      // the lock. Never block the event loop waiting for our own release.
      checkWait?.();
      if (isLockHeldInProcess(target)) throw lastError;
      // Randomized backoff. A fixed delay makes every waiter wake at the same
      // instant and collide again, so under real contention (dozens of writers)
      // the same unlucky processes kept losing and eventually timed out.
      // Jitter spreads the retries out; the cap keeps latency low when only a
      // couple of writers are competing.
      const ceiling = Math.min(LOCK_RETRY_MIN_MS * 2 ** attempt, LOCK_RETRY_MAX_MS);
      attempt += 1;
      sleepSync(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * ceiling));
    }
  }
}

/**
 * An exclusive create proves ownership only while the name still refers to that file.
 * `owned` has to be read after the content is written: on a FAT volume, macOS gives a
 * file another number with its first content.
 */
export function isStagedFile(path: string, owned: BigIntStats): boolean {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return !!entry?.isFile() && entry.dev === owned.dev && entry.ino === owned.ino;
}

// A Windows reader or filesystem filter can briefly deny delete sharing.
// Retry only the rename so callers keep their lock and commit their mutation once.
export function replaceFileAtomically(tmp: string, target: string, owned?: BigIntStats): void {
  let delay = 10;
  const deadline = performance.now() + 1_000;
  for (;;) {
    if (owned && !isStagedFile(tmp, owned)) throw new Error("Atomic staging file was replaced");
    try {
      renameSync(tmp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const remaining = deadline - performance.now();
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        remaining <= 0
      )
        throw error;
      sleepSync(Math.min(delay, remaining));
      delay = Math.min(100, delay * 2);
    }
  }
}

export interface AtomicWriteOptions {
  mode?: number;
  /** Fail with EEXIST if the destination is already present. */
  exclusive?: boolean;
  /** Set false when the caller creates and validates its own parent directory. */
  createParent?: boolean;
}

/** Publish the completed contents with a single filesystem operation. */
export function writeFileAtomic(
  file: string,
  contents: string | Uint8Array,
  options?: number | AtomicWriteOptions,
): void {
  const {
    mode,
    exclusive,
    createParent = true,
  } = typeof options === "number" ? { mode: options } : (options ?? {});
  const parent = dirname(file);
  if (createParent) mkdirSync(parent, { recursive: true });
  // Crash recovery identifies staged manifests by their target name.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  publishStagedFile(file, temporary, contents, mode, exclusive ? "exclusive" : "replace");
}

/**
 * For callers that already validated their directory and require a single
 * rename attempt, strict cleanup and their existing staging-name convention.
 * A revoked commit must not enter the Windows replacement retry loop.
 */
export function replacePrivateFile(
  file: string,
  temporary: string,
  contents: string,
  beforeCommit?: () => void,
  publication: "exclusive" | "private" = "private",
): void {
  publishStagedFile(file, temporary, contents, 0o600, publication, beforeCommit);
}

function publishStagedFile(
  file: string,
  temporary: string,
  contents: string | Uint8Array,
  mode: number | undefined,
  publication: "exclusive" | "replace" | "private",
  beforeCommit?: () => void,
): void {
  // Never clean up a name we failed to create, or one already moved away.
  const fd = openSync(temporary, "wx", mode);
  let owned: BigIntStats | undefined;
  const cleanup = () => {
    if (owned && isStagedFile(temporary, owned)) rmSync(temporary, { force: true });
  };
  try {
    try {
      writeFileSync(fd, contents, "utf8");
    } finally {
      try {
        owned = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
    }
    beforeCommit?.();
    if (publication === "replace") {
      replaceFileAtomically(temporary, file, owned);
    } else {
      if (!isStagedFile(temporary, owned)) throw new Error("Atomic staging file was replaced");
      if (publication === "exclusive") {
        linkSync(temporary, file);
        return;
      }
      renameSync(temporary, file);
    }
    owned = undefined;
  } finally {
    if (owned) {
      if (publication === "private") cleanup();
      else {
        try {
          cleanup();
        } catch {
          // Standard and exclusive writes preserve the primary outcome.
        }
      }
    }
  }
}

/**
 * Run `mutation` against the file's CURRENT on-disk content while holding the
 * lock, then persist whatever it returns.
 *
 * The reload happens INSIDE the lock, which is the entire point: a caller that
 * read the file earlier (before contending for the lock) would otherwise write
 * back a stale snapshot and drop a concurrent writer's change.
 *
 * `parse` receives `undefined` only when the file is missing; every other read
 * failure throws before it runs. Content `parse` cannot use must throw too, or
 * the write that follows replaces it. Returning `undefined` from `mutation`
 * skips the write entirely (no-op mutations should not rewrite the file).
 */
export function mutateJsonFile<T, R = void>(
  file: string,
  options: {
    parse: (raw: string | undefined) => T;
    serialize: (value: T) => string;
    mutation: (current: T) => { value?: T; result?: R };
    mode?: number;
    /** Bounds both the current file and newly serialized state. */
    maxBytes?: number;
  },
): R | undefined {
  const maxBytes = options.maxBytes ?? DEFAULT_JSON_FILE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("JSON state maxBytes must be a positive safe integer");
  }
  const release = acquireFileLock(file);
  try {
    const raw = readBoundedJsonFile(file, maxBytes);
    const current = options.parse(raw);
    const { value, result } = options.mutation(current);
    if (value !== undefined) {
      const serialized = options.serialize(value);
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        throw new Error(`JSON state exceeds ${maxBytes} bytes`);
      }
      writeFileAtomic(file, serialized, options.mode);
    }
    return result;
  } finally {
    release();
  }
}

/** Read the same bounded, no-symlink image used by JSON CAS. The caller owns locking. */
export function readBoundedJsonFile(file: string, maxBytes: number): string | undefined {
  try {
    return readBoundedRegularFile(
      file,
      maxBytes,
      `JSON state is not a bounded regular file: ${file}`,
    ).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Unlocked reads must leave the Host free while waiting for disk I/O. */
export async function readBoundedJsonFileAsync(
  file: string,
  maxBytes: number,
): Promise<string | undefined> {
  const invalid = `JSON state is not a bounded regular file: ${file}`;
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.size > maxBytes) throw new Error(invalid);
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    return await readBoundedHandleText(handle, maxBytes, invalid);
  } finally {
    await handle.close();
  }
}
