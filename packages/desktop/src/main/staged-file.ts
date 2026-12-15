// Owner-only staged files for single-file replacement in Main.
//
// A writer creates its temporary name exclusively (never following a link),
// remembers the inode it created, and publishes it only while that name still
// holds the same inode. Cleanup removes only that inode and never runs after
// publication, so a name another writer created, replaced or reused after the
// rename is left alone. The identity check and rename are separate path
// operations; this narrows, but is not, an atomic compare-and-swap.
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { open, rename } from "node:fs/promises";

const CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

export interface StageOptions {
  /** Defaults to 0600. */
  mode?: number;
  /** fsync the staged bytes before publication. */
  fsync?: boolean;
}

export class StagedFile {
  private published = false;
  private foreign = false;

  constructor(
    readonly temporary: string,
    private readonly dev: number,
    private readonly ino: number,
  ) {}

  /** True while the temporary name still holds the inode this writer created. */
  isOwn(): boolean {
    try {
      const current = lstatSync(this.temporary);
      return current.isFile() && current.dev === this.dev && current.ino === this.ino;
    } catch {
      return false;
    }
  }

  /** Refuse to publish a staged name that no longer holds this writer's inode. */
  assertOwn(): void {
    if (this.isOwn()) return;
    this.foreign = true;
    throw new Error(`staged file was replaced before publication: ${this.temporary}`);
  }

  /** Synchronous check and rename, so callers can keep their final guard adjacent. */
  publish(target: string): void {
    this.assertOwn();
    renameSync(this.temporary, target);
    this.published = true;
  }

  async publishAsync(target: string): Promise<void> {
    this.assertOwn();
    await rename(this.temporary, target);
    this.published = true;
  }

  /**
   * Remove the staged file if it is still this writer's own and unpublished.
   * Errors other than an already missing file go to `onError`, if given.
   */
  discard(onError?: (error: unknown) => void): void {
    if (this.published || this.foreign || !this.isOwn()) return;
    try {
      rmSync(this.temporary, { force: true });
    } catch (error) {
      onError?.(error);
    }
  }
}

/**
 * Close a descriptor on a path that is already failing. A second error from
 * close must not replace the first one or skip cleanup of the staged file;
 * this mirrors `handle.close().catch(() => undefined)` in {@link stageFile}.
 */
function closeAfterFailure(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // The original failure is the one the caller reports.
  }
}

/** Create `temporary` exclusively, write and optionally fsync `data`. */
export function stageFileSync(
  temporary: string,
  data: string | Uint8Array,
  options: StageOptions = {},
): StagedFile {
  const fd = openSync(temporary, CREATE_FLAGS, options.mode ?? 0o600);
  let info: Stats;
  try {
    info = fstatSync(fd);
  } catch (error) {
    closeAfterFailure(fd);
    throw error;
  }
  const staged = new StagedFile(temporary, info.dev, info.ino);
  try {
    writeFileSync(fd, data);
    if (options.fsync) fsyncSync(fd);
  } catch (error) {
    closeAfterFailure(fd);
    staged.discard();
    throw error;
  }
  try {
    closeSync(fd);
  } catch (error) {
    staged.discard();
    throw error;
  }
  return staged;
}

/** Asynchronous staging; publication through {@link StagedFile.publish} stays synchronous. */
export async function stageFile(
  temporary: string,
  data: string | Uint8Array,
  options: StageOptions = {},
): Promise<StagedFile> {
  const handle = await open(temporary, CREATE_FLAGS, options.mode ?? 0o600);
  let info: Stats;
  try {
    info = await handle.stat();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  const staged = new StagedFile(temporary, info.dev, info.ino);
  try {
    await handle.writeFile(data);
    if (options.fsync) await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    staged.discard();
    throw error;
  }
  try {
    await handle.close();
  } catch (error) {
    staged.discard();
    throw error;
  }
  return staged;
}
