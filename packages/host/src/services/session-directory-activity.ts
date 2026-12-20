import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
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

type Head = Pick<DirectoryActivity, "coverage" | "incarnation" | "watermark" | "head">;
// Probe just the identity and published head, even after a missed output notification.
export function publishedHead(
  root: string,
  sessionId: string,
  observeJournal?: (identity: string) => void,
): Head | { status: "damaged" | "changed" | "unavailable" } {
  const after = { incarnation: "", position: { sequence: 0, offset: 0, hash: "0".repeat(64) } };
  const p = readPublishedOutputStream(root, sessionId, { after }, () => {});
  if (p.status === "absent")
    return { coverage: p.coverageIdentity, incarnation: "", watermark: 0, head: "" };
  if (p.status === "restart") {
    observeJournal?.(p.journalIdentity);
    return {
      coverage: p.coverageIdentity,
      incarnation: p.incarnation,
      watermark: p.published.sequence,
      head: p.published.hash,
    };
  }
  return { status: p.status === "ok" ? "changed" : p.status };
}

// A corrupt record beyond the verified checkpoint can have a valid publication
// header. Memoize the failed proof, never a replacement empty history. The
// filesystem change token only invalidates a rejection, never proves content.
function rejectedHead(root: string, sessionId: string, head: Head) {
  const dir = join(root, sessionId);
  const hash = createHash("sha256").update(head.head);
  function stamp(name: string) {
    const stat = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
    if (stat?.isFile()) hash.update([name, stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":"));
    return stat;
  }
  stamp("output-journal.jsonl");
  // A segmented journal can be repaired without touching its anchor. Consult
  // only Core's bounded manifest (already verified by the head probe), never
  // enumerate the directory or follow a name outside it.
  const manifest = "output-journal-segments.json";
  if (stamp(manifest)?.isFile()) {
    const fd = openSync(
      join(dir, manifest),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 32 * 1024) throw Error("Invalid segment manifest");
      const bytes = Buffer.alloc(stat.size);
      if (readSync(fd, bytes) !== bytes.length) throw Error("Incomplete segment manifest");
      const { segments } = JSON.parse(bytes.toString()).manifest;
      if (!Array.isArray(segments) || segments.length > 16) throw Error("Invalid segment count");
      for (const { name } of segments) {
        if (typeof name !== "string" || !/^output-segment-[a-f0-9-]{36}\.jsonl$/.test(name))
          throw Error("Invalid segment name");
        stamp(name);
      }
      stamp("history-archive.jsonl");
    } finally {
      closeSync(fd);
    }
  }
  return "damaged:" + hash.digest("hex");
}

export function directorySummary(
  db: StorageDatabase,
  root: string,
  sessionId: string,
  coverage: string,
  readOnly = false,
): DirectoryActivity | "damaged" | "busy" | "dirty" {
  const head = publishedHead(root, sessionId);
  if ("status" in head) return head.status === "damaged" ? "damaged" : "busy";
  if (head.coverage !== coverage) return "damaged";
  const prior = readDirectoryActivity(db, sessionId);
  if (prior && matchesHead(prior, head)) return prior;
  // A known stream cannot retreat behind its already verified checkpoint.
  if (
    prior?.coverage === coverage &&
    prior.incarnation === head.incarnation &&
    prior.watermark > head.watermark
  )
    return "damaged";
  if (
    prior?.head.startsWith("damaged:") &&
    prior.coverage === coverage &&
    prior.incarnation === head.incarnation &&
    prior.watermark === head.watermark
  ) {
    try {
      if (prior.head === rejectedHead(root, sessionId, head)) return "damaged";
    } catch {
      return "busy";
    }
  }
  if (head.incarnation) return "dirty";
  // Only Core's explicit absent result proves that there has never been output.
  if (prior?.coverage === coverage && prior.incarnation) return "damaged";
  if (readOnly) return "dirty";
  db.run("INSERT OR REPLACE INTO directory_activity VALUES(?,?,?,0,'',NULL,NULL)", [
    sessionId,
    coverage,
    "",
  ]);
  return { ...head, sessionId, firstMessage: null, activity: null };
}

export function matchesHead(value: Head, head: ReturnType<typeof publishedHead>) {
  return (
    !("status" in head) &&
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
  return db.transaction(() => recordDirectoryActivity(db, root, value));
}

/** Inside the caller's directory transaction. */
export function recordDirectoryActivity(
  db: StorageDatabase,
  root: string,
  value: DirectoryActivity,
) {
  const { sessionId, coverage, incarnation, watermark, head, firstMessage, activity } = value;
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
  if (prior && (prior.activity ?? registration.createdAt) !== (activity ?? registration.createdAt))
    advanceProjectVersion(db, registration.projectId, sessionId);
  return true;
}

/** The business worker owns the history connection. A failed cache update
 * cannot invalidate a verified history read. Missing entries are backfilled. */
export function directoryActivitySink(directory: string, root: string) {
  const path = join(directory, "directory.sqlite");
  let db: StorageDatabase | undefined;
  function database() {
    if (!db && !existsSync(path)) return;
    return (db ??= sqliteDriver()?.(path));
  }
  return {
    /** This worker's directory connection for Host-internal lookups, if a directory exists. */
    database,
    // Reproduce open's public identity without reloading directory summaries.
    registration(sessionId: string, coverage: string) {
      return database()?.get<{ projectId: string; createdAt: number }>(
        "SELECT projectId,createdAt FROM registered_sessions WHERE sessionId=? AND incarnation=?",
        [sessionId, coverage],
      );
    },
    publish(value: DirectoryActivity) {
      const connection = database();
      if (connection) applyDirectoryActivity(connection, root, value);
    },
    guard(sessionId: string) {
      const head = publishedHead(root, sessionId);
      if ("status" in head || !head.incarnation) return;
      const token = rejectedHead(root, sessionId, head);
      return () => {
        const connection = database();
        connection?.transaction(() => {
          if (
            !matchesHead(head, publishedHead(root, sessionId)) ||
            token !== rejectedHead(root, sessionId, head)
          )
            return;
          const prior = readDirectoryActivity(connection, sessionId);
          if (prior && prior.incarnation === head.incarnation && prior.watermark > head.watermark)
            return;
          connection.run(
            `INSERT OR REPLACE INTO directory_activity
            SELECT sessionId,incarnation,?,?,?,NULL,NULL FROM registered_sessions
            WHERE sessionId=? AND incarnation=?`,
            [head.incarnation, head.watermark, token, sessionId, head.coverage],
          );
        });
      };
    },
    close() {
      db?.close();
    },
  };
}
