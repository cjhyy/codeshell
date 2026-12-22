import { randomUUID } from "node:crypto";
import type { SessionState } from "@cjhyy/code-shell-core";
import { creationMount, isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type { SessionSettingChoices } from "@cjhyy/code-shell-core/session-v2";
import type { DirectorySource } from "./session-directory-writes.js";
import { hostQuickChatPrefix, isHostQuickChatId } from "./session-files.js";

/** The entry point supplies the authenticated principal and a current mount.
 * sessionId here always identifies the parent, even for a child input. */
export interface QuickChatAccess {
  hostId: string;
  projectId: string;
  sessionId: string;
  principal: string;
  cwd: string;
  rootId: string;
  identity: string;
  draftId?: string;
}

export type QuickChatGrant = { access: QuickChatAccess; ref: string };

export interface QuickChatParent {
  incarnation: string;
  draft: boolean;
  source: DirectorySource;
  settings: SessionSettingChoices;
  workspace?: SessionState["workspace"];
}

interface Link {
  sessionId: string;
  ref: string;
  proofId: string;
  projectId: string;
  parentId: string;
  parentIncarnation: string;
  rootId: string;
  identity: string;
  mount: string;
  fromDraft: number;
  childIncarnation: string | null;
  throughEventId: string | null;
  state: "creating" | "open" | "closing";
}

type Current = { incarnation: string; state: SessionState };

export interface QuickChatTarget {
  ref: string;
  sessionId: string;
  incarnation: string;
  throughEventId: string | null;
  parent: QuickChatParent;
}

function mountOf(cwd: string) {
  try {
    return creationMount(cwd);
  } catch {
    return null;
  }
}

/** Synchronous storage transactions only. Forking and disposal are performed
 * outside this class, by the Host that owns the live views. */
export class QuickChatDirectory {
  constructor(
    private readonly db: StorageDatabase,
    private readonly parent: (access: QuickChatAccess) => QuickChatParent | null,
    private readonly child: (access: QuickChatAccess, sessionId: string) => Current | null,
  ) {}

  inspect(access: QuickChatAccess) {
    return this.db.transaction(() => this.parent(access));
  }

  begin(access: QuickChatAccess, expectedParent: string) {
    return this.db.transaction(() => {
      const parent = this.parent(access);
      if (!parent || parent.incarnation !== expectedParent) return null;
      const mount = mountOf(access.cwd);
      if (!mount) return null;
      const existing = this.db.get<Link>(
        `SELECT * FROM quick_chat_links WHERE projectId=? AND parentId=?
         AND parentIncarnation=? AND state <> 'closing'`,
        [access.projectId, access.sessionId, parent.incarnation],
      );
      if (existing) {
        if (!this.matches(existing, access, parent, mount)) return null;
        return {
          kind: existing.state === "open" ? ("open" as const) : ("pending" as const),
          ref: existing.ref,
        };
      }
      const sessionId = hostQuickChatPrefix + randomUUID();
      const ref = randomUUID();
      const proofId = randomUUID();
      this.db.run(
        `INSERT INTO quick_chat_links
          (sessionId, ref, proofId, projectId, parentId, parentIncarnation,
           rootId, identity, mount, fromDraft, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating')`,
        [
          sessionId,
          ref,
          proofId,
          access.projectId,
          access.sessionId,
          parent.incarnation,
          access.rootId,
          access.identity,
          mount,
          parent.draft ? 1 : 0,
        ],
      );
      return { kind: "create" as const, sessionId, ref, proofId, parent };
    });
  }

  private matches(
    link: Link,
    access: QuickChatAccess,
    parent: QuickChatParent,
    mount: string | null,
  ) {
    return (
      link.projectId === access.projectId &&
      link.parentId === access.sessionId &&
      link.parentIncarnation === parent.incarnation &&
      link.rootId === access.rootId &&
      link.identity === access.identity &&
      link.mount === mount &&
      isQuickChatSessionId(link.sessionId)
    );
  }

  private checked(access: QuickChatAccess, ref: string, publish: boolean): QuickChatTarget | null {
    const link = this.db.get<Link>("SELECT * FROM quick_chat_links WHERE ref=?", [ref]);
    if (!link || link.state === "closing" || (!publish && link.state !== "open")) return null;
    const parent = this.parent(access);
    if (!parent || !this.matches(link, access, parent, mountOf(access.cwd))) return null;
    const current = this.child(access, link.sessionId);
    if (!current) return null;
    const { state, incarnation } = current;
    const proof = state.sessionV2Creation;
    const fork = state.forkedFrom;
    if (
      state.ephemeral !== true ||
      !proof ||
      proof.origin !== "desktop" ||
      proof.runtime !== "native" ||
      proof.id !== link.proofId ||
      proof.coverage !== incarnation ||
      proof.mount !== link.mount ||
      (link.fromDraft ? !!fork : fork?.mode !== "full" || fork.sessionId !== link.parentId) ||
      !this.db.get(
        `SELECT 1 FROM session_creation_receipts WHERE sessionId=? AND
            incarnation=? AND proofId=? AND hiddenV2=1`,
        [link.sessionId, incarnation, proof.id],
      )
    )
      return null;
    const throughEventId = fork?.throughEventId ?? null;
    if (link.state === "creating") {
      this.db.run(
        "UPDATE quick_chat_links SET state='open', childIncarnation=?, throughEventId=? WHERE ref=?",
        [incarnation, throughEventId, ref],
      );
    } else if (incarnation !== link.childIncarnation || throughEventId !== link.throughEventId) {
      return null;
    }
    return { sessionId: link.sessionId, ref, incarnation, throughEventId, parent };
  }

  publish(access: QuickChatAccess, ref: string) {
    return this.db.transaction(() => this.checked(access, ref, true));
  }

  resolve(access: QuickChatAccess, ref: string) {
    return this.db.transaction(() => this.checked(access, ref, false));
  }

  /** For the caller's existing directory transaction. Never open a nested transaction. */
  permits(
    key: Pick<QuickChatAccess, "hostId" | "projectId" | "sessionId">,
    grant: QuickChatGrant | undefined,
    principal?: string,
  ) {
    if (
      !grant ||
      grant.access.hostId !== key.hostId ||
      grant.access.projectId !== key.projectId ||
      (principal !== undefined && grant.access.principal !== principal)
    )
      return false;
    return this.checked(grant.access, grant.ref, false)?.sessionId === key.sessionId;
  }

  managed(sessionId: string) {
    return !!this.db.get("SELECT 1 FROM quick_chat_links WHERE sessionId=?", [sessionId]);
  }

  /** Trusted cleanup only. A revoked principal must not prevent cleanup. */
  retire(ref: string) {
    return this.db.transaction(() => {
      const row = this.db.get<{ sessionId: string }>(
        "SELECT sessionId FROM quick_chat_links WHERE ref=?",
        [ref],
      );
      if (!row || !isQuickChatSessionId(row.sessionId)) return null;
      this.db.run("UPDATE quick_chat_links SET state='closing' WHERE ref=?", [ref]);
      return row.sessionId;
    });
  }

  /** Only the exclusive owner of this store may run this at generation start.
   * Published views survive a utility restart. Unpublished writers cannot. */
  retireInterrupted() {
    return this.db.transaction(() => {
      const rows = this.db.all<{ sessionId: string }>(
        "SELECT sessionId FROM quick_chat_links WHERE state IN ('creating', 'closing')",
      );
      const ids: string[] = [];
      for (const { sessionId } of rows) {
        if (!isHostQuickChatId(sessionId) || !isQuickChatSessionId(sessionId)) continue;
        this.db.run("UPDATE quick_chat_links SET state='closing' WHERE sessionId=?", [sessionId]);
        ids.push(sessionId);
      }
      return ids;
    });
  }

  /** Called once, after the Hub owns its listener and before enabling views.
   * Keep the link until file and index cleanup both succeed. */
  retireWorkspace(workspace: Pick<QuickChatAccess, "projectId" | "rootId" | "identity" | "cwd">) {
    const { projectId, rootId, identity, cwd } = workspace;
    const mount = mountOf(cwd);
    if (!mount) throw Error("Quick Chat workspace is unavailable");
    return this.db.transaction(() => {
      const rows = this.db.all<{ sessionId: string; ref: string }>(
        "SELECT sessionId, ref FROM quick_chat_links WHERE projectId=? AND rootId=? AND identity=? AND mount=?",
        [projectId, rootId, identity, mount],
      );
      const ids: string[] = [];
      for (const { sessionId, ref } of rows) {
        if (!isHostQuickChatId(sessionId) || !isQuickChatSessionId(sessionId)) continue;
        this.db.run("UPDATE quick_chat_links SET state='closing' WHERE ref=?", [ref]);
        ids.push(sessionId);
      }
      return ids;
    });
  }

  retireParent(parentId: string) {
    return this.db.transaction(() => {
      this.db.run("UPDATE quick_chat_links SET state='closing' WHERE parentId=?", [parentId]);
      return this.db
        .all<{ sessionId: string }>("SELECT sessionId FROM quick_chat_links WHERE parentId=?", [
          parentId,
        ])
        .map((row) => row.sessionId)
        .filter(isQuickChatSessionId);
    });
  }
}
