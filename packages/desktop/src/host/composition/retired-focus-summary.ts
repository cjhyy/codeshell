import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";

/** The retired Focus summary's derived cache, next to the Sessions. */
const SUMMARY_CACHE = ".focus-summary-v1.json";
/**
 * The retired Focus summary's usage receipts: the ledger's detached area for
 * its accounting id `focus-analysis`, which nothing else used.
 */
const SUMMARY_RECEIPTS = [".usage-ledger", "sessions", "focus-analysis"];
/** The ledger names a receipt by its 64-hex request id. */
const RECEIPT_FILE = /^[a-f0-9]{64}\.json$/;

async function kind(path: string): Promise<"file" | "directory" | "other" | "absent"> {
  try {
    const info = await lstat(path);
    return info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

async function remove(file: string): Promise<boolean> {
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The Focus summary and its usage purpose `focus_summary` are gone. Its cache
 * is derived data. Its receipts no longer pass the ledger's check, so left
 * behind they would mark every usage total incomplete. Both are removed when
 * found. The receipts are reached the way the ledger reaches them: through
 * links on the way to its `sessions` area, never through a linked receipt
 * folder or receipt (the ledger skips those too). A link is never removed,
 * and the folder only when empty. Returns how many files went.
 */
export async function removeRetiredFocusSummary(root: string = sessionsRoot()): Promise<number> {
  let removed = 0;
  const cache = join(root, SUMMARY_CACHE);
  if ((await kind(cache)) === "file" && (await remove(cache))) removed++;
  const folder = join(root, ...SUMMARY_RECEIPTS);
  if ((await kind(folder)) !== "directory") return removed;
  for (const name of await readdir(folder)) {
    const file = join(folder, name);
    if (RECEIPT_FILE.test(name) && (await kind(file)) === "file" && (await remove(file))) removed++;
  }
  try {
    await rmdir(folder);
  } catch {
    // Something else is in it: kept.
  }
  return removed;
}
