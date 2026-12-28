import { reclaimSessionOutput } from "@cjhyy/code-shell-core/internal";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  creationEvidence,
  inspectSession,
  lastRestriction,
  unconfirmedStart,
  type SessionRefusal,
} from "./session-creation-evidence.js";
import { listable } from "./session-directory-salvage.js";
import { advanceProjectVersion, advanceSessionRevision } from "./session-directory-schema.js";
import { directoryState } from "./session-directory-state.js";
import {
  recordInitialSettings,
  recordSessionSource,
  writeSessionMeta,
  type RegisteredSource,
} from "./session-directory-writes.js";
import { scanSessionDirectoriesSync } from "./session-files.js";

type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};
/** The one `directory_restore` row. */
type Ledger = { createdAt: number; source: string | null; lost: string; scanned: number };

export type Reclaimed = { restored: number; failed: string[] };
export type RestoreProgress = {
  /** Physical copy recovery with the original ledger still intact. */
  physical?: boolean;
  /** Sessions older than this ledger that lists show again. */
  restored: number;
  /** Sessions on disk that lists do not show. "damaged" is a history that does not verify. */
  refused: { sessionId: string; reason: Exclude<SessionRefusal, "legacy"> | "damaged" }[];
  /** Sessions without a creation proof. Nothing tells whether they were listed before. */
  legacy: number;
  /** A damaged ledger was set aside. False when there was none at all. */
  replaced: boolean;
  /** The pass that follows the new ledger, not a later retry of what it refused. */
  first: boolean;
  more: boolean;
};

/**
 * Registers the Sessions on disk again when a ledger began without them. The
 * queue is part of that ledger, so an interrupted pass goes on where it
 * stopped. Any other ledger has no queue: nothing is scanned or read for it.
 */
export class DirectoryRestore {
  private first?: boolean;
  private verifiedCopy = false;

  constructor(
    private readonly db: StorageDatabase,
    private readonly root: string,
    private readonly now: () => number,
    private readonly directory: {
      project(state: SessionState): string | undefined;
      /** No list ever shows this id, or a deletion or an unsent draft owns it. */
      excluded(sessionId: string): boolean;
      current(row: Registration): SessionState | undefined;
      refresh(sessionId: string): unknown;
      recordCreation(
        row: Registration,
        proofId: string,
        source: RegisteredSource,
        state: SessionState,
      ): void;
    },
  ) {}

  /** Only after the ordinary lookup failed. Never grant access from the old
   * listing. Its last verified facts can still show the owner that repair is needed. */
  recover(row: Registration, report?: Reclaimed) {
    if (this.directory.excluded(row.sessionId)) return;
    const found = inspectSession(this.root, row.sessionId, this.directory.project);
    if ("state" in found) return;
    const prior = found.displaced;
    if (
      !prior?.outputJournalBinding ||
      prior.startedAt !== row.createdAt ||
      this.directory.project(prior) !== row.projectId ||
      prior.outputJournalBinding.coverageIdentity !== row.incarnation
    )
      return;
    if (report) {
      try {
        const state = reclaimSessionOutput(this.root, row.sessionId, prior);
        if (state && this.directory.current(row)) {
          report.restored++;
          return state;
        }
      } catch {
        // An unverified journal stays closed. Other Sessions can still recover.
      }
      report.failed.push(row.sessionId);
    }
    return "unverified" as const;
  }

  /** One batch, latest Sessions first, inside the caller's transaction. */
  run(limit = 32) {
    const ledger = this.db.get<Ledger>("SELECT * FROM directory_restore");
    if (!ledger) return;
    const waiting = restorePending(this.db);
    if (!ledger.scanned) {
      for (const { id } of scanSessionDirectoriesSync(this.root).sort((a, b) => b.mtime - a.mtime))
        this.db.run("INSERT OR IGNORE INTO directory_restore_sessions VALUES (?, NULL)", [id]);
      this.db.run("UPDATE directory_restore SET scanned=1");
    } else if (this.first === undefined && !waiting)
      // Once per process: files that could not be read before may be back.
      this.db.run("UPDATE directory_restore_sessions SET reason=NULL WHERE reason<>'legacy'");
    this.first ??= waiting;
    this.verifiedCopy = false;
    const changed: { projectId: string; sessionId: string }[] = [];
    for (const { sessionId } of this.db.all<{ sessionId: string }>(
      "SELECT sessionId FROM directory_restore_sessions WHERE reason IS NULL ORDER BY rowid LIMIT ?",
      [limit],
    )) {
      if (this.verifiedCopy) break;
      const outcome = this.attempt(sessionId, ledger);
      if (typeof outcome === "string") {
        this.db.run("UPDATE directory_restore_sessions SET reason=? WHERE sessionId=?", [
          outcome,
          sessionId,
        ]);
        continue;
      }
      this.db.run("DELETE FROM directory_restore_sessions WHERE sessionId=?", [sessionId]);
      if (outcome) changed.push(outcome);
    }
    return { changed, progress: this.progress(ledger, this.first) };
  }

