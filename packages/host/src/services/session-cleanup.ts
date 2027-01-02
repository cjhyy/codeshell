import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { advanceProjectVersion } from "./session-directory-schema.js";
import { assertSessionFileId } from "./session-files.js";
import { purgeWorkOrders } from "./session-work-orders.js";
import { deleteSessionHistory, SESSION_HISTORY_FILE } from "./session-history-store.js";

/** Every directory table keyed by one Session id (`session_input_offsets` follows its inputs). */
const purgedTables = [
  "registered_sessions",
  "mobile_session_drafts",
  "session_inputs",
  "session_turn_queue",
  "session_queue_keys",
  "session_queue_merges",
  "session_settings",
  "session_meta",
  "session_meta_context",
  "session_revisions",
  "session_sources",
  "session_creation_receipts",
  "session_bot_peers",
  "session_title_attempts",
  "directory_activity",
  "directory_state",
  "directory_archives",
  "directory_writes",
  "directory_recovery_rebinds",
  "session_child_links",
  "quick_chat_links",
  "directory_restore_sessions",
] as const;

type Deletion = { sessionId: string; incarnation: string | null };

/** The directory writer owns deletion. The intent survives a crash between unlink,
 * the independent history commit and the final directory commit. Recovery never
 * unlinks a file or infers a deletion from an absent or unreadable session. */
export class SessionCleanup {
  private readonly removing = new Set<string>();

  constructor(
    private readonly db: StorageDatabase,
    private readonly directory: string,
    private readonly root: string,
    private readonly forget: (id: string) => void,
  ) {}

  private incarnation(id: string) {
    return this.db.get<{ incarnation: string }>(
      "SELECT incarnation FROM registered_sessions WHERE sessionId=? UNION ALL SELECT incarnation FROM mobile_session_drafts WHERE sessionId=? LIMIT 1",
      [id, id],
    )?.incarnation ?? null;
  }

  pending(id: string) {
    return !!this.db.get("SELECT 1 FROM session_deletions WHERE sessionId=?", [id]);
  }

  private absent(id: string) {
    return ["", ".jsonl", ".json"].every(suffix =>
      !lstatSync(join(this.root, id + suffix), { throwIfNoEntry: false }));
  }

  /** Retry only the database phase of an authorized deletion. A missing file
   * alone is never evidence of a deletion, even for a previously known id. */
  retry(sessionId: string): boolean {
    assertSessionFileId(sessionId);
    if (this.removing.has(sessionId) || isQuickChatSessionId(sessionId)) return false;
    const intent = this.db.get<Deletion>(
      "SELECT sessionId, incarnation FROM session_deletions WHERE sessionId=?", [sessionId],
    );
    return !!intent && this.finish(intent, true);
  }

  async remove(sessionId: string, removeFiles: () => Promise<void>) {
    assertSessionFileId(sessionId);
    if (isQuickChatSessionId(sessionId)) throw Error("Quick Chat requires a private view");
    if (this.retry(sessionId)) return;
    const deletion = this.db.transaction(() => {
      if (this.pending(sessionId) ||
          this.db.get("SELECT 1 FROM quick_chat_links WHERE parentId=?", [sessionId]))
        throw Error("Session deletion is busy");
      const incarnation = this.incarnation(sessionId);
      this.db.run("INSERT INTO session_deletions VALUES (?,?)", [sessionId, incarnation]);
      return { sessionId, incarnation };
    });
    this.removing.add(sessionId);
    try {
      await removeFiles();
    } catch (error) {
      this.finish(deletion);
      throw error;
    } finally {
      this.removing.delete(sessionId);
    }
    if (!this.finish(deletion)) throw Error("Session files or registration changed during deletion");
  }

  resume() {
    for (const row of this.db.all<Deletion>("SELECT * FROM session_deletions")) this.finish(row);
  }

  private finish({ sessionId, incarnation }: Deletion, retry = false) {
    assertSessionFileId(sessionId);
    return this.db.transaction(() => {
      const complete = this.incarnation(sessionId) === incarnation && this.absent(sessionId);
      if (retry && (!complete || !this.db.get(
        "SELECT 1 FROM session_deletions WHERE sessionId=? AND incarnation IS ?",
        [sessionId, incarnation],
      ))) return false;
      if (complete) {
        const path = join(this.directory, SESSION_HISTORY_FILE);
        if (lstatSync(path, { throwIfNoEntry: false })) {
          const history = sqliteDriver()!(path);
          try {
            history.exec("PRAGMA busy_timeout=100; PRAGMA synchronous=FULL");
            history.transaction(() => deleteSessionHistory(history, sessionId));
          } finally {
            history.close();
          }
        }
        this.purge(sessionId);
      }
      this.db.run("DELETE FROM session_deletions WHERE sessionId=?", [sessionId]);
      return complete;
    });
  }

  private purge(id: string) {
    const project = this.db.get<{ projectId: string }>(
      "SELECT projectId FROM registered_sessions WHERE sessionId=?", [id],
    );
    for (const table of ["session_input_offsets", "draft_creations", "desktop_draft_proofs"])
      this.db.run(
        `DELETE FROM ${table} WHERE token IN (SELECT token FROM session_inputs WHERE sessionId=?)`,
        [id],
      );
    this.db.run("DELETE FROM session_child_links WHERE childSessionId=?", [id]);
    purgeWorkOrders(this.db, id);
    for (const table of purgedTables)
      this.db.run(`DELETE FROM ${table} WHERE sessionId=?`, [id]);
    if (project) advanceProjectVersion(this.db, project.projectId);
    this.forget(id);
  }

  /** The only unscoped sweep, inside the caller's directory transaction. */
  purgeQuickChats(sessionId?: string): string[] {
    if (sessionId !== undefined && !isQuickChatSessionId(sessionId))
      throw new Error("Only a Quick Chat can be purged");
    if (sessionId !== undefined) assertSessionFileId(sessionId);
    const ids =
        sessionId !== undefined
          ? [sessionId]
          : this.db
              .all<{ sessionId: string }>(
                purgedTables
                  .map((table) => `SELECT sessionId FROM ${table} WHERE sessionId LIKE 'qchat-%'`)
                  .join(" UNION "),
              )
              .map((row) => row.sessionId)
              .filter(isQuickChatSessionId);
    for (const id of ids) this.purge(id);
    return ids;
  }
}
