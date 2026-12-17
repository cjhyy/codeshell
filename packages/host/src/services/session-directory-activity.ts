import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPublishedOutputStream } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { advanceProjectVersion } from "./session-directory-schema.js";

export interface DirectoryActivity {
  sessionId: string;
  coverage: string;
  incarnation: string;
  watermark: number;
  head: string;
  activity: number | null;
  firstMessage: string | null;
}

// An impossible stream id asks for identity and published head only. This never
// walks journal records, even if the last output notification was lost.
export function publishedHead(root: string, sessionId: string) {
  const after = { incarnation: "", position: { sequence: 0, offset: 0, hash: "0".repeat(64) } };
  const p = readPublishedOutputStream(root, sessionId, { after }, () => {});
  if (p.status === "absent")
    return { coverage: p.coverageIdentity, incarnation: "", watermark: 0, head: "" };
  if (p.status === "restart")
    return {
      coverage: p.coverageIdentity,
      incarnation: p.incarnation,
      watermark: p.published.sequence,
      head: p.published.hash,
    };
}

export function matchesHead(value: DirectoryActivity, head: ReturnType<typeof publishedHead>) {
  return (
    !!head &&
    head.coverage === value.coverage &&
    head.incarnation === value.incarnation &&
    head.watermark === value.watermark &&
    head.head === value.head
  );
}

export function readDirectoryActivity(db: StorageDatabase, sessionId: string) {
  return db.get<DirectoryActivity>("SELECT * FROM directory_activity WHERE sessionId=?", [
    sessionId,
  ]);
}

/** Only called after the entire published chain has verified. Removed items
 * have already left items, including the previous first prompt after undo. */
export function projectedActivity(db: StorageDatabase, sessionId: string) {
  const row = db.get<{ json: string; turnId: string; itemId: string }>(
    `SELECT json,turnId,itemId FROM items WHERE sessionId=? AND parentItemId IS NULL
       AND type='userMessage' ORDER BY ordinal,ordinalInFrame,itemId,turnId LIMIT 1`,
    [sessionId],
  );
  let firstMessage: string | null = null;
  if (row) {
    const item = JSON.parse(row.json);
    if (
      row.turnId !== item.turnId ||
      row.itemId !== item.itemId ||
      item.type !== "userMessage" ||
      typeof item.text?.text !== "string"
    )
      throw Error("Invalid directory item");
    firstMessage = Array.from(item.text.text as string)
      .slice(0, 80)
      .join("");
  }
  const latest = db.get<{ activity: number }>(
    `SELECT coalesce(completedAt,startedAt) activity FROM items
      WHERE sessionId=? AND (completedAt IS NOT NULL OR startedAt IS NOT NULL)
      ORDER BY updatedOrdinal DESC, ordinal DESC, ordinalInFrame DESC, turnId DESC, itemId DESC LIMIT 1`,
    [sessionId],
  );
  return { firstMessage, activity: latest?.activity ?? null };
}

export function applyDirectoryActivity(
  db: StorageDatabase,
  root: string,
  value: DirectoryActivity,
) {
  const { sessionId, coverage, incarnation, watermark, head, firstMessage, activity } = value;
  return db.transaction(() => {
    const registration = db.get<{ projectId: string; createdAt: number }>(
      "SELECT projectId, createdAt FROM registered_sessions WHERE sessionId=? AND incarnation=?",
      [sessionId, coverage],
    );
    if (!registration || !matchesHead(value, publishedHead(root, sessionId))) return false;
    const prior = readDirectoryActivity(db, sessionId);
    if (
      prior?.coverage === coverage &&
      prior.incarnation === incarnation &&
      prior.watermark > watermark
    )
      return false;
    if (
      prior &&
      matchesHead(prior, value) &&
      prior.firstMessage === firstMessage &&
      prior.activity === activity
    )
      return true;
    db.run("INSERT OR REPLACE INTO directory_activity VALUES(?,?,?,?,?,?,?)", [
      sessionId,
      coverage,
      incarnation,
      watermark,
      head,
      activity,
      firstMessage,
    ]);
    // A first materialization belongs to registration. With an existing row,
    // the query compares the final title (including custom/generated overrides).
    if (
      prior &&
      (prior.activity ?? registration.createdAt) !== (activity ?? registration.createdAt)
    )
      advanceProjectVersion(db, registration.projectId, sessionId);
    return true;
  });
}

/** The business worker owns the history connection. A failed cache update
 * cannot invalidate a verified history read. Missing entries are backfilled. */
export function directoryActivitySink(directory: string, root: string) {
  const path = join(directory, "directory.sqlite");
  let db: StorageDatabase | undefined;
  return {
    publish(value: DirectoryActivity) {
      if (!db && !existsSync(path)) return;
      db ??= sqliteDriver()?.(path);
      if (db) applyDirectoryActivity(db, root, value);
    },
    close() {
      db?.close();
    },
  };
}
