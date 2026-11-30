import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, type Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { listSessionEntries } from "../session/session-list.js";

/**
 * Where usage receipts live under a Sessions root.
 *
 * A Session's receipts sit in its own directory (`<root>/<sid>/usage/`), next to
 * its state and transcript, so reading one Session's bill never opens another
 * Session's files. Sessions without a directory — deleted ones, and Sessions
 * that only ever lived in memory — keep theirs in `<root>/.usage-ledger/sessions/`.
 */

/** Receipt files are named by their 64-hex request id. */
export const RECEIPT_FILE = /^[a-f0-9]{64}\.json$/;
/** The pre-Session layout kept every receipt flat under one folder per namespace hash. */
const LEGACY_NAMESPACE_FOLDER = /^[a-f0-9]{64}$/;
/** Leaves libuv threads for the Session work the one-time move runs alongside. */
const MIGRATION_CONCURRENCY = 2;
const MIGRATION_DELAY_MS = 5_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * A Session id that is a plain directory name: SessionManager's allow-list
 * without a leading dot, so it can never name `.usage-ledger` or another
 * storage folder.
 */
export function isSessionDirectoryName(sessionId: string): boolean {
  return /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(sessionId) && !sessionId.includes("..");
}

function ledgerFolder(sessionsRoot: string): string {
  return join(sessionsRoot, ".usage-ledger");
}

/** Receipts of a Session without a directory; other ids are hashed, never joined. */
export function detachedReceiptDirectory(sessionsRoot: string, sessionId: string): string {
  const name = isSessionDirectoryName(sessionId) ? sessionId : sha256(sessionId);
  return join(ledgerFolder(sessionsRoot), "sessions", name);
}

/** The folder the pre-Session layout used for one namespace. */
export function legacyReceiptDirectory(sessionsRoot: string, namespace: string): string {
  return join(ledgerFolder(sessionsRoot), sha256(namespace));
}

export interface ReceiptDirectory {
  directory: string;
  withinSession: boolean;
}

/** Where this Session's receipts are written now, decided afresh at every write. */
export function receiptDirectory(sessionsRoot: string, sessionId: string): ReceiptDirectory {
  if (isSessionDirectoryName(sessionId)) {
    try {
      const info = lstatSync(join(sessionsRoot, sessionId));
      if (info.isDirectory() && !info.isSymbolicLink())
        return { directory: join(sessionsRoot, sessionId, "usage"), withinSession: true };
    } catch {
      /* No Session directory: the detached area below. */
    }
  }
  return { directory: detachedReceiptDirectory(sessionsRoot, sessionId), withinSession: false };
}

/** Creates only the `usage/` leaf inside a Session, so a late write cannot revive a deleted Session. */
export function ensureReceiptDirectory(target: ReceiptDirectory): void {
  if (!target.withinSession) {
    mkdirSync(target.directory, { recursive: true, mode: 0o700 });
    return;
  }
  try {
    mkdirSync(target.directory, { mode: 0o700 });
  } catch (error) {
    if (code(error) !== "EEXIST") throw error;
  }
}

/** Folders that can hold these Sessions' receipts; absent folders are listed as empty. */
export function sessionReceiptDirectories(
  sessionsRoot: string,
  sessionIds: readonly string[],
): string[] {
  const directories = new Set<string>();
  for (const sessionId of sessionIds) {
    if (isSessionDirectoryName(sessionId)) directories.add(join(sessionsRoot, sessionId, "usage"));
    directories.add(detachedReceiptDirectory(sessionsRoot, sessionId));
  }
  return [...directories];
}

/** Every receipt folder under the root: each Session's `usage/` and each detached Session. */
export function allReceiptDirectories(sessionsRoot: string): string[] {
  const directories: string[] = [];
  const subfolders = (folder: string) => {
    try {
      return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return [];
      throw error;
    }
  };
  for (const entry of subfolders(sessionsRoot))
    if (isSessionDirectoryName(entry.name))
      directories.push(join(sessionsRoot, entry.name, "usage"));
  const detached = join(ledgerFolder(sessionsRoot), "sessions");
  for (const entry of subfolders(detached)) directories.push(join(detached, entry.name));
  return directories;
}

/**
 * Persisted descendants of a Session by parent link, nearest first. Reads every
 * Session's state, so only child rollups without the usage index call it.
 */
export function descendantSessionIds(
  sessionsDir: string,
  sessionId: string,
  max = 9_999,
): string[] {
  const children = new Map<string, string[]>();
  for (const entry of listSessionEntries(sessionsDir, Number.MAX_SAFE_INTEGER, {
    includePreview: false,
  })) {
    if (!entry.parentSessionId) continue;
    const siblings = children.get(entry.parentSessionId) ?? [];
    siblings.push(entry.sessionId);
    children.set(entry.parentSessionId, siblings);
  }
  const found: string[] = [];
  const seen = new Set([sessionId]);
  for (let index = -1; index < found.length && found.length < max; index++) {
    const parent = index < 0 ? sessionId : found[index]!;
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child) || found.length >= max) continue;
      seen.add(child);
      found.push(child);
    }
  }
  return found;
}

