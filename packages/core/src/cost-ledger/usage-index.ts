import { lstatSync, opendirSync, readFileSync, type Dir } from "node:fs";
import { join } from "node:path";
import type { StorageDatabase } from "../storage/driver.js";
import { allReceiptDirectories, RECEIPT_FILE } from "./receipt-files.js";
import { MAX_RECEIPT_BYTES, validReceipt } from "./store.js";
import type { UsageReceipt } from "./types.js";

/**
 * Keeps the `usage_*` tables of a Sessions root's state database in step with
 * the receipt files. The files stay the source of truth; the tables can be
 * dropped and rebuilt. A folder whose modification time is unchanged is
 * skipped: every receipt write renames a file into its folder.
 */

/** Changed receipt files read per call, so one call never holds the storage thread for long. */
export const USAGE_INDEX_BATCH = 128;

interface IndexedFile {
  request_id: string;
  file_size: number;
  file_mtime_ns: string;
}

function parseReceipt(file: string, id: string, size: number): UsageReceipt | undefined {
  if (size > MAX_RECEIPT_BYTES) return undefined;
  try {
    const receipt: unknown = JSON.parse(readFileSync(file, "utf8"));
    return validReceipt(receipt) && receipt.requestId === id ? receipt : undefined;
  } catch {
    return undefined;
  }
}

function forget(db: StorageDatabase, where: string, params: string[]): void {
  db.run(
    `DELETE FROM usage_ancestors WHERE request_id IN (SELECT request_id FROM usage_requests WHERE ${where})`,
    params,
  );
  db.run(`DELETE FROM usage_requests WHERE ${where}`, params);
}

function indexDirectory(
  db: StorageDatabase,
  directory: string,
  mtime: string,
  budget: number,
): { complete: boolean; reads: number } {
  const known = new Map(
    db
      .all<IndexedFile>(
        "SELECT request_id, file_size, file_mtime_ns FROM usage_requests WHERE dir = ?",
        [directory],
      )
      .map((row) => [row.request_id, row]),
  );
  const listed = new Set<string>();
  const changed: Array<{
    id: string;
    size: number;
    mtime: string;
    receipt: UsageReceipt | undefined;
  }> = [];
  let complete = true;
  let handle: Dir;
  try {
    handle = opendirSync(directory);
  } catch {
    // Removed after the stat: the next call drops it with the other absent folders.
    return { complete: true, reads: 0 };
  }
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!entry.isFile() || !RECEIPT_FILE.test(entry.name)) continue;
      const id = entry.name.slice(0, -5);
      const file = join(directory, entry.name);
      let size: number;
      let fileMtime: string;
      try {
        const info = lstatSync(file, { bigint: true });
        size = Number(info.size);
        fileMtime = info.mtimeNs.toString();
      } catch {
        continue;
      }
      listed.add(id);
      const row = known.get(id);
      if (row && row.file_size === size && row.file_mtime_ns === fileMtime) continue;
      if (changed.length >= budget) {
        complete = false;
        break;
      }
      changed.push({ id, size, mtime: fileMtime, receipt: parseReceipt(file, id, size) });
    }
  } finally {
    handle.closeSync();
  }
  db.transaction(() => {
    for (const file of changed) {
      const receipt = file.receipt;
      db.run("DELETE FROM usage_ancestors WHERE request_id = ?", [file.id]);
      db.run(
        `INSERT OR REPLACE INTO usage_requests
           (request_id, dir, session_id, accounting_session_id, started_at, file_size, file_mtime_ns, receipt_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          file.id,
          directory,
          receipt?.sessionId ?? null,
          receipt?.accountingSessionId ?? null,
          receipt?.startedAt ?? null,
          file.size,
          file.mtime,
          receipt ? JSON.stringify(receipt) : null,
        ],
      );
      for (const ancestor of new Set(receipt?.ancestorAccountingIds ?? []))
        db.run("INSERT INTO usage_ancestors (request_id, ancestor_accounting_id) VALUES (?, ?)", [
          file.id,
          ancestor,
        ]);
    }
    if (!complete) return;
    for (const id of known.keys())
      if (!listed.has(id)) forget(db, "request_id = ? AND dir = ?", [id, directory]);
    // The time observed before listing: a write during the listing changes it again.
    db.run("INSERT OR REPLACE INTO usage_dirs (dir, mtime_ns) VALUES (?, ?)", [directory, mtime]);
  });
  return { complete, reads: changed.length };
}

/**
 * Indexes receipt folders that changed since the last call, reading at most
 * `budget` receipt files. `complete` is false until every folder is current;
 * callers repeat the call to finish a large backfill.
 */
export function reconcileUsageIndex(
  db: StorageDatabase,
  sessionsRoot: string,
  budget = USAGE_INDEX_BATCH,
): { complete: boolean; reads: number } {
  const indexed = new Map(
    db
      .all<{ dir: string; mtime_ns: string }>("SELECT dir, mtime_ns FROM usage_dirs")
      .map((row) => [row.dir, row.mtime_ns]),
  );
  const present = new Set<string>();
  let reads = 0;
  for (const directory of allReceiptDirectories(sessionsRoot)) {
    let mtime: string;
    try {
      const info = lstatSync(directory, { bigint: true });
      if (!info.isDirectory()) continue;
      mtime = info.mtimeNs.toString();
    } catch {
      continue;
    }
    present.add(directory);
    if (indexed.get(directory) === mtime) continue;
    const step = indexDirectory(db, directory, mtime, budget - reads);
    reads += step.reads;
    if (!step.complete) return { complete: false, reads };
  }
  const absent = [...indexed.keys()].filter((directory) => !present.has(directory));
  // Rows of an interrupted first pass have no folder entry yet.
  const orphaned = db
    .all<{ dir: string }>(
      "SELECT DISTINCT dir FROM usage_requests WHERE dir NOT IN (SELECT dir FROM usage_dirs)",
    )
    .map((row) => row.dir)
    .filter((directory) => !present.has(directory));
  if (absent.length || orphaned.length)
    db.transaction(() => {
      for (const directory of new Set([...absent, ...orphaned])) {
        forget(db, "dir = ?", [directory]);
        db.run("DELETE FROM usage_dirs WHERE dir = ?", [directory]);
      }
    });
  return { complete: true, reads };
}
