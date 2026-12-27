/**
 * Writes files that belong to the user.
 *
 * A write that fails half-way must not cost them what the file held before, so
 * new content is written and flushed next to the target and then swapped in. A
 * file that a swap would turn into a different one is overwritten in place, and
 * gets its previous content back when that fails.
 */

import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  futimesSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isStagedFile, replaceFileAtomically } from "./file-mutex.js";

/** Never follow a link in the last segment, and never wait for the other end of a pipe. */
const OPEN_GUARD = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const PERMISSION_BITS = 0o7777;

export interface UserFileOptions {
  /** Exact permission bits. Without it an existing file keeps its own and a new one follows the umask. */
  mode?: number;
}

/**
 * Create a regular file or replace its content. Whatever goes wrong, the previous
 * content stays, or the error says that it could not be kept. `path` has to be
 * resolved already: a symbolic link as its last segment is refused, and so is a
 * file this process is not allowed to write.
 */
export function writeUserFile(
  path: string,
  contents: string | Uint8Array,
  { mode }: UserFileOptions = {},
): void {
  const data = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
  const before = statWritable(path);
  if (!before) createFile(path, data, mode);
  else if (!replaceFile(path, data, before, mode)) overwriteInPlace(path, data, before, mode);
}

/** The file that a write to `path` changes: a symbolic link leads to the one behind it. */
export function followFileLink(path: string): string {
  try {
    return lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  } catch {
    return path; // Nothing there yet, or a link that leads nowhere.
  }
}

/**
 * The text of a user's file that a tool is about to change. Refuses a file that
 * is not UTF-8: decoding replaces every character it cannot read, and writing
 * the result back would lose them all over the file.
 */
export function decodeUserText(path: string, bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString("utf8");
  throw new Error(
    `${path} is not UTF-8 text, and saving it would damage the characters that cannot be read. ` +
      "It was left unchanged. Convert it to UTF-8 first, or use a script that keeps its encoding.",
  );
}

/** The writable regular file at `path`, or undefined when there is none. */
function statWritable(path: string): BigIntStats | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | OPEN_GUARD);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
    return info;
  } finally {
    // Closed before the swap: Windows does not replace a file that is open.
    closeSync(fd);
  }
}

function createFile(path: string, data: Uint8Array, mode: number | undefined): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | OPEN_GUARD;
  const fd = openSync(path, flags, mode ?? 0o666);
  let complete = false;
  try {
    writeAll(fd, data);
    if (mode !== undefined) fchmodSync(fd, mode);
    complete = true;
  } finally {
    let created: BigIntStats | undefined;
    try {
      created = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
      if (!complete) removeOwn(path, created);
    }
  }
}

