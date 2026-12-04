import type { StorageReadHandlers } from "@cjhyy/code-shell-core/internal/storage";
import type { DiskSessionListOptions } from "./disk-session-list.js";
import { listIndexedDiskSessions } from "./indexed-disk-sessions.js";

export interface SessionHistoryRow {
  id: string;
  file: string | null;
  title: string | null;
  size: number;
  createdAt: number;
  updatedAt: number;
}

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
  "sessions/list": ({ db }, payload) =>
    listIndexedDiskSessions(
      { read: (sql, params) => db.all(sql, params) },
      payload as DiskSessionListOptions,
    ),
};
