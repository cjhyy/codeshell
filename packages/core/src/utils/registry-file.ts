import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";

function matches(file: BigIntStats, entry: BigIntStats): boolean {
  return entry.isFile() && entry.dev === file.dev && entry.ino === file.ino;
}

async function removeStagingFile(temporary: string, file: BigIntStats): Promise<void> {
  try {
    if (matches(file, await lstat(temporary, { bigint: true })))
      await rm(temporary, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** The caller owns the registry lock, path checks, schema and byte budget. */
export async function publishRegistryFile(
  path: string,
  contents: string,
  policy: { chmod: "before" | "after"; cleanup: "strict" | "best-effort" },
): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  let file: BigIntStats | undefined;
  let published = false;
  try {
    try {
      file = await handle.stat({ bigint: true });
      await handle.writeFile(contents, "utf8");
      if (process.platform !== "win32" && policy.chmod === "before") await handle.chmod(0o600);
    } finally {
      // A delayed write error reported by close must prevent publication.
      await handle.close();
    }
    if (!matches(file, await lstat(temporary, { bigint: true })))
      throw Error("Registry staging file was replaced");
    await rename(temporary, path);
    published = true;
    if (process.platform !== "win32" && policy.chmod === "after") {
      // The new version remains visible on permission failure. Never redirect
      // chmod through a changed path to a different file.
      const target = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        if (!matches(file, await target.stat({ bigint: true })))
          throw Error("Published registry was replaced");
        await target.chmod(0o600);
      } finally {
        await target.close();
      }
    }
  } finally {
    if (!published && file) {
      const cleanup = removeStagingFile(temporary, file);
      if (policy.cleanup === "strict") await cleanup;
      else await cleanup.catch(() => undefined);
    }
  }
}