  private progress(ledger: Ledger, first: boolean): RestoreProgress {
    const before =
      "directory_state s JOIN registered_sessions r USING (sessionId) " +
      "LEFT JOIN directory_activity a ON a.sessionId=s.sessionId AND a.coverage=r.incarnation " +
      "WHERE s.listed=1 AND r.createdAt<?";
    const unlisted =
      "directory_restore_sessions WHERE reason IS NOT NULL " +
      "AND sessionId NOT IN (SELECT sessionId FROM directory_state)";
    const count = (from: string, ...params: number[]) =>
      this.db.get<{ n: number }>("SELECT count(*) AS n FROM " + from, params)!.n;
    return {
      restored: count(before + " AND coalesce(a.head,'') NOT LIKE 'damaged:%'", ledger.createdAt),
      refused: this.db.all<RestoreProgress["refused"][number]>(
        `SELECT sessionId, reason FROM ${unlisted} AND reason<>'legacy'
         UNION ALL SELECT s.sessionId, 'damaged' FROM ${before} AND a.head LIKE 'damaged:%'`,
        [ledger.createdAt],
      ),
      legacy: count(unlisted + " AND reason='legacy'"),
      replaced: ledger.source !== null,
      first,
      more: restorePending(this.db),
    };
  }

  /** One Session never stops the others, and a refused one leaves no row behind.
   * A ledger that fails stops the batch. */
  attempt(sessionId: string, ledger?: Ledger) {
    this.db.exec("SAVEPOINT restore_session");
    let outcome: ReturnType<DirectoryRestore["admit"]>;
    try {
      outcome = this.admit(sessionId, ledger);
    } catch (error) {
      // A value of the wrong type is refused before the ledger is even asked.
      if (this.db.raised(error) && !(error instanceof TypeError)) throw error;
      outcome = "unreadable";
    }
    if (typeof outcome === "string") this.db.exec("ROLLBACK TO restore_session");
    this.db.exec("RELEASE restore_session");
    return outcome;
  }

  /**
   * Registers one Session from what its own files prove, or returns why not.
   * Undefined means that it was never the directory's to list. Rows that are
   * still there win, and the files supply only what the ledger may have lost.
   */
  private admit(sessionId: string, ledger?: Ledger) {
    const { db, directory } = this;
    if (directory.excluded(sessionId)) return;
    let found = inspectSession(this.root, sessionId, directory.project);
    let row = db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
      sessionId,
    ]);
    if (!("state" in found)) {
      const prior = found.displaced;
      const incarnation = prior?.outputJournalBinding?.coverageIdentity;
      if (!prior || !incarnation || found.refusal !== "moved") return found.refusal;
      if (row) {
        if (
          row.incarnation !== incarnation ||
          row.createdAt !== prior.startedAt ||
          row.projectId !== directory.project(prior)
        )
          return "moved" as const;
      } else {
        const proof = creationEvidence(this.root, { state: prior, incarnation });
        if (typeof proof === "string") return proof;
      }
      try {
        this.verifiedCopy = true;
        reclaimSessionOutput(this.root, sessionId, prior);
      } catch {
        return "damaged" as const;
      }
      found = inspectSession(this.root, sessionId, directory.project);
      if (!("state" in found)) return found.refusal;
    }
    const { state, incarnation } = found;
    const evidence = creationEvidence(this.root, found);
    // A Session registered in this new ledger before the initial scan still
    // inherits the user's defaults. Missing overrides there are intentional.
    const needsRecovery = !row || !!(ledger?.source && row.createdAt < ledger.createdAt);
    if (row) {
      if (!directory.current(row)) return "moved" as const;
    } else {
      if (typeof evidence === "string") return evidence;
      // Its creator is still at work, or failed before there was a Session.
      const creating =
        ledger && state.startedAt >= ledger.createdAt && state.startedAt <= this.now();
      if (creating || unconfirmedStart(state)) return;
      const projectId = directory.project(state)!;
      row = { sessionId, projectId, createdAt: state.startedAt, incarnation };
      db.run("INSERT INTO registered_sessions VALUES (?, ?, ?, ?)", Object.values(row));
      advanceSessionRevision(db, sessionId);
    }
    const lost = (table: string) =>
      needsRecovery &&
      (!ledger?.source || lostRows(ledger, table)) &&
      !db.get(`SELECT 1 FROM ${table} WHERE sessionId=?`, [sessionId]);
    if (typeof evidence !== "string") {
      const { source, proofId } = evidence;
      if (source && lost("session_sources"))
        recordSessionSource(db, sessionId, incarnation, source);
      if (source && proofId && lost("session_creation_receipts"))
        directory.recordCreation(row, proofId, source, state);
    }
    if (lost("session_settings"))
      recordInitialSettings(db, sessionId, lastRestriction(state), this.now());
    if (state.archivedAt !== undefined && lost("session_meta"))
      writeSessionMeta(
        db,
        { sessionId, projectId: row.projectId, initial: true },
        { archived: true },
        state.archivedAt,
      );
    directory.refresh(sessionId);
    // One that a list cannot show would keep its whole project from being listed.
    if (!directoryState(db, row) || !listable(db, row)) return "unreadable" as const;
    advanceProjectVersion(db, row.projectId);
    return { projectId: row.projectId, sessionId };
  }
}

/** Whether the receipt of an input to this Session may have been lost with a
 * damaged ledger, so that finding none proves nothing. */
export function receiptsLost(db: StorageDatabase, { createdAt }: Registration): boolean {
  const ledger = db.get<Ledger>("SELECT * FROM directory_restore WHERE source IS NOT NULL");
  return !!ledger && createdAt < ledger.createdAt && lostRows(ledger, "session_inputs");
}

const lostRows = (ledger: Ledger, table: string) =>
  (JSON.parse(ledger.lost) as string[]).includes(table);

/** Whether Sessions on disk still wait to be registered again. */
export function restorePending(db: StorageDatabase): boolean {
  return !!db.get(
    `SELECT 1 FROM directory_restore WHERE scanned=0
     UNION ALL SELECT 1 FROM directory_restore_sessions WHERE reason IS NULL LIMIT 1`,
  );
}
