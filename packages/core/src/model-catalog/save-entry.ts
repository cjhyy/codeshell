/**
 * saveCatalogEntry — backup + validate + upsert-write one CatalogEntry into a
 * user catalog file. Safe: backs up any existing file first, validates the
 * entry against the schema, leaves every other row as it was, and never writes
 * over a file it could not read. The agent-facing catalog edit tool wraps this;
 * key/credentials are NOT touched here (those go through the user's own Edit,
 * by design).
 */
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { BUILTIN_CATALOG } from "./builtin.js";
import { dirname } from "node:path";
import { catalogEntrySchema, type CatalogEntry } from "./types.js";
import { hasCatalogId, overlayCatalogEntry, upsertCatalogEntry } from "./upsert.js";
import { readBoundedRegularFile } from "../utils/bounded-file.js";
import { keepDamagedFile } from "../utils/damaged-file.js";
import { acquireFileLock, writeFileAtomic } from "../utils/file-mutex.js";

const MAX_USER_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_USER_CATALOG_ENTRIES = 256;
const BACKUP_STAMP_RE = /^[A-Za-z0-9._-]{1,128}$/;

interface CatalogWriteOptions {
  path: string;
  stamp: string;
  beforeCommit?: () => void;
  /** Desktop editors see the merged template. Null means create only. */
  expected?: { entry: unknown; origin: string } | null;
  /** A preset edit starts with the stored row, without inherited presets. */
  expectedStored?: unknown;
}

function matchesSnapshot(rows: unknown[], id: string, opts: CatalogWriteOptions): boolean {
  const matches = rows.filter((row) => hasCatalogId(row, id));
  if (matches.length > 1) return false;
  const current = matches[0];
  if ("expectedStored" in opts && !isDeepStrictEqual(current, opts.expectedStored ?? undefined))
    return false;
  if (opts.expected === undefined) return true;
  const builtin = BUILTIN_CATALOG.find((entry) => entry.id === id);
  if (opts.expected === null) return !builtin && !current;
  const parsed = catalogEntrySchema.safeParse(current);
  // Never flatten fields this version cannot display when replacing a row.
  if (current && (!parsed.success || !isDeepStrictEqual(parsed.data, current))) return false;
  const origin = builtin ? (current ? "user-override-of-builtin" : "builtin") : "user";
  const shown = parsed.success ? overlayCatalogEntry(builtin, parsed.data) : builtin;
  return (
    !!shown &&
    !!opts.expected.entry &&
    origin === opts.expected.origin &&
    isDeepStrictEqual(
      JSON.parse(JSON.stringify(shown)),
      JSON.parse(JSON.stringify(opts.expected.entry)),
    )
  );
}

const conflict = {
  ok: false,
  conflict: true,
  error: "Catalog entry changed. Reopen it before saving.",
};

export interface SaveCatalogResult {
  ok: boolean;
  conflict?: boolean;
  action?: "added" | "updated";
  error?: string;
  backup?: string;
}

function pathEntry(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Every row as it is on disk, or undefined when there is no file. Rows this
 * build does not understand are included: whoever writes has to keep them.
 */
export function readCatalogRows(path: string): { raw: string; rows: unknown[] } | undefined {
  let raw: string;
  try {
    raw = readBoundedRegularFile(
      path,
      MAX_USER_CATALOG_BYTES,
      "catalog must be a bounded regular file",
    ).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw keepDamagedFile(path, "it is not valid JSON");
  }
  if (!Array.isArray(rows)) throw keepDamagedFile(path, "it is not a list of model templates");
  return { raw, rows };
}

/** Nothing is written unless the previous content is kept first. */
function writeBackup(path: string, stamp: string, raw: string): string {
  const backup = `${path}.bak-${stamp}`;
  writeFileAtomic(backup, raw, { mode: 0o600, exclusive: true, createParent: false });
  return backup;
}

function writeCatalogAtomic(path: string, rows: unknown[]): void {
  const serialized = `${JSON.stringify(rows, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_USER_CATALOG_BYTES) {
    throw new Error("catalog exceeds its size limit");
  }
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentInfo = lstatSync(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error("catalog parent must be a real directory");
  }
  const target = pathEntry(path);
  if (target && (target.isSymbolicLink() || !target.isFile())) {
    throw new Error("catalog target must be a regular file");
  }
  writeFileAtomic(path, serialized, { mode: 0o600, createParent: false });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

/**
 * @param stamp caller-supplied unique suffix for the backup filename. Pass a
 *   timestamp/counter from the caller — core forbids Date.now() in some paths
 *   and tests need determinism.
 */
export function saveCatalogEntry(entry: unknown, opts: CatalogWriteOptions): SaveCatalogResult {
  // Validate the incoming entry first — never write a malformed catalog.
  const parsed = catalogEntrySchema.safeParse(entry);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid catalog entry: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const valid: CatalogEntry = parsed.data;
  if (!BACKUP_STAMP_RE.test(opts.stamp)) return { ok: false, error: "invalid backup stamp" };
  let release: (() => void) | undefined;
  try {
    release = acquireFileLock(opts.path);
    const existing = readCatalogRows(opts.path);
    const rows = existing?.rows ?? [];
    if (!matchesSnapshot(rows, valid.id, opts)) return { ...conflict };
    const previous = rows.find((row) => hasCatalogId(row, valid.id));
    if (previous !== undefined && !catalogEntrySchema.safeParse(previous).success)
      throw new Error(
        `the entry "${valid.id}" in ${opts.path} is not one this version understands. ` +
          "Correct or remove it there first",
      );
    if (previous === undefined && rows.length >= MAX_USER_CATALOG_ENTRIES)
      throw new Error("catalog has too many entries");
    opts.beforeCommit?.();
    const backup = existing && writeBackup(opts.path, opts.stamp, existing.raw);
    writeCatalogAtomic(opts.path, upsertCatalogEntry(rows, valid));
    return { ok: true, action: previous === undefined ? "added" : "updated", backup };
  } catch (e) {
    return {
      ok: false,
      error: `could not write catalog: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    release?.();
  }
}

export interface DeleteCatalogResult {
  ok: boolean;
  conflict?: boolean;
  removed: boolean;
  error?: string;
  backup?: string;
}

/**
 * Remove the entry with `id` from the user catalog file. Mirrors saveCatalogEntry's
 * backup + atomic-write safety. removed:false means the id wasn't in the user file
 * (a pristine built-in entry, or simply absent). The built-in catalog is code,
 * untouched — deleting a user override just lets getMergedCatalog fall back to the
 * built-in version ("reset" semantics).
 */
export function deleteUserCatalogEntry(id: string, opts: CatalogWriteOptions): DeleteCatalogResult {
  if (!BACKUP_STAMP_RE.test(opts.stamp)) {
    return { ok: false, removed: false, error: "invalid backup stamp" };
  }
  let release: (() => void) | undefined;
  try {
    release = acquireFileLock(opts.path);
    const existing = readCatalogRows(opts.path);
    if (!matchesSnapshot(existing?.rows ?? [], id, opts)) return { ...conflict, removed: false };
    if (!existing) return { ok: true, removed: false };
    opts.beforeCommit?.();
    const backup = writeBackup(opts.path, opts.stamp, existing.raw);
    const next = existing.rows.filter((row) => !hasCatalogId(row, id));
    const removed = next.length !== existing.rows.length;
    if (!removed) return { ok: true, removed: false, backup };
    writeCatalogAtomic(opts.path, next);
    return { ok: true, removed: true, backup };
  } catch (e) {
    return {
      ok: false,
      removed: false,
      error: `could not write catalog: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    release?.();
  }
}
