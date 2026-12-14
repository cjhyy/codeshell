import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

export function partitionForAutomation(jobId: string): string {
  return "persist:automation-browser-" + createHash("sha256").update(jobId).digest("hex");
}

async function existingEntry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Honor completed imports without opening or copying the old Chromium profile. */
export async function resolveAutomationPartition(
  jobId: string,
  sessionDataDir: string,
): Promise<string> {
  const partition = partitionForAutomation(jobId);
  const imported = partition + "-imported";
  const directory = join(sessionDataDir, "Partitions", imported.slice("persist:".length));
  const entry = await existingEntry(directory);
  if (!entry) return partition;

  const marker = join(directory, "codeshell-automation-storage-v1");
  if (entry.isDirectory() && (await existingEntry(marker))?.isFile()) {
    if ((await readFile(marker, "utf8")) === "complete") return imported;
  }
  throw new Error("Unfinished automation profile migration. The previous browser data was kept.");
}
