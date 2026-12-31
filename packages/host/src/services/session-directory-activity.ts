import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { readPublishedOutputStream } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { reconcileQueueInjections } from "./session-turn-queue.js";
import {
  advanceProjectVersion,
  DIRECTORY_FILE,
  directoryFileId,
} from "./session-directory-schema.js";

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
  // A worker can atomically publish state while we sample it. A head probe
  // delivers no events, so it is safe to re-open once, proving the entire
  // identity again. Further changes still surface as busy to the caller.
  const probe = () => readPublishedOutputStream(root, sessionId, { after }, () => {});
  const first = probe();
  const p = first.status === "changed" ? probe() : first;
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

/** Inside the caller's directory transaction. `advance` is false when the
 * same transaction registers the Session and moves the version itself. */
export function recordDirectoryActivity(
  db: StorageDatabase,
  root: string,
  value: DirectoryActivity,
  advance = true,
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
  // Lists read this row as committed; any listed change moves the version.
  if (
    advance &&
    ((prior?.activity ?? registration.createdAt) !== (activity ?? registration.createdAt) ||
      (prior?.firstMessage ?? null) !== firstMessage ||
      prior?.head.startsWith("damaged:"))
  )
    advanceProjectVersion(db, registration.projectId);
  return true;
}

/** The business worker owns the history connection. A failed cache update
 * cannot invalidate a verified history read. Missing entries are backfilled. */
export function directoryActivitySink(directory: string, root: string) {
  let db: StorageDatabase | undefined;
  let file: string | undefined;
  function database() {
    const current = directoryFileId(directory);
    if (current !== file) {
      db?.close();
      db = undefined;
      file = current;
    }
    return file ? (db ??= sqliteDriver()?.(join(directory, DIRECTORY_FILE))) : undefined;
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
    publish(value: DirectoryActivity, history?: StorageDatabase) {
      const connection = database();
      if (!connection) return;
      connection.transaction(() => {
        if (recordDirectoryActivity(connection, root, value) && history)
          reconcileQueueInjections(connection, history, value.sessionId, value.coverage);
      });
    },
    /**
     * Before a history projection. When it then fails, record the rejection
     * so lists, which read only this row, hide the Session until a later
     * publication, open or startup reconcile proves a changed journal.
     */
    guard(sessionId: string) {
      const head = publishedHead(root, sessionId);
      const proved = !("status" in head) && !!head.incarnation;
      // An unreadable journal is damage; a busy or moving one is not.
      const status = "status" in head ? head.status : "absent";
      if (!proved && status !== "damaged" && status !== "absent") return;
      const stamp = () => {
        const now = publishedHead(root, sessionId);
        if (proved)
          return matchesHead(head, now) ? rejectedHead(root, sessionId, head as Head) : "";
        const current = "status" in now ? now.status : now.incarnation ? "" : "absent";
        if (current !== status) return "";
        try {
          return rejectedHead(root, sessionId, { head: "unreadable:" + status } as Head);
        } catch {
          return "damaged:unreadable:" + status;
        }
      };
      const token = stamp();
      return () => {
        const connection = database();
        connection?.transaction(() => {
          if (!token || token !== stamp()) return;
          const row = connection.get<{ projectId: string; incarnation: string }>(
            "SELECT projectId,incarnation FROM registered_sessions WHERE sessionId=?",
            [sessionId],
          );
          if (!row || (proved && row.incarnation !== (head as Head).coverage)) return;
          const prior = readDirectoryActivity(connection, sessionId);
          const kept = prior?.coverage === row.incarnation ? prior : undefined;
          if (proved) {
            const { incarnation, watermark } = head as Head;
            if (kept && kept.incarnation === incarnation && kept.watermark > watermark) return;
          } else if (!kept?.incarnation) return; // Nothing published was lost.
          const { incarnation, watermark } = proved ? (head as Head) : kept!;
          connection.run("INSERT OR REPLACE INTO directory_activity VALUES(?,?,?,?,?,NULL,NULL)", [
            sessionId,
            row.incarnation,
            incarnation,
            watermark,
            token,
          ]);
          if (prior?.head !== token) advanceProjectVersion(connection, row.projectId);
        });
      };
    },
    close() {
      db?.close();
    },
  };
}
