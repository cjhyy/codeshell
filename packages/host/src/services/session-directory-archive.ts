import { randomUUID } from "node:crypto";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import {
  currentProcessMark,
  parseProcessMark,
  processMarkStatus,
} from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { storedSessionMeta } from "./session-directory-writes.js";

type Transition = { sessionId: string; incarnation: string; token: string; committed: number };

/** `<pid>/<directory>/<transition>/<time>/<start value>`; older tokens end after the third part. */
function ownerGone(token: string): boolean {
  const [pid, , , at, start] = token.split("/");
  // Nothing dates an older token, so only an unused pid proves its owner gone.
  const mark = parseProcessMark({ pid: Number(pid), at: Number(at ?? Date.now()), start });
  return !!mark && processMarkStatus(mark) === "dead";
}

/** One durable fence across the workspace release and the SQLite/state.json
 * boundary. Only the committed metadata can supply the Core execution guard. */
export class DirectoryArchives {
  private readonly manager?: SessionManager;
  private readonly owner = process.pid + "/" + randomUUID() + "/";
  constructor(
    private readonly db: StorageDatabase,
    root: string | undefined,
    private readonly current: (id: string, coverage: string) => SessionState | undefined,
  ) {
    // Offline registration must not initialize, chmod or clean the source tree.
    if (root !== undefined) this.manager = new SessionManager(root);
  }

  pending(id: string) {
    return this.db.get<Transition>("SELECT * FROM directory_archives WHERE sessionId=?", [id]);
  }

  blocked(id: string) {
    return !!this.pending(id) || storedSessionMeta(this.db, id).archivedAt !== undefined;
  }

  // Called in the admitting transaction, before any asynchronous release.
  begin(id: string, coverage: string) {
    if (this.pending(id)) return;
    const { at, start = "" } = currentProcessMark();
    const token = this.owner + [randomUUID(), at, start].join("/");
    this.db.run("INSERT INTO directory_archives VALUES(?,?,?,0)", [id, coverage, token]);
    return token;
  }

  cancel(token: string) {
    this.db.run("DELETE FROM directory_archives WHERE token=? AND committed=0", [token]);
  }

  // Same transaction as the metadata, its versions and the replay receipt.
  commit(id: string, token: string) {
    if (this.pending(id)?.token !== token) throw Error("Archive no longer owns the Session");
    this.db.run("UPDATE directory_archives SET committed=1 WHERE token=?", [token]);
  }

  recover(id: string) {
    const pending = this.pending(id);
    if (!pending) return true;
    if (!pending.committed) {
      // A crashed release has no committed intent. Never finish a write for a
      // vanished principal or cancel a different process's live release.
      if (ownerGone(pending.token)) this.cancel(pending.token);
      return !this.pending(id);
    }
    return this.db.transaction(() => {
      const row = this.pending(id);
      if (!row) return true;
      if (row.token !== pending.token || !this.current(id, row.incarnation)) return false;
      const archivedAt = storedSessionMeta(this.db, id).archivedAt;
      if (!this.manager) return false;
      this.manager.setSessionArchived(id, archivedAt);
      const after = this.current(id, row.incarnation);
      if (!after || after.archivedAt !== archivedAt) throw Error("Archive guard unavailable");
      this.db.run("DELETE FROM directory_archives WHERE token=?", [row.token]);
      return true;
    });
  }

  close() {
    this.db.run("DELETE FROM directory_archives WHERE committed=0 AND token LIKE ?", [
      this.owner + "%",
    ]);
  }

  resume() {
    for (const { sessionId } of this.db.all<{ sessionId: string }>(
      "SELECT sessionId FROM directory_archives",
    )) {
      try {
        this.recover(sessionId);
      } catch {
        /* Keep fenced until the next attempt. */
      }
    }
  }
}