/** Returns false, with the target untouched, when it has to be written in place instead. */
function replaceFile(
  path: string,
  data: Uint8Array,
  before: BigIntStats,
  mode: number | undefined,
): boolean {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number;
  try {
    // Private until it takes over the permissions of the file it stands in for.
    fd = openSync(temporary, "wx", 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOSPC" || code === "EDQUOT") throw error;
    return false; // This directory takes no new file, or none with so long a name.
  }
  let staged: BigIntStats | undefined;
  try {
    let interchangeable = before.nlink === 1n;
    try {
      interchangeable &&= takeOverAttributes(path, fd, before);
      // Also proves that the content fits before anything is overwritten in place.
      writeAll(fd, data);
      interchangeable &&= takeOverIdentity(fd, before, mode);
    } finally {
      try {
        staged = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
    }
    if (!interchangeable) return false;
    assertUnchanged(path, lstatSync(path, { bigint: true, throwIfNoEntry: false }), before);
    try {
      replaceFileAtomically(temporary, path, staged);
      return true;
    } catch {
      return false; // A mount point, or a file another program holds open.
    }
  } finally {
    removeOwn(temporary, staged);
  }
}

/**
 * Give a staged file what macOS keeps with the original: the Finder tags and other
 * extended attributes, the access control list and the creation date. Only the
 * system's own cp copies all of it, along with the content.
 */
function takeOverAttributes(path: string, fd: number, before: BigIntStats): boolean {
  if (process.platform !== "darwin") return true;
  try {
    // Into the open file, because its name could lead to another one by now.
    execFileSync("/bin/cp", ["-p", "--", path, "/dev/fd/1"], {
      stdio: ["ignore", fd, "ignore"],
      timeout: 10_000,
    });
    // Setting an older modification date takes the creation date back with it. The
    // present is set again, because a network share may not update a date that was set.
    const created = Number(before.birthtimeNs) / 1e9;
    for (const date of [created, Date.now() / 1000]) futimesSync(fd, date, date);
    fchmodSync(fd, 0o600);
    return true;
  } catch {
    return false;
  } finally {
    ftruncateSync(fd, 0);
  }
}

/** Give a staged file the owner, group and permissions of the original, if we may. */
function takeOverIdentity(fd: number, before: BigIntStats, mode: number | undefined): boolean {
  const wanted = mode ?? Number(before.mode) & PERMISSION_BITS;
  try {
    const staged = fstatSync(fd, { bigint: true });
    if (staged.uid !== before.uid || staged.gid !== before.gid)
      fchownSync(fd, Number(before.uid), Number(before.gid));
    fchmodSync(fd, wanted);
  } catch {
    // What counts is the outcome, checked below.
  }
  if (process.platform === "win32") return true; // It has no such owner or permission bits.
  const result = fstatSync(fd, { bigint: true });
  return (
    result.uid === before.uid &&
    result.gid === before.gid &&
    (Number(result.mode) & PERMISSION_BITS) === wanted
  );
}

function overwriteInPlace(
  path: string,
  data: Uint8Array,
  before: BigIntStats,
  mode: number | undefined,
): void {
  const fd = openSync(path, constants.O_RDWR | OPEN_GUARD);
  try {
    assertUnchanged(path, fstatSync(fd, { bigint: true }), before);
    const original = readFileSync(fd);
    try {
      writeAll(fd, data);
      if (mode !== undefined && (Number(before.mode) & PERMISSION_BITS) !== mode)
        fchmodSync(fd, mode);
    } catch (error) {
      try {
        writeAll(fd, original);
      } catch (restoreError) {
        throw new Error(
          `${(error as Error).message}. The previous content of ${path} could not be put back ` +
            `either (${(restoreError as Error).message}), so the file is now incomplete`,
          { cause: restoreError },
        );
      }
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

/** Make `data` the whole content of the open file and flush it. */
function writeAll(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.length) {
    const count = writeSync(fd, data, offset, data.length - offset, offset);
    if (count <= 0) throw new Error("The file system accepted no more data");
    offset += count;
  }
  ftruncateSync(fd, data.length);
  try {
    fsyncSync(fd);
  } catch (error) {
    // Some mounted file systems cannot flush one file; the content is complete.
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EINVAL", "ENOTSUP", "ENOSYS"].includes(code)) throw error;
  }
}

function assertUnchanged(
  path: string,
  current: BigIntStats | undefined,
  before: BigIntStats,
): void {
  if (
    !current?.isFile() ||
    current.dev !== before.dev ||
    current.ino !== before.ino ||
    current.nlink !== before.nlink ||
    current.mode !== before.mode ||
    current.ctimeNs !== before.ctimeNs ||
    current.size !== before.size ||
    current.mtimeNs !== before.mtimeNs
  )
    throw new Error(`${path} was changed by another program during this write; read it again`);
}

function removeOwn(path: string, own: BigIntStats | undefined): void {
  try {
    if (!own || !isStagedFile(path, own)) return;
    try {
      rmSync(path);
    } catch (error) {
      if (process.platform !== "darwin") throw error;
      // The access control list it took over may forbid deleting it.
      execFileSync("/bin/chmod", ["-h", "-N", path], { stdio: "ignore", timeout: 10_000 });
      rmSync(path);
    }
  } catch {
    // Keep the outcome of the write; what is left is an extra file, not a lost one.
  }
}
