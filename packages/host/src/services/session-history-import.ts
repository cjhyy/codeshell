import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  matchesHead,
  publishedHead,
  recordDirectoryActivity,
  type DirectoryActivity,
} from "./session-directory-activity.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { openSessionHistoryDatabase, SESSION_HISTORY_FILE } from "./session-history-store.js";

/**
 * Offline only. A normal projection commits multiple batches and may resume from
 * a cached checkpoint. Neither is appropriate when proving a legacy journal or
 * replacing one damaged index. Fold from scratch in a private, disposable DB.
 */
export function importSessionHistory(
  directory: StorageDatabase,
  destination: string | undefined,
  sessions: string,
  sessionId: string,
  coverage: string,
  commit: (publish: (rebuild: boolean) => void) => boolean,
) {
  const scratch = mkdtempSync(join(tmpdir(), "codeshell-history-"));
  try {
    let activity: DirectoryActivity | undefined;
    const index = new SessionHistoryIndex(scratch, sessions, {
      publish: (value) => {
        activity = value;
      },
    });
    try {
      const projected = index.project(sessionId, coverage);
      if (projected.status !== "ok") return { status: projected.status, reason: projected.reason };
      if (!activity || !projected.watermark)
        return { status: "empty", reason: "No published journal events" } as const;
    } finally {
      index.close();
    }
    const verified = activity;
    const install = () =>
      commit((rebuild) => {
        if (destination) replaceHistory(directory, sessionId);
        const current = rebuild
          ? matchesHead(verified, publishedHead(sessions, sessionId))
          : recordDirectoryActivity(directory, sessions, verified, false);
        if (!current) throw Error("Published session head changed during migration");
      });
    // Preview commits only to the temporary ledger, never accumulating a
    // second copy of every selected history.
    const ok = destination ? withHistory(directory, destination, scratch, install) : install();
    return ok
      ? ({ status: "ok" } as const)
      : ({ status: "conflict", reason: "Registration identity changed or reserved" } as const);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function withHistory(
  db: StorageDatabase,
  destination: string,
  scratch: string,
  run: () => boolean,
) {
  openSessionHistoryDatabase(destination).close();
  db.run("ATTACH DATABASE ? AS history", [join(destination, SESSION_HISTORY_FILE)]);
  try {
    db.run("ATTACH DATABASE ? AS staged", [join(scratch, SESSION_HISTORY_FILE)]);
    try {
      return run();
    } finally {
      db.exec("DETACH DATABASE staged");
    }
  } finally {
    db.exec("DETACH DATABASE history");
  }
}

// Inside the registration transaction. A failed insert rolls back settings,
// project clock and old index together. Both schemas use SESSION_HISTORY_FILE.
function replaceHistory(db: StorageDatabase, sessionId: string) {
  for (const table of ["turns", "items", "removed_items", "projection_state"]) {
    db.run(`DELETE FROM history.${table} WHERE sessionId=?`, [sessionId]);
    db.run(`INSERT INTO history.${table} SELECT * FROM staged.${table} WHERE sessionId=?`, [
      sessionId,
    ]);
  }
}
