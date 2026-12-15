import { spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

export const FIXED_UUID = "00000000-0000-4000-8000-000000000000";

/** Pin randomUUID so a test can occupy a writer's temporary name in advance. */
export async function withFixedUuid<T>(run: () => Promise<T>): Promise<T> {
  const hook = spyOn(crypto, "randomUUID").mockReturnValue(FIXED_UUID);
  try {
    return await run();
  } finally {
    hook.mockRestore();
  }
}

/** The temporary name `${path}.${pid}.${uuid}.tmp` used by the owner-file writers. */
export function stagedPath(path: string): string {
  return `${path}.${process.pid}.${FIXED_UUID}.tmp`;
}

/**
 * After the writer finishes writing a staged file (writeFile/writeFileSync, or
 * close of a handle or descriptor opened on it), replace that name with a different inode holding
 * `foreign`. Returns whether a swap happened and the writer's outcome.
 */
export async function swapStagedFileAfterWrite(
  isStaged: (path: string) => boolean,
  foreign: string,
  run: () => Promise<unknown>,
): Promise<{ swapped: boolean; error?: unknown }> {
  let swapped = false;
  const swap = (path: string) => {
    if (swapped) return;
    swapped = true;
    const other = `${path}.other`;
    fs.writeFileSync(other, foreign, { mode: 0o600 });
    fs.renameSync(other, path);
  };
  const probe = await fsp.open(fs.realpathSync("/"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const close = prototype.close;
  const { writeFile, open } = fsp;
  const { writeFileSync, openSync, closeSync } = fs;
  const opened = new WeakMap<FileHandle, string>();
  const openedFds = new Map<number, string>();
  const hooks = [
    spyOn(fs, "writeFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: never[]
    ) => {
      writeFileSync(file, ...rest);
      if (typeof file === "string" && isStaged(file)) swap(file);
    }) as typeof fs.writeFileSync),
    spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
      const fd = openSync(path, ...rest);
      if (isStaged(String(path))) openedFds.set(fd, String(path));
      return fd;
    }) as typeof fs.openSync),
    spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      closeSync(fd);
      const path = openedFds.get(fd);
      openedFds.delete(fd);
      if (path !== undefined) swap(path);
    }) as typeof fs.closeSync),
    spyOn(fsp, "writeFile").mockImplementation((async (file: fs.PathLike, ...rest: never[]) => {
      await writeFile(file, ...rest);
      if (typeof file === "string" && isStaged(file)) swap(file);
    }) as typeof fsp.writeFile),
    spyOn(fsp, "open").mockImplementation((async (path: fs.PathLike, ...rest: never[]) => {
      const handle = await open(path, ...rest);
      if (isStaged(String(path))) opened.set(handle, String(path));
      return handle;
    }) as typeof fsp.open),
    spyOn(prototype, "close").mockImplementation(async function (this: FileHandle) {
      await close.call(this);
      const path = opened.get(this);
      if (path !== undefined) swap(path);
    } as FileHandle["close"]),
  ];
  try {
    await run();
    return { swapped };
  } catch (error) {
    return { swapped, error };
  } finally {
    for (const hook of hooks) hook.mockRestore();
  }
}

/** Outcomes of {@link probeStagedWriter}; a correct writer reports every field true. */
export interface StagedWriterReport {
  collisionKeepsForeign: boolean;
  collisionKeepsTarget: boolean;
  swapNotPublished: boolean;
  swapKeepsForeign: boolean;
  failedRenameKeepsTarget: boolean;
  failedRenameRemovesOwnStage: boolean;
  publishedLeavesReusedName: boolean;
}

/**
 * Drive one staged writer through the temp-name faults with a pinned UUID:
 * an occupied temporary name, a staged file replaced before publication, a
 * failed rename, and the temporary name reused right after publication.
 * `target` documents the published path; `write` must change what `read`
 * returns when it succeeds. Errors from the
 * writer are expected in the fault cases and are swallowed.
 */
export async function probeStagedWriter(options: {
  staged: string;
  target: string;
  write: () => unknown;
  read: () => string;
}): Promise<StagedWriterReport> {
  const { staged, write, read } = options;
  const attempt = async () => {
    try {
      await withFixedUuid(async () => {
        await write();
      });
    } catch {
      // Fault cases may legitimately reject.
    }
  };
  const content = (path: string) => {
    try {
      return fs.readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const clear = () => fs.rmSync(staged, { force: true });
  const baseline = read();

  fs.writeFileSync(staged, "foreign");
  await attempt();
  const collisionKeepsForeign = content(staged) === "foreign";
  const collisionKeepsTarget = read() === baseline;
  clear();

  await withFixedUuid(() =>
    swapStagedFileAfterWrite(
      (path) => path === staged,
      "foreign",
      async () => {
        await write();
      },
    ),
  );
  const swapNotPublished = read() === baseline;
  const swapKeepsForeign = content(staged) === "foreign";
  clear();
  // A writer that published the swapped bytes leaves an unreadable target;
  // further cases then compare against whatever is there now.
  const afterSwap = read();

  const { renameSync } = fs;
  const { rename } = fsp;
  const failing = [
    spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === staged) throw Object.assign(new Error("rename failed"), { code: "EIO" });
      renameSync(from, to);
    }) as typeof fs.renameSync),
    spyOn(fsp, "rename").mockImplementation((async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === staged) throw Object.assign(new Error("rename failed"), { code: "EIO" });
      await rename(from, to);
    }) as typeof fsp.rename),
  ];
  try {
    await attempt();
  } finally {
    for (const hook of failing) hook.mockRestore();
  }
  const failedRenameKeepsTarget = read() === afterSwap;
  const failedRenameRemovesOwnStage = !fs.existsSync(staged);
  clear();

  const reuse = [
    spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      renameSync(from, to);
      if (String(from) === staged) fs.writeFileSync(staged, "later");
    }) as typeof fs.renameSync),
    spyOn(fsp, "rename").mockImplementation((async (from: fs.PathLike, to: fs.PathLike) => {
      await rename(from, to);
      if (String(from) === staged) fs.writeFileSync(staged, "later");
    }) as typeof fsp.rename),
  ];
  try {
    await attempt();
  } finally {
    for (const hook of reuse) hook.mockRestore();
  }
  const publishedLeavesReusedName = content(staged) === "later" && read() !== afterSwap;
  clear();

  return {
    collisionKeepsForeign,
    collisionKeepsTarget,
    swapNotPublished,
    swapKeepsForeign,
    failedRenameKeepsTarget,
    failedRenameRemovesOwnStage,
    publishedLeavesReusedName,
  };
}

export const ALL_SAFE: StagedWriterReport = {
  collisionKeepsForeign: true,
  collisionKeepsTarget: true,
  swapNotPublished: true,
  swapKeepsForeign: true,
  failedRenameKeepsTarget: true,
  failedRenameRemovesOwnStage: true,
  publishedLeavesReusedName: true,
};
