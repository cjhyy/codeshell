import type { StorageReadHandlers } from "@cjhyy/code-shell-core/internal/storage";
import { readSessionListStateSync } from "@cjhyy/code-shell-host/session-files";
import type { DiskSessionListOptions, ListDiskSessionsResult } from "./disk-session-list.js";
import { MAX_HISTORY_STATE_BYTES } from "./session-history-summary.js";
import { listIndexedDiskSessions } from "./indexed-disk-sessions.js";

export interface SessionHistoryRow {
  id: string;
  file: string | null;
  title: string | null;
  size: number;
  createdAt: number;
  updatedAt: number;
}

export type SessionIndexPage = ListDiskSessionsResult | { publishedIds: string[] };

/** Session index reads served by the storage read thread. */
export const sessionIndexReads: StorageReadHandlers = {
  "sessions/history": ({ db }) =>
    db.all<SessionHistoryRow>(
      "SELECT id, file, title, size, created_at AS createdAt, updated_at AS updatedAt FROM session_history",
    ),
  "sessions/hubCandidates": ({ db }) =>
    db.all(
      "SELECT id AS dir, hub_activity_at AS lastActiveAt, hub_has_transcript AS hasTranscript FROM sessions WHERE hub_activity_at IS NOT NULL",
    ),
  // Busy errors from `db.all` propagate so the read thread can back off and retry.
  "sessions/list": async ({ db, sessionsRoot }, payload): Promise<SessionIndexPage | null> => {
    const options = payload as DiskSessionListOptions;
    if (options.sessionId === undefined) {
      // A legacy writer may publish state.json after the root watcher indexed
      // its directory. Check just those unfinished rows before trusting a page.
      const pending = db.all<{ id: string }>(
        "SELECT id FROM sessions WHERE state_mtime_ns IS NULL",
      );
      const publishedIds = pending.flatMap(({ id }) => {
        try {
          readSessionListStateSync(sessionsRoot, id, MAX_HISTORY_STATE_BYTES);
          return [id];
        } catch {
          return [];
        }
      });
      if (publishedIds.length) return { publishedIds };
    }
    return listIndexedDiskSessions({ read: (sql, params) => db.all(sql, params) }, options);
  },
};