/**
 * Before a Session directory is deleted, keeps its receipts in the detached
 * area so the money already spent stays in usage history. Throws when they
 * cannot be moved; callers must not delete the Session in that case.
 */
export async function detachSessionUsage(sessionsRoot: string, sessionId: string): Promise<void> {
  if (!isSessionDirectoryName(sessionId)) return;
  const source = join(sessionsRoot, sessionId, "usage");
  let names: string[];
  try {
    names = await readdir(source);
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return;
    throw error;
  }
  const target = detachedReceiptDirectory(sessionsRoot, sessionId);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await rename(source, target);
    return;
  } catch (error) {
    if (code(error) !== "ENOTEMPTY" && code(error) !== "EEXIST") throw error;
  }
  // Earlier receipts of a recreated Session already live there: merge by file.
  for (const name of names)
    if (RECEIPT_FILE.test(name)) await rename(join(source, name), join(target, name));
}

export interface LegacyMigrationResult {
  moved: number;
  quarantined: number;
  failed: number;
}

function receiptSessionId(raw: string): string | undefined {
  try {
    const sessionId = (JSON.parse(raw) as { sessionId?: unknown } | null)?.sessionId;
    return typeof sessionId === "string" &&
      sessionId.length > 0 &&
      sessionId.length <= 256 &&
      !/[\x00-\x1f]/.test(sessionId)
      ? sessionId
      : undefined;
  } catch {
    return undefined;
  }
}

async function migrateFile(
  sessionsRoot: string,
  file: string,
  name: string,
  result: LegacyMigrationResult,
): Promise<void> {
  try {
    if (!RECEIPT_FILE.test(name)) {
      // An interrupted write of the old layout; its receipt is the file beside it.
      if (name.endsWith(".tmp")) await unlink(file);
      return;
    }
    const sessionId = receiptSessionId(await readFile(file, "utf8"));
    let directory: string;
    if (sessionId === undefined) {
      directory = join(ledgerFolder(sessionsRoot), "invalid");
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } else {
      const target = receiptDirectory(sessionsRoot, sessionId);
      ensureReceiptDirectory(target);
      directory = target.directory;
    }
    await rename(file, join(directory, name));
    if (sessionId === undefined) result.quarantined++;
    else result.moved++;
  } catch (error) {
    // ENOENT: another migrating process moved it first.
    if (code(error) !== "ENOENT") result.failed++;
  }
}

/**
 * One-time move of the flat pre-Session layout into Session storage. Safe to
 * repeat and to run in several processes at once: every step is a rename, and
 * a file another process already moved is skipped. Unreadable receipts go to
 * `.usage-ledger/invalid/`; the old folder is removed once empty.
 */
export async function migrateLegacyUsageReceipts(
  sessionsRoot: string,
): Promise<LegacyMigrationResult> {
  const result: LegacyMigrationResult = { moved: 0, quarantined: 0, failed: 0 };
  let folders: Dirent[];
  try {
    folders = await readdir(ledgerFolder(sessionsRoot), { withFileTypes: true });
  } catch {
    return result;
  }
  for (const folder of folders) {
    if (!folder.isDirectory() || !LEGACY_NAMESPACE_FOLDER.test(folder.name)) continue;
    const legacy = join(ledgerFolder(sessionsRoot), folder.name);
    let names: string[];
    try {
      names = await readdir(legacy);
    } catch {
      continue;
    }
    let next = 0;
    const lane = async () => {
      while (next < names.length) {
        const name = names[next++]!;
        await migrateFile(sessionsRoot, join(legacy, name), name, result);
      }
    };
    await Promise.all(Array.from({ length: MIGRATION_CONCURRENCY }, lane));
    try {
      await rmdir(legacy);
    } catch {
      /* Not empty or already removed: the next start retries. */
    }
  }
  return result;
}

const scheduled = new Map<string, Promise<LegacyMigrationResult>>();

/**
 * Starts the legacy move in the background at most once per root in this
 * process, a few seconds after startup so it stays off the first run's path.
 */
export function scheduleLegacyUsageMigration(sessionsRoot: string): Promise<LegacyMigrationResult> {
  const key = resolve(sessionsRoot);
  let pending = scheduled.get(key);
  if (!pending) {
    pending = new Promise<void>((started) => {
      setTimeout(started, MIGRATION_DELAY_MS).unref?.();
    }).then(() => migrateLegacyUsageReceipts(key));
    scheduled.set(key, pending);
  }
  return pending;
}
