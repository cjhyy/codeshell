import { SessionCleanup } from "./session-cleanup.js";
import { QuickChatDirectory, type QuickChatAccess, type QuickChatGrant, type QuickChatParent } from "./session-quick-chats.js";
import { importSessionHistory } from "./session-history-import.js";
import { DirectoryArchives } from "./session-directory-archive.js";
import {
  recordChildLink,
  verifiedChildLink,
  type ChildLinkRequest,
  type ChildLinkResult,
} from "./session-child-links.js";
import { recoveredEpoch } from "./session-directory-recovery.js";
import { SessionDirectoryQuery } from "./session-directory-query.js";
import { randomUUID } from "node:crypto";
import {
  unassignedSessionProject,
  type SessionInputKey,
  type SessionMetaPatch,
  type SessionSettingsPatch,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import { SessionOutputSelfHeal } from "./session-output-self-heal.js";
import {
  creationMount,
  isQuickChatSessionId,
  outputCoverageIncarnation,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  readSessionFileRangeSync,
  readSessionFileSync,
  readSessionListStateSync,
  statSessionFileSync,
} from "./session-files.js";
import {
  advanceProjectVersion,
  advanceSessionRevision,
  prepareDirectorySchema,
  projectVersion,
  sessionRevision,
} from "./session-directory-schema.js";
import {
  recordInitialSettings,
  recordSessionSource,
  storedSessionMeta,
  storedSessionSettings,
  storedSessionSource,
  writeSessionMeta,
  writeSessionSettings,
  type DirectoryWrite,
  type DirectoryWriteTarget,
  type RegisteredSource,
} from "./session-directory-writes.js";
// A sealed draft can only finish cleanup. No device can reserve a first turn
// against it, even after a crash between child disposal and the final commit.
const discardedDesktopDraft = "discarded:desktop";
const SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** Whole-record confirmation bound, kept for reservations without an offset. */
const LEGACY_CONFIRM_BYTES = 16 * 1024 * 1024;
/** Bytes scanned after a reservation's recorded transcript offset. */
const INPUT_CONFIRM_WINDOW_BYTES = 16 * 1024 * 1024;

type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};
type DraftScope = {
  rootId: string;
  identity: string;
  cwd?: string;
  draftId?: string;
  settings?: SessionSettingChoices;
};
type Draft = DraftScope & { projectId: string; principal: string; incarnation: string };
export type SessionV2Registration = Omit<Registration, "incarnation"> & {
  /** Recorded with the registration when the creating event proves it. */
  source?: RegisteredSource;
  settings?: SessionSettingChoices;
};
/** Who writes, and the roots that principal is authorized for right now. */
export type SessionDirectoryWriteAccess = {
  principal: string;
  rootIds: readonly string[];
  cwd?: string;
};
type DirectoryWriteKey = { hostId: string; sessionId: string; operationId: string };

function sameDirectory(cwd: string, expected: string) {
  try {
    return realpathSync(cwd) === realpathSync(expected);
  } catch {
    return false;
  }
}

export type SessionInputReservation = {
  inputId: string;
  principal: string;
  digest: string;
  token: string;
  turnId: string | null;
  rejection: string | null;
};

/** Owned by the Host storage worker. Opening a directory creates an empty
 * registration ledger. Reads never consult the legacy catalog or enumerate disk. */
export class SessionV2Directory {
  private readonly db: StorageDatabase;
  readonly hostId: string;
  readonly directory: SessionDirectoryQuery;
  readonly quickChats: QuickChatDirectory;
  // Unsent choices belong to the live draft. The client supplies them again
  // on reattachment. The creating input alone seeds the registered row.
  private readonly draftChoices = new Map<string, SessionSettingChoices>();
  private readonly cleanup: SessionCleanup;
  private readonly archives: DirectoryArchives;

  constructor(
    directory: string,
    private readonly root: string,
    private readonly unassignedRoot?: string,
    private readonly now: () => number = Date.now,
    private readonly offline?: { historyDirectory?: string; readOnly?: boolean },
  ) {
    const open = sqliteDriver();
    if (!open) throw new Error("Session v2 requires SQLite");
    if (!offline?.readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = open(join(directory, "directory.sqlite"), offline?.readOnly);
    try {
      if (offline?.readOnly) {
        db.exec("PRAGMA query_only=1; PRAGMA busy_timeout=0");
        const row = db.get<{ hostId: string }>("SELECT hostId FROM directory_meta");
        if (!row?.hostId) throw Error("Directory is not ready");
        this.hostId = row.hostId;
      } else {
        db.exec("PRAGMA busy_timeout=100; PRAGMA synchronous=FULL");
        this.hostId = db.transaction(() => prepareDirectorySchema(db));
      }
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
    this.cleanup = new SessionCleanup(db, directory, root, (id) => this.draftChoices.delete(id));
    if (!offline) {
      try {
        this.cleanup.resume();
      } catch (error) {
        db.close();
        throw error;
      }
    }
    this.archives = new DirectoryArchives(db, offline ? undefined : root, (sessionId, coverage) => {
      const row = db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
        sessionId,
      ]);
      return row?.incarnation === coverage ? this.current(row) : undefined;
    });
    this.quickChats = new QuickChatDirectory(
      db,
      (access) => this.quickChatParent(access),
      (access, sessionId) => this.quickChatSession(access, sessionId),
    );
    if (!offline) this.archives.resume();
    const selfHeal = offline ? undefined : new SessionOutputSelfHeal(root);
    this.directory = new SessionDirectoryQuery(
      db,
      root,
      this.hostId,
      (row) => this.current(row),
      this.archives,
      now,
      selfHeal?.heal.bind(selfHeal),
      offline ? undefined : (id) => this.cleanup.pending(id),
    );
  }

