import { lstatSync, unlinkSync } from "node:fs";
import { lstat, unlink } from "node:fs/promises";

/** The device/inode of a temporary file, read from the descriptor that created it. */
export interface StagedIdentity {
  dev: number;
  ino: number;
}

export function stagedIdentity(info: StagedIdentity): StagedIdentity {
  return { dev: info.dev, ino: info.ino };
}

function names(
  info: { isFile(): boolean; dev: number; ino: number },
  identity: StagedIdentity,
): boolean {
  return info.isFile() && info.dev === identity.dev && info.ino === identity.ino;
}

const replaced = () => new Error("staged file was replaced before commit");

/**
 * Throws unless `path` still names the file this call staged. This narrows,
 * but does not close, the window before a rename: it is not an atomic CAS.
 */
export function assertStagedSync(path: string, identity: StagedIdentity): void {
  if (!names(lstatSync(path), identity)) throw replaced();
}

export async function assertStaged(path: string, identity: StagedIdentity): Promise<void> {
  if (!names(await lstat(path), identity)) throw replaced();
}

/** Failure cleanup: unlink `path` only while it still names the staged file. Never throws. */
export function discardStagedSync(path: string, identity: StagedIdentity | undefined): void {
  if (!identity) return;
  try {
    if (names(lstatSync(path), identity)) unlinkSync(path);
  } catch {
    /* the failure already being reported wins */
  }
}

export async function discardStaged(
  path: string,
  identity: StagedIdentity | undefined,
): Promise<void> {
  if (!identity) return;
  try {
    if (names(await lstat(path), identity)) await unlink(path);
  } catch {
    /* the failure already being reported wins */
  }
}