  private closed = false;
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.offline?.readOnly) this.archives.close();
    } finally {
      this.db.close();
    }
  }

  register(input: SessionV2Registration): boolean {
    return this.commit(input) === "created";
  }

  /** Offline only. A rebuild may replace history but never issue a registration
   * or touch settings, receipts, archives or project versions. */
  importHistory(
    input: SessionV2Registration & {
      rootId: string;
      cwd: string;
      coverage: string;
      revision: number;
      meta?: SessionMetaPatch;
      rebuild: boolean;
    },
  ) {
    if (!this.offline) throw Error("Offline history import required");
    const { sessionId, projectId, coverage, settings, meta, rebuild } = input;
    return importSessionHistory(
      this.db,
      this.offline.historyDirectory,
      this.root,
      sessionId,
      coverage,
      (publish) => {
        const check = (row: Registration) => {
          const state = this.current(row, [input.rootId], input.cwd);
          return row.incarnation === coverage &&
            state &&
            state.stateRevision === input.revision &&
            !state.outputRecoveryIncomplete &&
            !this.archives.pending(sessionId)
            ? state
            : undefined;
        };
        if (rebuild)
          return this.db.transaction(() => {
            const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
            if (!row || !check(row)) return false;
            publish(true);
            return true;
          });
        return (
          this.commit({ ...input, settings: undefined }, undefined, (row) => {
            const state = check(row);
            if (!state) throw Error("Session changed during registration");
            const target = { sessionId, projectId, initial: true } as const;
            const now = this.now();
            if (
              settings &&
              writeSessionSettings(this.db, target, settings, now).kind !== "committed"
            )
              throw Error("Invalid imported settings");
            // The ordinary archive command would also rewrite the source state.
            if (
              meta &&
              writeSessionMeta(this.db, target, meta, state.archivedAt ?? now).kind !== "committed"
            )
              throw Error("Invalid imported metadata");
            publish(false);
          }) === "created"
        );
      },
    );
  }

  /** Only the private Host creation channel knows the original proof id. */
  commitCreation(
    input: SessionV2Registration & {
      proofId: string;
      incarnation: string;
      cwd: string;
      rootId: string;
      source: RegisteredSource;
      /** Snapshot opened under the source grant, never supplied by the UI. */
      fork?: {
        mode: "summary" | "selection";
        sessionId: string;
        createdAt: number;
        settings: SessionSettingChoices;
        effective: SessionSettingChoices;
      };
      /** Supplied by the external recorder, never by a session client. */
      draftToken?: string;
    },
  ) {
    return this.commit(input, input);
  }

  private commit(
    { sessionId, projectId, createdAt, source, settings }: SessionV2Registration,
    expected?: Parameters<SessionV2Directory["commitCreation"]>[0],
    finish?: (row: Registration) => void,
  ): "created" | "duplicate" | "conflict" {
    return this.db.transaction(() => {
      if (this.cleanup.pending(sessionId)) return "conflict";
      const draft = this.draft(sessionId);
      if (draft && (!expected || draft.principal !== "desktop")) return "conflict";
      const current = this.readSession(sessionId);
      if (
        !current ||
        this.project(current.state) !== projectId ||
        current.state.startedAt !== createdAt
      )
        return "conflict";
      const { state, incarnation } = current;
      if (state.sessionV2Creation && !expected) return "conflict";
      if (expected) {
        const proof = state.sessionV2Creation;
        if (
          !proof ||
          !proof.id ||
          proof.id !== expected.proofId ||
          proof.origin !== expected.source.origin ||
          proof.runtime !== expected.source.runtime ||
          proof.coverage !== incarnation ||
          expected.incarnation !== incarnation ||
          !sameDirectory(state.cwd, expected.cwd) ||
          this.rootId(state) !== expected.rootId ||
          proof.mount !== creationMount(state.cwd) ||
          state.archivedAt !== undefined ||
          state.outputRecoveryIncomplete ||
          (proof.runtime === "native" && state.sessionV2CreatedAt !== createdAt)
        )
          return "conflict";
      }
      if (this.registeredProject(sessionId)) {
        const row = this.lookup({ hostId: this.hostId, sessionId, projectId });
        return expected &&
          row?.incarnation === incarnation &&
          row.createdAt === createdAt &&
          this.db.get(
            "SELECT 1 FROM session_creation_receipts WHERE sessionId=? AND incarnation=? AND proofId=?",
            [sessionId, incarnation, expected.proofId],
          )
          ? "duplicate"
          : "conflict";
      }
      if (expected?.fork) {
        const fork = expected.fork;
        const parent = this.admitted(this.hostId, fork.sessionId, [expected.rootId]);
        const choices = storedSessionSettings(this.db, fork.sessionId).settings;
        if (
          draft ||
          state.ephemeral ||
          state.forkedFrom?.sessionId !== fork.sessionId ||
          state.forkedFrom.mode !== fork.mode ||
          !parent ||
          parent.projectId !== projectId ||
          parent.createdAt !== fork.createdAt ||
          this.archives.pending(fork.sessionId) ||
          storedSessionMeta(this.db, fork.sessionId).archivedAt !== undefined ||
          choices.model !== fork.settings.model ||
          choices.permission !== fork.settings.permission ||
          choices.effort !== fork.settings.effort
        )
          return "conflict";
        // Pin only the resolved model and permission. Effort inherits only an
        // explicit choice. A Goal and live runtime state stay with the source.
        const { model, permission } = fork.effective;
        settings = { ...(model && { model }), ...(permission && { permission }), ...choices };
      }
      const row = { sessionId, projectId, createdAt, incarnation };
      if (draft && expected) {
        if (
          expected.draftToken &&
          expected.source.origin === "desktop" &&
          expected.source.runtime !== "native"
        ) {
          // The external recorder registers before it can take the first turn.
          // Consume exactly its pending reservation, without marking it accepted.
          if (
            !this.db.get(
              `SELECT 1 FROM draft_creations JOIN session_inputs USING (incarnation, token)
             WHERE sessionId=? AND incarnation=? AND token=? AND origin='desktop'
             AND mount=? AND rejection IS NULL AND turnId IS NULL`,
              [sessionId, draft.incarnation, expected.draftToken, creationMount(state.cwd)],
            )
          )
            return "conflict";
        } else {
          const staged = this.desktopCreation(draft, state, incarnation);
          if (!staged) return "conflict";
          settings = staged.settings;
        }
        this.promoteDraft(sessionId, draft, incarnation);
      }
      this.insert(row, source, settings);
      finish?.(row);
      if (expected) {
        this.recordCreation(row, expected.proofId, expected.source, state);
      }
      return "created";
    });
  }

  private recordCreation(
    { sessionId, incarnation, projectId }: Registration,
    proofId: string,
    source: RegisteredSource,
    state: SessionState,
  ) {
    const visible =
      source.origin === "desktop" &&
      source.runtime === "native" &&
      projectId !== unassignedSessionProject &&
      !state.ephemeral;
    this.db.run("INSERT INTO session_creation_receipts VALUES (?, ?, ?, ?)", [
      sessionId,
      incarnation,
      proofId,
      visible ? 0 : 1,
    ]);
  }

  /** Registration, source and version are one change inside the caller's transaction. */
  private insert(
    { sessionId, projectId, createdAt, incarnation }: Registration,
    source?: RegisteredSource,
    settings?: SessionSettingChoices,
  ) {
    this.db.run("INSERT INTO registered_sessions VALUES (?, ?, ?, ?)", [
      sessionId,
      projectId,
      createdAt,
      incarnation,
    ]);
    advanceSessionRevision(this.db, sessionId);
    if (source) recordSessionSource(this.db, sessionId, incarnation, source);
    if (settings) recordInitialSettings(this.db, sessionId, settings, this.now());
    this.directory.refreshState(sessionId, false);
    advanceProjectVersion(this.db, projectId);
  }

  /**
   * The Session's own choices, metadata and recorded source in one snapshot,
   * for a registered Session the caller may still read. Defaults are resolved
   * by the caller: this store never reads settings files.
   */
  sessionRecord(
    { hostId, sessionId }: Pick<DirectoryWriteKey, "hostId" | "sessionId">,
    rootIds: readonly string[],
    cwd?: string,
  ) {
    return this.db.transaction(() => {
      if (this.archives.pending(sessionId)) return null;
      const row = this.admitted(hostId, sessionId, rootIds, cwd);
      if (!row) return null;
      return {
        projectId: row.projectId,
        createdAt: row.createdAt,
        directoryVersion: projectVersion(this.db, row.projectId),
        /** For a prepared turn: unlike the version, other Sessions never move it. */
        revision: sessionRevision(this.db, row),
        ...storedSessionSettings(this.db, sessionId),
        meta: storedSessionMeta(this.db, sessionId),
        source: storedSessionSource(this.db, sessionId, row.incarnation),
      };
    });
  }

  /** Provider confirmation can change an existing source, never create one. */
  confirmRuntime(
    event: { sessionId: string } & (
      | { runtime: "native"; runId: string }
      | { runtime: "codex" | "claude-code" | "acp"; createdAt: number }
    ),
  ) {
    const { sessionId, runtime } = event;
    return this.db.transaction(() => {
      const projectId = this.registeredProject(sessionId);
      if (!projectId) return false;
      const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
      const state = row && this.current(row);
      if (!row || !state || state.outputRecoveryIncomplete || this.archives.blocked(sessionId))
        return false;
      if (
        event.runtime === "native"
          ? !event.runId || state.runId !== event.runId
          : state.startedAt !== event.createdAt || state.provider !== runtime
      )
        return false;
      const source = storedSessionSource(this.db, sessionId, row.incarnation);
      if (source.origin === "unknown" || source.origin === "cli-room" || source.runtime === runtime)
        return false;
      this.db.run(
        "UPDATE session_sources SET runtime=?, runtimeName=NULL WHERE sessionId=? AND incarnation=?",
        [runtime, sessionId, row.incarnation],
      );
      // Also when it switches back: a turn prepared for either provider is stale.
      advanceSessionRevision(this.db, sessionId);
      this.directory.refreshState(sessionId, false);
      advanceProjectVersion(this.db, projectId);
      return true;
    });
  }

  /** Claim at most one auxiliary job per physical Session. A failed attempt
   * stays claimed. Commit rechecks the registration and any manual rename. */
  generatedTitle(input: {
    sessionId: string;
    incarnation: string;
    runId: string;
    cwd: string;
    mount: string;
    room: boolean;
    title?: string;
  }): boolean {
    const { sessionId, incarnation, runId, cwd, mount, room, title } = input;
    return this.db.transaction(() => {
      const projectId = this.registeredProject(sessionId);
      if (!projectId || !runId || storedSessionMeta(this.db, sessionId).customTitle) return false;
      const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
      if (!row || row.incarnation !== incarnation || !this.current(row, undefined, cwd))
        return false;
      const source = storedSessionSource(this.db, sessionId, incarnation);
      if ((source.origin === "cli-room") !== room) return false;
      const eligible = (state: Readonly<SessionState>) =>
        !state.title &&
        !state.outputRecoveryIncomplete &&
        !this.archives.blocked(sessionId) &&
        state.startedAt === row.createdAt &&
        this.project(state) === projectId &&
        creationMount(state.cwd) === mount &&
        outputCoverageIncarnation(
          this.root,
          sessionId,
          state.startedAt,
          state.outputJournalBinding ?? null,
        ) === incarnation &&
        (room
          ? state.turnCount === 1 && !state.runId
          : state.runId === runId && state.status === "completed" && !state.lastCompletionKind);
      const attempt = this.db.get<{ runId: string }>(
        "SELECT runId FROM session_title_attempts WHERE sessionId=? AND incarnation=?",
        [sessionId, incarnation],
      );
      const manager = new SessionManager(this.root);
      const state = manager.readSessionState(sessionId);
      if (!state || !eligible(state)) return false;
      if (title === undefined) {
        if (attempt) return false;
        this.db.run("INSERT INTO session_title_attempts VALUES (?, ?, ?)", [
          sessionId,
          incarnation,
          runId,
        ]);
        return true;
      }
      if (attempt?.runId !== runId || !title.trim()) return false;
      manager.saveGeneratedTitle(sessionId, title, (latest) => {
        if (!eligible(latest)) throw Error("Session changed while generating title");
      });
      this.directory.refreshState(sessionId, false);
      advanceProjectVersion(this.db, projectId);
      return true;
    });
  }

  /** Null when the Session is not registered, was replaced on disk, or the
   * writer lost its root. A replay is admitted the same way before it is answered. */
  updateSettings(
    key: DirectoryWriteKey,
    patch: SessionSettingsPatch,
    access: SessionDirectoryWriteAccess,
  ) {
    return this.write(key, access, (target) =>
      writeSessionSettings(this.db, target, patch, this.now()),
    );
  }

  updateMeta(key: DirectoryWriteKey, patch: SessionMetaPatch, access: SessionDirectoryWriteAccess) {
    return this.commitMeta(key, patch, access);
  }

  private commitMeta(
    key: DirectoryWriteKey,
    patch: SessionMetaPatch,
    access: SessionDirectoryWriteAccess,
    fence?: string,
  ) {
    if (!fence && !this.archives.recover(key.sessionId)) return null;
    const result = this.write(key, access, (target) => {
      const answer = writeSessionMeta(this.db, target, patch, this.now());
      if (patch.archived !== undefined && answer.kind === "committed" && !answer.replayed) {
        const token = fence ?? this.archives.begin(key.sessionId, target.incarnation);
        if (!token) throw Error("Archive already pending");
        this.archives.commit(key.sessionId, token);
      }
      return answer;
    });
    if (patch.archived !== undefined && !this.archives.recover(key.sessionId)) return null;
    return result;
  }

  /** Only unregistered callers may consult a legacy archive flag. */
  archiveState(sessionId: string) {
    if (!this.archives.recover(sessionId)) throw Error("Archive in progress");
    return this.db.transaction(() => {
      const projectId = this.registeredProject(sessionId);
      if (!projectId) return { registered: false as const };
      const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
      if (!row || !this.current(row) || this.archives.pending(sessionId))
        throw Error("Session unavailable");
      return {
        registered: true as const,
        archivedAt: storedSessionMeta(this.db, sessionId).archivedAt,
      };
    });
  }

  beginArchiveRelease(sessionId: string) {
    if (!this.archives.recover(sessionId)) throw Error("Archive in progress");
    return this.db.transaction(() => {
      const projectId = this.registeredProject(sessionId);
      if (!projectId) return {};
      const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
      if (!row || !this.current(row)) throw Error("Session unavailable");
      const token = this.archives.begin(sessionId, row.incarnation);
      if (!token) throw Error("Archive in progress");
      return { token };
    });
  }

  /** Old Host commands have no operation id. They submit a desired state;
   * repeating it does not change the timestamp or advance either version. */
  archiveRegistered(sessionId: string, archived: boolean, fence?: string) {
    const projectId = this.registeredProject(sessionId);
    if (!projectId) return false;
    const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
    const state = row && this.current(row);
    if (!state || (archived && state.workspace?.kind === "worktree"))
      throw Error("Session workspace was not released");
    const result = this.commitMeta(
      { hostId: this.hostId, sessionId, operationId: randomUUID() },
      { archived },
      { principal: "host:archive", rootIds: [this.rootId(state)], cwd: state.cwd },
      fence,
    );
    if (result?.kind !== "committed") throw Error("Session archive unavailable");
    return true;
  }

  private write<T>(
    { hostId, sessionId, operationId }: DirectoryWriteKey,
    { principal, rootIds, cwd }: SessionDirectoryWriteAccess,
    apply: (target: DirectoryWriteTarget) => DirectoryWrite<T>,
  ): DirectoryWrite<T> | null {
    if (isQuickChatSessionId(sessionId) && this.quickChats.managed(sessionId)) return null;
    if (
      typeof principal !== "string" ||
      !principal ||
      typeof operationId !== "string" ||
      !operationId
    )
      return null;
    // The identity check and the write share one transaction, so the
    // registration cannot change between them.
    return this.db.transaction(() => {
      const row = this.admitted(hostId, sessionId, rootIds, cwd);
      if (!row) return null;
      const { projectId, incarnation } = row;
      return apply({ sessionId, projectId, incarnation, principal, operationId });
    });
  }

  private admitted(hostId: string, sessionId: string, rootIds: readonly string[], cwd?: string) {
    if (hostId !== this.hostId || !SESSION_ID.test(sessionId)) return undefined;
    if (!Array.isArray(rootIds) || !rootIds.length) return undefined;
    const row = this.db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId = ?", [
      sessionId,
    ]);
    return row && this.current(row, rootIds, cwd) ? row : undefined;
  }

  private quickChatSession(access: QuickChatAccess, sessionId: string) {
    if (!SESSION_ID.test(sessionId) || this.archives.blocked(sessionId)) return null;
    const row = this.lookup({ ...access, sessionId });
    const state = row && this.current(row, [access.rootId], access.cwd);
    if (!state || state.archivedAt !== undefined || state.outputRecoveryIncomplete) return null;
    return { state, incarnation: row.incarnation };
  }

  private quickChatParent(access: QuickChatAccess): QuickChatParent | null {
    const { sessionId, hostId, projectId, rootId, identity, principal, cwd } = access;
    if (
      this.offline ||
      hostId !== this.hostId ||
      !SESSION_ID.test(sessionId) ||
      isQuickChatSessionId(sessionId) ||
      !principal ||
      !identity ||
      !rootId ||
      !cwd
    )
      return null;
    const draft = this.draft(sessionId);
    if (draft) {
      if (
        draft.projectId !== projectId ||
        draft.principal !== principal ||
        draft.rootId !== rootId ||
        draft.identity !== identity ||
        draft.incarnation !== access.draftId
      )
        return null;
      return {
        incarnation: draft.incarnation,
        draft: true,
        source: { origin: "unknown" },
        settings: { ...this.draftChoices.get(draft.incarnation) },
      };
    }
    const current = this.quickChatSession(access, sessionId);
    if (!current || current.state.ephemeral) return null;
    const { incarnation, state } = current;
    if (state.sessionV2Creation) {
      try {
        if (state.sessionV2Creation.mount !== creationMount(cwd)) return null;
      } catch {
        return null;
      }
    }
    const source = storedSessionSource(this.db, sessionId, incarnation);
    if (source.origin === "cli-room") return null;
    return {
      incarnation,
      draft: false,
      source,
      workspace: state.workspace,
      ...storedSessionSettings(this.db, sessionId),
    };
  }

  private draft(sessionId: string) {
    return this.db.get<Draft>("SELECT * FROM mobile_session_drafts WHERE sessionId = ?", [
      sessionId,
    ]);
  }

  /** Recovery is tied to the same admitted workbench Session, even after its
   * journal prefix ages out. Older Session state has no creation proof. */
  recover({ sessionId, projectId }: Omit<SessionV2Registration, "createdAt">): boolean {
    const row = this.lookup({ hostId: this.hostId, projectId, sessionId });
    if (row) return !!this.current(row);
    const current = this.readSession(sessionId);
    if (
      !current ||
      current.state.sessionV2Creation ||
      this.project(current.state) !== projectId ||
      current.state.sessionV2CreatedAt !== current.state.startedAt
    )
      return false;
    return this.register({ sessionId, projectId, createdAt: current.state.startedAt });
  }

  /**
   * Trusted output-history recovery only, while its write fence is held and
   * before Core publishes the accepted checkpoint. Records that this exact
   * registration, still matching the Session on disk, expects that plan.
   */
  prepareRecoveryRebind(
    sessionId: string,
    projectId: string,
    planId: string,
  ): "prepared" | "unregistered" | "refused" {
    if (!SESSION_ID.test(sessionId) || typeof planId !== "string" || !planId) return "refused";
    return this.db.transaction(() => {
      const row = this.db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
        sessionId,
      ]);
      if (!row) return this.draft(sessionId) ? "refused" : "unregistered";
      if (row.projectId !== projectId || !this.current(row) || this.archives.pending(sessionId))
        return "refused";
      this.db.run("INSERT OR REPLACE INTO directory_recovery_rebinds VALUES (?, ?, ?)", [
        sessionId,
        row.incarnation,
        planId,
      ]);
      return "prepared";
    });
  }

  /** Whether a prepared recovery still awaits its registration change. */
  recoveryRebindPending(sessionId: string): boolean {
    if (!SESSION_ID.test(sessionId)) return false;
    return !!this.db.get("SELECT 1 FROM directory_recovery_rebinds WHERE sessionId=?", [sessionId]);
  }

  /**
   * Same fence as prepare. Moves the registration and everything bound to its
   * identity to the checkpoint Core published for the prepared plan, proven by
   * the checkpoint's own receipt chain back to the identity recorded at
   * prepare. Without a published checkpoint for that plan, discards the
   * preparation and keeps the registration. Never registers a Session.
   */
  settleRecoveryRebind(
    sessionId: string,
    projectId: string,
  ): "rebound" | "unchanged" | "unregistered" | "refused" {
    if (!SESSION_ID.test(sessionId)) return "refused";
    return this.db.transaction(() => {
      const row = this.db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
        sessionId,
      ]);
      const pending = this.db.get<{ incarnation: string; planId: string }>(
        "SELECT incarnation, planId FROM directory_recovery_rebinds WHERE sessionId=?",
        [sessionId],
      );
      if (!row) return pending || this.draft(sessionId) ? "refused" : "unregistered";
      if (row.projectId !== projectId || this.archives.pending(sessionId)) return "refused";
      const discard = () =>
        this.db.run("DELETE FROM directory_recovery_rebinds WHERE sessionId=?", [sessionId]);
      const current = this.readSession(sessionId);
      if (!current) return "refused";
      if (row.incarnation === current.incarnation) {
        if (!this.current(row) || (pending && pending.incarnation !== row.incarnation))
          return "refused";
        // The prepared plan was never published: the registration stays.
        if (pending) {
          discard();
          return "unchanged";
        }
        // A repeated settle after this registration already moved.
        return recoveredEpoch(this.root, sessionId, current.state, row.incarnation)
          ? "rebound"
          : "unchanged";
      }
      if (!pending || pending.incarnation !== row.incarnation) return "refused";
      const epoch = recoveredEpoch(this.root, sessionId, current.state, current.incarnation);
      if (
        !epoch ||
        epoch.planId !== pending.planId ||
        epoch.before !== row.incarnation ||
        this.project(epoch.previous) !== row.projectId ||
        this.rootId(epoch.previous) !== this.rootId(current.state) ||
        this.project(current.state) !== row.projectId ||
        current.state.startedAt !== row.createdAt
      )
        return "refused";
      const next = current.incarnation;
      for (const table of [
        "registered_sessions",
        "session_sources",
        "session_creation_receipts",
        "session_title_attempts",
        "session_inputs",
        "session_turn_queue",
        "session_queue_keys",
        "directory_writes",
      ])
        this.db.run(`UPDATE ${table} SET incarnation=? WHERE sessionId=? AND incarnation=?`, [
          next,
          sessionId,
          row.incarnation,
        ]);
      // Activity was materialized from the old journal; rebuild it.
      this.db.run("DELETE FROM directory_activity WHERE sessionId=?", [sessionId]);
      discard();
      if (!this.current({ ...row, incarnation: next })) throw Error("Recovered Session changed");
      this.directory.refreshState(sessionId, false);
      advanceProjectVersion(this.db, row.projectId);
      return "rebound";
    });
  }

  /** Called only after the platform has stopped execution and retired child views. */
  deleteSession(sessionId: string, removeFiles: () => Promise<void>) {
    if (this.offline) throw Error("Offline deletion is unavailable");
    return this.cleanup.remove(sessionId, removeFiles);
  }

  resumeDeletion(sessionId: string): boolean {
    return !this.offline && this.cleanup.retry(sessionId);
  }

  purgeQuickChats(sessionId?: string): string[] {
    return this.db.transaction(() => {
      const ids = this.cleanup.purgeQuickChats(sessionId);
      if (sessionId === undefined) {
        for (const draft of this.db.all<Draft & { sessionId: string }>(
          "SELECT * FROM mobile_session_drafts WHERE principal=?",
          [discardedDesktopDraft],
        ))
          this.finishDiscard(draft.sessionId, draft.incarnation);
      }
      return ids;
    });
  }

  registeredProject(sessionId: string): string | undefined {
    if (!SESSION_ID.test(sessionId)) return undefined;
    return this.db.get<{ projectId: string }>(
      "SELECT projectId FROM registered_sessions WHERE sessionId = ?",
      [sessionId],
    )?.projectId;
  }

  /** Pending first inputs and registered Sessions both belong to v2. */
  ownsSession(sessionId: string) {
    return !!(this.registeredProject(sessionId) || this.draft(sessionId));
  }

  /** The preload picks an optimistic display id. Only the Host can bind that
   * id to an authorized creation, and a later open failure never issues one. */
  prepareDesktopDraft(
    { hostId, projectId, sessionId }: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    { rootId, identity, draftId, settings }: DraftScope,
  ): string | null {
    return this.db.transaction(() => {
      if (
        hostId !== this.hostId ||
        !/^s-[a-z0-9]{1,12}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId) ||
        !identity ||
        !rootId ||
        this.cleanup.pending(sessionId) ||
        this.registeredProject(sessionId)
      )
        return null;
      const prior = this.draft(sessionId);
      if (prior) {
        if (
          prior.principal !== "desktop" ||
          prior.projectId !== projectId ||
          prior.rootId !== rootId ||
          prior.identity !== identity
        )
          return null;
        if (settings || draftId) {
          if (!settings || draftId !== prior.incarnation) return null;
          this.draftChoices.set(draftId, { ...settings });
        }
        return prior.incarnation;
      }
      if (settings || draftId) return null;
      if (existsSync(join(this.root, sessionId, "state.json"))) return null;
      const id = randomUUID();
      this.db.run("INSERT INTO mobile_session_drafts VALUES (?, ?, ?, ?, ?, ?)", [
        sessionId,
        projectId,
        "desktop",
        rootId,
        identity,
        id,
      ]);
      return id;
    });
  }

  /** Seal before stopping any child. Never translate a stale draft deletion
   * into deletion of a registered Session or an uncertain first submission. */
  discardDesktopDraft(
    {
      hostId,
      projectId,
      sessionId,
      draftId,
    }: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId"> & { draftId: string },
    { rootId, identity }: DraftScope,
    phase: "begin" | "finish",
  ): boolean {
    return this.db.transaction(() => {
      if (
        hostId !== this.hostId ||
        !SESSION_ID.test(sessionId) ||
        this.registeredProject(sessionId)
      )
        return false;
      const draft = this.draft(sessionId);
      if (
        !draft ||
        draft.projectId !== projectId ||
        draft.rootId !== rootId ||
        draft.identity !== identity ||
        draft.incarnation !== draftId
      )
        return false;
      if (phase === "finish")
        return draft.principal === discardedDesktopDraft && this.finishDiscard(sessionId, draftId);
      if (
        phase !== "begin" ||
        (draft.principal !== "desktop" && draft.principal !== discardedDesktopDraft)
      )
        return false;
      if (
        existsSync(join(this.root, sessionId, "state.json")) ||
        this.db.get("SELECT 1 FROM session_inputs WHERE sessionId=? AND rejection IS NULL", [
          sessionId,
        ]) ||
        this.db.get("SELECT 1 FROM quick_chat_links WHERE parentId=? AND parentIncarnation<>?", [
          sessionId,
          draftId,
        ])
      )
        return false;
      this.db.run("UPDATE mobile_session_drafts SET principal=? WHERE sessionId=?", [
        discardedDesktopDraft,
        sessionId,
      ]);
      this.db.run("UPDATE quick_chat_links SET state='closing' WHERE parentId=?", [sessionId]);
      return true;
    });
  }

  private finishDiscard(sessionId: string, incarnation: string): boolean {
    if (this.db.get("SELECT 1 FROM quick_chat_links WHERE parentId=?", [sessionId])) return false;
    const tokens = "SELECT token FROM session_inputs WHERE sessionId=? AND incarnation=?";
    for (const table of ["session_input_offsets", "desktop_draft_proofs", "draft_creations"])
      this.db.run("DELETE FROM " + table + " WHERE token IN (" + tokens + ")", [
        sessionId,
        incarnation,
      ]);
    this.db.run("DELETE FROM session_inputs WHERE sessionId=? AND incarnation=?", [
      sessionId,
      incarnation,
    ]);
    this.db.run("DELETE FROM mobile_session_drafts WHERE sessionId=? AND incarnation=?", [
      sessionId,
      incarnation,
    ]);
    this.draftChoices.delete(incarnation);
    return true;
  }

  inputReservation(
    key: SessionInputKey,
    rootIds: readonly string[],
    principal: string,
    digest?: string,
    reserve = digest !== undefined,
    draftScope?: DraftScope,
    authorizedRoots?: readonly DraftScope[],
    hub?: { allowFresh: boolean },
    quickChat?: QuickChatGrant,
    queueGrant?: string,
  ) {
    return this.db.transaction(() => {
      if (this.cleanup.pending(key.sessionId)) return null;
      if (key.hostId !== this.hostId || !SESSION_ID.test(key.sessionId)) return null;
      if (isQuickChatSessionId(key.sessionId)) {
        if (draftScope || !this.quickChats.permits(key, quickChat, principal)) return null;
      } else if (quickChat) return null;
      const registration = this.lookup(key);
      if (!registration && this.registeredProject(key.sessionId)) return null;
      const state = registration && this.current(registration, rootIds);
      let incarnation: string;
      if (registration) {
        if (
          !state ||
          this.archives.pending(key.sessionId) ||
          (!hub && this.archives.blocked(key.sessionId)) ||
          state.outputRecoveryIncomplete
        )
          return null;
        if (
          storedSessionSource(this.db, key.sessionId, registration.incarnation).origin ===
          "cli-room"
        )
          return null; // Only room.* owns this CLI and its input receipts.
        incarnation = registration.incarnation;
      } else {
        const draft = this.draft(key.sessionId);
        if (principal === "desktop") {
          if (
            !draft ||
            hub ||
            (reserve && (!draftScope?.cwd || draftScope.draftId !== draft.incarnation))
          )
            return null;
        } else if (!principal.startsWith(hub ? "hub:" : "mobile:")) return null;
        const root = draft ?? draftScope;
        if (
          !root ||
          !authorizedRoots?.some(
            ({ rootId, identity }) => rootId === root.rootId && identity === root.identity,
          )
        )
          return null;
        if (draft) {
          if (
            draft.projectId !== key.projectId ||
            draft.principal !== principal ||
            (draftScope &&
              (draftScope.rootId !== draft.rootId || draftScope.identity !== draft.identity))
          )
            return null;
          incarnation = draft.incarnation;
        } else {
          // Only an existing selected, Host-minted ID can reach this private input.
          if ((hub && !hub.allowFresh) || existsSync(join(this.root, key.sessionId, "state.json")))
            return null;
          if (!reserve) return { kind: "missing" as const };
          if (digest === undefined) return null;
          incarnation = randomUUID();
          this.db.run("INSERT INTO mobile_session_drafts VALUES (?, ?, ?, ?, ?, ?)", [
            key.sessionId,
            key.projectId,
            principal,
            root.rootId,
            root.identity,
            incarnation,
          ]);
        }
      }
      const rows = this.db.all<SessionInputReservation & { operationId: string }>(
        "SELECT operationId, inputId, principal, digest, token, turnId, rejection FROM session_inputs " +
          "WHERE sessionId = ? AND incarnation = ? AND (operationId = ? OR inputId = ?)",
        [key.sessionId, incarnation, key.operationId, key.inputId],
      );
      if (rows.length) {
        const [row] = rows;
        if (
          rows.length !== 1 ||
          row.operationId !== key.operationId ||
          row.inputId !== key.inputId ||
          row.principal !== principal ||
          (digest !== undefined && row.digest !== digest)
        )
          return { kind: "conflict" as const };
        return {
          kind: "existing" as const,
          token: row.token,
          turnId: row.turnId,
          rejection: row.rejection,
        };
      }
      if (!reserve || digest === undefined) return { kind: "missing" as const };
      // A historical queue key cannot become a new direct input. Validate the
      // live claim in the SAME writer transaction as the durable reservation.
      if (principal.startsWith("mobile:account:")) {
        if (!queueGrant) return null;
        const address = [key.sessionId, incarnation];
        if (
          this.db.get(
            "SELECT 1 FROM session_queue_keys WHERE sessionId=? AND incarnation=? AND (inputId=? OR id=?)",
            [...address, key.inputId, key.operationId],
          )
        ) {
          const row = this.db.get<{ entries: string }>(
            "SELECT entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?",
            address,
          );
          const entries = JSON.parse(row?.entries ?? "[]") as Array<{
            inputId: string;
            principal: string;
            grant?: string;
            token?: string;
            held?: string;
            status: string;
            relayInput?: string;
          }>;
          const claim = entries.find((e) => e.inputId === key.inputId);
          if (
            !claim?.token ||
            (claim.relayInput && claim.relayInput !== key.inputId) ||
            entries.some(
              (e) =>
                e.token === claim.token &&
                (e.status !== "unconfirmed" ||
                  e.held ||
                  e.grant !== queueGrant ||
                  e.principal !== principal),
            )
          )
            return { kind: "conflict" as const };
        }
      }
      // Replays can read their old receipt after promotion. A stale first
      // send cannot start a different turn on the registered Session.
      if (registration && draftScope?.draftId) return null;
      if (!registration) {
        if (!draftScope) return null;
        if (
          this.db.get(
            "SELECT 1 FROM session_inputs WHERE sessionId = ? AND incarnation = ? AND rejection IS NULL",
            [key.sessionId, incarnation],
          )
        )
          return { kind: "conflict" as const };
      }
      const token = randomUUID();
      this.db.run("INSERT INTO session_inputs VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)", [
        key.sessionId,
        key.operationId,
        key.inputId,
        principal,
        digest,
        token,
        incarnation,
      ]);
      if (!registration && draftScope) {
        this.db.run("INSERT INTO draft_creations VALUES (?, ?, ?, ?, ?)", [
          token,
          incarnation,
          principal === "desktop" ? "desktop" : hub ? "hub" : "mobile",
          draftScope.cwd ? creationMount(draftScope.cwd) : null,
          JSON.stringify(draftScope.settings ?? {}),
        ]);
      }
      // The token is new, so its durable row can only follow the current end.
      const offset = this.transcriptSize(key.sessionId);
      if (offset !== undefined)
        this.db.run("INSERT INTO session_input_offsets VALUES (?, ?)", [token, offset]);
      return { kind: "reserved" as const, token };
    });
  }

  /** Bind the Host's admission to precisely the first input that can publish it.
   * The directory row and settings stay invisible until saveInputReceipt commits. */
  stageDraftSettings(
    sessionId: string,
    token: string,
    initial: SessionSettingChoices,
    binding?: {
      proofId: string;
      runtime: RegisteredSource["runtime"];
      rootId: string;
      projectId: string;
      cwd: string;
    },
  ): boolean {
    return this.db.transaction(() => {
      const draft = this.draft(sessionId);
      if (!draft) return false;
      const pending = this.db.get<{ origin: string; mount: string | null }>(
        `SELECT origin, mount FROM session_inputs JOIN draft_creations USING (incarnation, token)
         WHERE session_inputs.sessionId=? AND incarnation=? AND token=?
         AND rejection IS NULL AND turnId IS NULL`,
        [sessionId, draft.incarnation, token],
      );
      if (!pending || (pending.origin === "desktop") !== !!binding) return false;
      if (binding) {
        if (
          !binding.proofId ||
          binding.projectId !== draft.projectId ||
          binding.rootId !== draft.rootId ||
          pending.mount !== creationMount(binding.cwd) ||
          this.db.get("SELECT 1 FROM desktop_draft_proofs WHERE token=? OR proofId=?", [
            token,
            binding.proofId,
          ])
        )
          return false;
        this.db.run("INSERT INTO desktop_draft_proofs VALUES (?, ?, ?)", [
          token,
          binding.proofId,
          binding.runtime,
        ]);
      }
      this.db.run("UPDATE draft_creations SET settings=? WHERE token=? AND incarnation=?", [
        JSON.stringify(initial),
        token,
        draft.incarnation,
      ]);
      return true;
    });
  }

  /** Match the external recorder's durable acceptance to a Host reservation
   * before the phone has had a chance to request its receipt. */
  mobileDraftKey(sessionId: string, inputId: string, token: string): SessionInputKey | undefined {
    const row = this.db.get<{ projectId: string; operationId: string }>(
      `SELECT d.projectId, i.operationId FROM mobile_session_drafts d
       JOIN session_inputs i ON d.incarnation=i.incarnation AND d.sessionId=i.sessionId
       JOIN draft_creations c ON c.token=i.token AND c.incarnation=d.incarnation
       WHERE d.sessionId=? AND i.inputId=? AND i.token=? AND i.rejection IS NULL AND c.origin='mobile'`,
      [sessionId, inputId, token],
    );
    if (row) return { hostId: this.hostId, sessionId, inputId, ...row };
  }

  /** The recorder proves the first durable row once. Moving output cannot
   * make that acceptance disappear from subsequent queries. */
  rememberInput(key: SessionInputKey, token: string, turnId: string | null): string | null {
    return this.saveInputReceipt(key, token, turnId);
  }

  private saveInputReceipt(
    key: SessionInputKey,
    token: string,
    turnId: string | null,
    readProof?: () => ReturnType<SessionV2Directory["readSession"]>,
  ): string | null {
    const args = [key.sessionId, key.operationId, key.inputId, token];
    return this.db.transaction(() => {
      const proof = readProof?.();
      if (readProof && !proof) return null;
      if (key.hostId !== this.hostId) return null;
      const receipt = this.db.get<{ turnId: string | null }>(
        "SELECT turnId FROM session_inputs WHERE sessionId = ? AND operationId = ? AND inputId = ? " +
          "AND token = ? AND rejection IS NULL",
        args,
      );
      if (!receipt) return null;
      const accepted = receipt.turnId ?? turnId;
      if (!accepted || (proof && accepted !== turnId)) return null;
      if (!this.publishDraft(key, token, proof)) return null;
      if (!receipt.turnId) {
        this.db.run(
          "UPDATE session_inputs SET turnId = ? WHERE sessionId = ? AND operationId = ? AND inputId = ? AND token = ?",
          [accepted, ...args],
        );
      }
      return accepted;
    });
  }

  /** Recover a Hub first input from the persisted reservation. A Worker hint
   * can trigger this without a browser, but only the reserved row can prove it. */
  recoverHubInput(
    { projectId, sessionId }: Pick<SessionInputKey, "projectId" | "sessionId">,
    root: DraftScope & { cwd: string },
    principal?: string,
  ): "registered" | "pending" | "denied" | "unclaimed" {
    if (!SESSION_ID.test(sessionId)) return "denied";
    const scope = { hostId: this.hostId, projectId, sessionId };
    const registration = this.lookup(scope);
    if (registration) {
      const state = this.current(registration, [root.rootId]);
      return state &&
        !this.archives.blocked(sessionId) &&
        !state.outputRecoveryIncomplete &&
        sameDirectory(state.cwd, root.cwd)
        ? "registered"
        : "denied";
    }
    if (this.registeredProject(sessionId)) return "denied";
    const draft = this.draft(sessionId);
    if (!draft) return "unclaimed";
    if (
      draft.projectId !== projectId ||
      draft.rootId !== root.rootId ||
      draft.identity !== root.identity ||
      !draft.principal.startsWith("hub:") ||
      (principal !== undefined && draft.principal !== principal)
    )
      return "denied";
    const rows = this.db.all<SessionInputReservation & { operationId: string }>(
      "SELECT operationId, inputId, principal, token FROM session_inputs " +
        "WHERE sessionId = ? AND incarnation = ? AND rejection IS NULL LIMIT 2",
      [sessionId, draft.incarnation],
    );
    if (!rows.length) return "unclaimed";
    const [row] = rows;
    if (rows.length !== 1 || row.principal !== draft.principal) return "denied";
    const key = { ...scope, operationId: row.operationId, inputId: row.inputId };
    return this.confirmInputFromTranscript(key, row.token, root.cwd) ? "registered" : "pending";
  }

  private transcriptSize(sessionId: string): number | undefined {
    try {
      return statSessionFileSync(this.root, sessionId, "transcript.jsonl").size;
    } catch (error) {
      // A Session without a record yet starts at zero; anything else keeps the
      // older whole-record proof.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : undefined;
    }
  }

  /** Every line that can contain the reservation's row: the whole suffix after
   * its recorded offset (at most the window), or the whole record (bounded)
   * for older reservations. Uniqueness is only decided over a complete read.
   * A suffix longer than the window yields null: the receipt stays unknown
   * (never rejected or resent) instead of trusting a matching prefix. */
  private transcriptAfterReservation(sessionId: string, token: string): string | null {
    const offset = this.db.get<{ transcriptOffset: number }>(
      "SELECT transcriptOffset FROM session_input_offsets WHERE token = ?",
      [token],
    )?.transcriptOffset;
    if (offset !== undefined && Number.isSafeInteger(offset) && offset >= 0) {
      try {
        const range = readSessionFileRangeSync(
          this.root,
          sessionId,
          "transcript.jsonl",
          offset,
          INPUT_CONFIRM_WINDOW_BYTES,
          true,
        );
        // A line cut short by a crash has no newline; the next append adds it first.
        if (range.lineStart || range.text.startsWith("\n"))
          return range.complete ? range.text : null;
      } catch {
        // A shrunk or replaced record cannot use its offset.
      }
    }
    try {
      return readSessionFileSync(
        this.root,
        sessionId,
        "transcript.jsonl",
        LEGACY_CONFIRM_BYTES,
        true,
      );
    } catch {
      return null;
    }
  }

  /** Consult only the reserved intent's durable user row, after the record
   * offset captured with the reservation. Incomplete history leaves the
   * original reservation unresolved. */
  confirmInputFromTranscript(key: SessionInputKey, token: string, cwd: string): string | null {
    const draft = this.draft(key.sessionId);
    const registered = this.lookup(key);
    const readProof = () => {
      const current = this.readSession(key.sessionId);
      if (
        !current ||
        (this.registeredProject(key.sessionId)
          ? this.archives.blocked(key.sessionId)
          : current.state.archivedAt !== undefined) ||
        current.state.outputRecoveryIncomplete ||
        this.project(current.state) !== key.projectId ||
        !sameDirectory(current.state.cwd, cwd)
      )
        return;
      if (draft) {
        if (
          draft.projectId === key.projectId &&
          this.rootId(current.state) === draft.rootId &&
          current.state.sessionV2CreatedAt === current.state.startedAt
        )
          return current;
      } else if (registered?.incarnation === current.incarnation) return current;
    };
    const current = readProof();
    if (!current) return null;
    try {
      const transcript = this.transcriptAfterReservation(key.sessionId, token);
      if (transcript === null) return null;
      let turnId: string | undefined;
      let pending = false;
      for (const line of transcript.slice(0, transcript.lastIndexOf("\n") + 1).split("\n")) {
        if (!line) continue;
        let record: any;
        try {
          record = JSON.parse(line);
        } catch {
          continue; // Core replays without damaged lines too; they prove nothing.
        }
        const data = record?.data;
        if (pending && record?.type === "run_input_admitted" && data?.inputEventId === turnId)
          pending = false;
        if (
          record?.type !== "message" ||
          data?.role !== "user" ||
          data.clientMessageId !== key.inputId ||
          data.sessionInputToken !== token
        )
          continue;
        if (
          data.injected ||
          ["system", "agent", "policy"].includes(data.authority) ||
          (typeof data.content !== "string" && !Array.isArray(data.content))
        )
          return null;
        if (
          turnId ||
          typeof record.id !== "string" ||
          record.id.length === 0 ||
          record.id.length > 256
        )
          return null;
        turnId = record.id;
        pending = data.pendingRunInput === true;
      }
      if (turnId && !pending)
        return this.saveInputReceipt(key, token, turnId, () => {
          const checked = readProof();
          if (checked?.incarnation === current.incarnation) return checked;
        });
    } catch {
      // An unavailable or changing transcript cannot prove non-delivery.
    }
    return null;
  }

  private publishDraft(
    { sessionId, projectId }: SessionInputKey,
    token: string,
    proof?: NonNullable<ReturnType<SessionV2Directory["readSession"]>>,
  ) {
    const draft = this.draft(sessionId);
    if (!draft) return this.registeredProject(sessionId) === projectId;
    if (draft.projectId !== projectId) return false;
    const current = proof ?? this.readSession(sessionId);
    if (
      !current ||
      this.project(current.state) !== projectId ||
      this.rootId(current.state) !== draft.rootId ||
      current.state.archivedAt !== undefined ||
      current.state.outputRecoveryIncomplete
    )
      return false;
    const { incarnation, state } = current;
    if (draft.principal === "desktop") {
      const staged = this.desktopCreation(draft, state, incarnation);
      if (!staged || staged.token !== token) return false;
      const row = { sessionId, projectId, createdAt: state.startedAt, incarnation };
      this.insert(row, staged.source, staged.settings);
      this.recordCreation(row, staged.proofId, staged.source, state);
      this.promoteDraft(sessionId, draft, incarnation);
      return true;
    }
    const creation = this.db.get<{
      origin: "hub" | "mobile";
      mount: string | null;
      settings: string;
    }>("SELECT origin, mount, settings FROM draft_creations WHERE token=? AND incarnation=?", [
      token,
      draft.incarnation,
    ]);
    if (
      !creation ||
      (creation.origin === "hub" && !proof) ||
      (creation.mount && creationMount(state.cwd) !== creation.mount)
    )
      return false;
    const { provider } = state;
    const runtime =
      creation.origin === "mobile" &&
      (provider === "codex" || provider === "claude-code" || provider === "acp")
        ? provider
        : "native";
    this.insert(
      { sessionId, projectId, createdAt: state.startedAt, incarnation },
      { origin: creation.origin, runtime },
      JSON.parse(creation.settings),
    );
    this.promoteDraft(sessionId, draft, incarnation);
    return true;
  }

  /** Either the private creation callback or durable input evidence can win
   * the race. Both must prove the very same staged worker and mount. */
  private desktopCreation(draft: Draft, state: SessionState, incarnation: string) {
    const proof = state.sessionV2Creation;
    if (
      proof?.origin !== "desktop" ||
      proof.coverage !== incarnation ||
      this.project(state) !== draft.projectId ||
      this.rootId(state) !== draft.rootId ||
      proof.mount !== creationMount(state.cwd) ||
      (proof.runtime === "native" && state.sessionV2CreatedAt !== state.startedAt)
    )
      return;
    const staged = this.db.get<{ token: string; settings: string }>(
      `SELECT token, settings FROM draft_creations
       JOIN desktop_draft_proofs USING (token) JOIN session_inputs USING (token, incarnation)
       WHERE sessionId=? AND incarnation=? AND origin='desktop' AND mount=?
       AND proofId=? AND runtime=? AND rejection IS NULL`,
      [state.sessionId, draft.incarnation, proof.mount, proof.id, proof.runtime],
    );
    if (staged)
      return {
        token: staged.token,
        proofId: proof.id,
        settings: JSON.parse(staged.settings) as SessionSettingChoices,
        source: { origin: "desktop", runtime: proof.runtime } as const,
      };
  }

  private promoteDraft(sessionId: string, draft: Draft, incarnation: string) {
    this.db.run(
      "UPDATE quick_chat_links SET parentIncarnation=? WHERE parentId=? AND parentIncarnation=?",
      [incarnation, sessionId, draft.incarnation],
    );
    this.db.run(
      "DELETE FROM desktop_draft_proofs WHERE token IN (SELECT token FROM draft_creations WHERE incarnation=?)",
      [draft.incarnation],
    );
    this.db.run("DELETE FROM draft_creations WHERE incarnation=?", [draft.incarnation]);
    this.db.run(
      "UPDATE session_inputs SET incarnation = ? WHERE sessionId = ? AND incarnation = ?",
      [incarnation, sessionId, draft.incarnation],
    );
    this.db.run("DELETE FROM mobile_session_drafts WHERE sessionId = ?", [sessionId]);
    this.draftChoices.delete(draft.incarnation);
  }

  rejectInput(key: SessionInputKey, token: string, message: string) {
    this.db.run(
      "UPDATE session_inputs SET rejection = ? WHERE sessionId = ? AND operationId = ? " +
        "AND inputId = ? AND token = ? AND turnId IS NULL AND rejection IS NULL",
      [message.slice(0, 1024), key.sessionId, key.operationId, key.inputId, token],
    );
  }

  canRead(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    cwd: string,
  ): boolean {
    return this.historyIdentity(scope, rootIds, cwd) !== null;
  }

  /** The coverage identity of the registration a history read was admitted
   * under, for the storage worker to compare with the journal it then reads.
   * Null unless the registered row still matches the Session on disk. A read
   * never admits a draft, recovers or registers. Host-internal: not a response field. */
  historyIdentity(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    cwd?: string,
    quickChat?: QuickChatGrant,
  ): string | null {
    if (!Array.isArray(rootIds) || !rootIds.length) return null;
    // Legacy side forks still use the window's claim until their callers migrate.
    if (isQuickChatSessionId(scope.sessionId)) {
      if (
        this.offline ||
        ((quickChat || this.quickChats.managed(scope.sessionId)) &&
          !this.quickChats.permits(scope, quickChat))
      )
        return null;
    } else if (quickChat) return null;
    const row = this.lookup(scope);
    return row && this.current(row, rootIds, cwd) ? row.incarnation : null;
  }

  /**
   * Trusted run lifecycle only, never a read or a client parameter: links a
   * native child Session with its own published journal to one subAgent item
   * of its admitted parent (`session-child-links.ts`). The child stays
   * unregistered, so it is never listed, drafted, written or sent input.
   */
  linkChildSession(
    link: ChildLinkRequest & { hostId: string; projectId: string },
    access: { rootIds: readonly string[]; cwd?: string },
  ): ChildLinkResult {
    return this.db.transaction(() => {
      const row = this.admitted(link.hostId, link.sessionId, access.rootIds, access.cwd);
      const state =
        row?.projectId === link.projectId &&
        !this.archives.pending(link.sessionId) &&
        this.current(row, access.rootIds, access.cwd);
      if (!row || !state) return "refused";
      const parent = { incarnation: row.incarnation, projectId: row.projectId, state };
      return recordChildLink(this.db, this.root, link, parent);
    });
  }

  /**
   * Re-check right before a child is opened from its parent's subAgent item,
   * under the caller's current grant. The child's coverage identity for a
   * read-only history context, or null. Host-internal: not a response field.
   */
  childHistoryIdentity(
    scope: ChildLinkRequest & { hostId: string; projectId: string },
    rootIds: readonly string[],
    cwd?: string,
  ): string | null {
    const row = scope && this.admitted(scope.hostId, scope.sessionId, rootIds, cwd);
    if (!row || row.projectId !== scope.projectId) return null;
    const { turnId, itemId, childSessionId } = scope;
    const link = verifiedChildLink(
      this.db,
      this.root,
      row.sessionId,
      row.incarnation,
      turnId,
      itemId,
    );
    return link?.childSessionId === childSessionId && rootIds.includes(link.rootId)
      ? link.incarnation
      : null;
  }

  private lookup({
    hostId,
    projectId,
    sessionId,
  }: Pick<Registration, "projectId" | "sessionId"> & { hostId: string }) {
    if (hostId !== this.hostId) return undefined;
    return this.db.get<Registration>(
      "SELECT * FROM registered_sessions WHERE projectId = ? AND sessionId = ?",
      [projectId, sessionId],
    );
  }

  private current(
    row: Registration,
    rootIds?: readonly string[],
    cwd?: string,
  ): SessionState | undefined {
    if (!this.offline && this.cleanup.pending(row.sessionId)) return undefined;
    const current = this.readSession(row.sessionId);
    return current?.incarnation === row.incarnation &&
      this.project(current.state) === row.projectId &&
      (!rootIds || rootIds.includes(this.rootId(current.state))) &&
      (cwd === undefined || sameDirectory(current.state.cwd, cwd)) &&
      current.state.startedAt === row.createdAt
      ? current.state
      : undefined;
  }

  private project(state: SessionState) {
    if (state.project?.projectId === unassignedSessionProject) return;
    if (state.project?.projectId) return state.project.projectId;
    if (state.project || !this.unassignedRoot) return;
    try {
      const actual = realpathSync.native(state.cwd);
      if (state.cwd === this.unassignedRoot || actual === realpathSync.native(this.unassignedRoot))
        return unassignedSessionProject;
    } catch {
      return;
    }
  }

  private rootId(state: SessionState) {
    return state.project?.mainRootId ?? unassignedSessionProject;
  }

  private readSession(sessionId: string) {
    if (!SESSION_ID.test(sessionId)) return undefined;
    try {
      const state = JSON.parse(
        readSessionListStateSync(this.root, sessionId, 1024 * 1024),
      ) as SessionState;
      if (
        state?.sessionId !== sessionId ||
        typeof state.cwd !== "string" ||
        state.kind !== "work" ||
        state.parentSessionId !== null ||
        // A Quick Chat is the one ephemeral Session the directory holds.
        (state.ephemeral && !isQuickChatSessionId(sessionId)) ||
        (state.project && typeof state.project.mainRootId !== "string") ||
        !this.project(state) ||
        !Number.isSafeInteger(state.startedAt) ||
        !Number.isSafeInteger(state.stateRevision) ||
        state.stateRevision! < 0
      )
        return undefined;
      return {
        state,
        incarnation: outputCoverageIncarnation(
          this.root,
          sessionId,
          state.startedAt,
          state.outputJournalBinding ?? null,
        ),
      };
    } catch {
      return undefined;
    }
  }
}
