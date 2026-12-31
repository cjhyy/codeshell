import { join } from "node:path";
import { ChatSession } from "./chat-session.js";
import { isQuickChatSessionId, SessionManager } from "../session/session-manager.js";
import { registeredProjectTrust } from "../settings/project-trust.js";
import { codeShellHome } from "../utils/paths.js";
import type { SessionKind } from "../types.js";
import type { SessionProjectBinding, SessionWorkspace } from "../types.js";
import type { Engine } from "../engine/engine.js";
import type { EngineRuntime } from "../engine/runtime.js";
import type { EngineConfig } from "../engine/types.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { clearAgentOutputFiles } from "../tool-system/builtin/agent-output-file.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import { clearCredentialSessionAllow } from "../credentials/use-credential-tool.js";
import { clearInjectCredentialSessionAllow } from "../credentials/inject-credential-tool.js";
import { logger } from "../logging/logger.js";
import { clearSessionPathApprovals, openSessionPathApprovals } from "../tool-system/path-policy.js";
import {
  clearInteractiveApprovalSession,
  openInteractiveApprovalSession,
} from "../tool-system/permission.js";

export type EngineConfigSlice = Pick<
  EngineConfig,
  | "permissionMode"
  | "overrideSessionModel"
  | "preset"
  | "customSystemPrompt"
  | "appendSystemPrompt"
  | "goal"
  | "maxTurns"
  | "maxContextTokens"
  | "cwd"
  | "workspaceContext"
  | "projectTrusted"
  // Identity-scoped session persistence root. Only identity-derived managers
  // (see ChatSessionManager.forIdentity) set it; the default path leaves it
  // undefined, so existing engineFactory implementations are unaffected.
  | "sessionStorageDir"
>;

/** Identity scope every ChatSessionManager belongs to when none is injected. */
export const LOCAL_CHAT_IDENTITY = "local";

/**
 * An identity becomes an on-disk path segment (`<root>/identities/<id>`), so
 * it gets the same conservative validation as session ids: no separators, no
 * parent-dir tokens, short, and a strict character allow-list.
 */
function assertSafeIdentity(identity: string): void {
  if (typeof identity !== "string" || identity.length === 0 || identity.length > 64) {
    throw new Error(`invalid identity: must be a non-empty string of at most 64 chars`);
  }
  if (
    identity.includes("/") ||
    identity.includes("\\") ||
    identity === "." ||
    identity.includes("..") ||
    !/^[A-Za-z0-9_.-]+$/.test(identity)
  ) {
    throw new Error(`invalid identity: unexpected characters: ${identity}`);
  }
}

type SessionMetadata = Pick<SessionManager, "exists" | "readSessionMainRoot"> &
  Partial<
    Pick<SessionManager, "readSessionArchivedAt" | "readSessionState" | "updateSessionState">
  >;

export interface ChatSessionManagerOptions {
  /**
   * Shared runtime, supplied here so callers and engineFactory closures
   * derived from these options can reference one canonical instance. The
   * manager itself does not retain it — engineFactory captures it via closure.
   */
  runtime: EngineRuntime;
  /** Build an Engine. Tests inject a fake; production passes a runtime-backed Engine factory. */
  engineFactory: (slice: EngineConfigSlice) => Engine;
  /** Wait for the contributions new Engines are built with, each time a caller asks for a Session. */
  beforeSession?(): Promise<void> | void;
  /** Host generations change only the engine built for a future turn. */
  isEngineOutdated?(engine: Engine): boolean;
  /** Includes asynchronous teardown, so pinned module hooks can finish on their original process. */
  onResidentEngine?(engine: Engine, attached: boolean): void;
  /** Storage metadata must match the Engine factory, without constructing an Engine to probe. */
  sessionMetadata?: SessionMetadata;
  sessionStorageDir?: string;
  maxSessions?: number; // default 16
  idleTtlMs?: number; // default 30 min
  /** Sessions the idle sweep must not release, e.g. the one a terminal has on screen. */
  keepResident?(sessionId: string): boolean;
  /** Host lifecycle generation attached to Pet projection snapshots/deltas. */
  projectionGeneration?: number;
  /**
   * Identity scope this manager serves. Defaults to "local" — the single
   * OS-user manager every host uses today. A server host that authenticates
   * connections derives one manager per identity via {@link
   * ChatSessionManager.forIdentity}; sessions never cross identities.
   */
  identity?: string;
  /**
   * Base data root used to derive per-identity session persistence
   * (`<dataRoot>/identities/<id>/sessions`). Defaults to `codeShellHome()`
   * (`CODE_SHELL_HOME` env → `~/.code-shell`). Only consulted when a
   * non-default identity manager is derived — the default "local" manager
   * never redirects persistence.
   */
  dataRoot?: string;
}

export interface GetOrCreateSessionOptions {
  /** Only explicit user opens may clear a closed Session's tombstone. */
  allowReopen?: boolean;
  /** Restore disk model authority before publishing a newly created Engine. */
  restorePersistedModel?: boolean;
  /** Cancel lifecycle waits without creating or reopening the Session. */
  signal?: AbortSignal;
}

function waitForSessionTransition(transition: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return transition;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (failed = false, error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (failed) reject(error);
      else resolve();
    };
    const onAbort = () => finish(true, signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    transition.then(
      () => finish(),
      (error) => finish(true, error),
    );
  });
}

export interface LiveChatSessionSnapshot {
  generation: number;
  /** Identity scope of the manager that produced this snapshot. */
  identity: string;
  sessions: Array<{
    sessionId: string;
    busy: boolean;
    queueDepth: number;
    lastActivityAt: number;
    kind: SessionKind;
  }>;
}

export const CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT = 4096;

interface SessionMigrationClaim {
  ownershipToken: string;
  released: Promise<void>;
  release: () => void;
}

interface ResidentMigration {
  released: Promise<void>;
  release: () => void;
}

export interface ResidentSessionMainRootMigration {
  commitTicket?: string;
  project: SessionProjectBinding;
  mainRoot: string;
  workspaceContext: import("../workspace/workspace-context.js").WorkspaceContext;
  projectTrusted: boolean;
}

export type SessionMigrationOwnership =
  | { status: "resident"; session: ChatSession }
  | { status: "not-resident"; ownershipToken: string }
  | { status: "failed"; error: string };

export class ChatSessionManager {
  private readonly sessions = new Map<string, ChatSession>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly closedSessions = new Set<string>();
  // Only evicted owners need a second copy of Stop. Resident owners keep their
  // own flag; at capacity we retain them instead of forgetting an old Stop.
  private readonly evictedStops = new Set<string>();
  private readonly sessionGeneration = new Map<string, number>();
  private readonly sessionSlices = new Map<string, EngineConfigSlice>();
  private readonly migrationClaims = new Map<string, SessionMigrationClaim>();
  private readonly residentMigrations = new Map<string, ResidentMigration>();
  readonly runtime: EngineRuntime;
  /** Identity scope this manager serves ("local" unless injected). */
  readonly identity: string;
  private readonly factory: (slice: EngineConfigSlice) => Engine;
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly projectionGeneration: number;
  /** Construction options retained so forIdentity() can derive siblings. */
  private readonly baseOptions: ChatSessionManagerOptions;
  private sessionMetadata?: SessionMetadata;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;
  private shutdown?: Promise<void>;

  constructor(opts: ChatSessionManagerOptions) {
    this.runtime = opts.runtime;
    this.identity = opts.identity ?? LOCAL_CHAT_IDENTITY;
    if (opts.identity !== undefined) assertSafeIdentity(opts.identity);
    this.factory = opts.engineFactory;
    this.maxSessions = opts.maxSessions ?? 16;
    this.idleTtlMs = opts.idleTtlMs ?? 30 * 60 * 1000;
    this.projectionGeneration = opts.projectionGeneration ?? 1;
    this.baseOptions = opts;
    this.sessionMetadata = opts.sessionMetadata;
  }

  /**
   * Derive a manager scoped to another identity. The derived manager shares
   * this manager's runtime/limits but persists its sessions under
   * `<dataRoot>/identities/<identity>/sessions` by injecting
   * `sessionStorageDir` into every engineFactory slice (Task 1's SessionManager
   * storageDir seam). Asking for this manager's own identity returns `this`
   * unchanged, so the default single-identity ("local") path is byte-for-byte
   * today's behavior. Callers (AgentServer) cache derived managers per
   * identity; each call here builds a fresh instance.
   */
  forIdentity(identity: string): ChatSessionManager {
    assertSafeIdentity(identity);
    if (identity === this.identity) return this;
    const sessionStorageDir = join(
      this.baseOptions.dataRoot ?? codeShellHome(),
      "identities",
      identity,
      "sessions",
    );
    const baseFactory = this.baseOptions.engineFactory;
    return new ChatSessionManager({
      ...this.baseOptions,
      identity,
      sessionMetadata: undefined,
      sessionStorageDir,
      engineFactory: (slice) => baseFactory({ ...slice, sessionStorageDir }),
    });
  }

  async getOrCreate(
    sessionId: string,
    slice: EngineConfigSlice,
    options: GetOrCreateSessionOptions = {},
  ): Promise<ChatSession> {
    const assertAccess = () => {
      if (this.shuttingDown) throw new Error("ChatSessionManager has been closed");
      options.signal?.throwIfAborted();
      if (options.allowReopen === false && this.isUnavailable(sessionId)) {
        throw new Error(`target Session is closing or closed: ${sessionId}`);
      }
    };
    assertAccess();
    const ready = this.baseOptions.beforeSession?.();
    if (ready) await waitForSessionTransition(ready, options.signal);
    // A non-resident migration claim is a short ownership handoff to Main.
    // Wait rather than fail the user's run: once Main atomically commits (or
    // aborts) and releases the token, the Engine is created from current disk.
    for (;;) {
      assertAccess();
      const residentMigration = this.residentMigrations.get(sessionId);
      if (residentMigration) {
        await waitForSessionTransition(residentMigration.released, options.signal);
        continue;
      }
      const claim = this.migrationClaims.get(sessionId);
      if (claim) {
        await waitForSessionTransition(claim.released, options.signal);
        continue;
      }
      const closing = this.closingSessions.get(sessionId);
      if (closing) {
        await waitForSessionTransition(closing, options.signal);
        continue;
      }
      // No await separates the final claim check from getOrCreateNow. On this
      // process's event loop, either this creates the resident owner first or
      // beginSessionMigration installs the fence first; both cannot win.
      assertAccess();
      return this.getOrCreateNow(sessionId, slice, options);
    }
  }

  /**
   * Prove whether this worker currently owns a resident Engine, or fence the
   * Session so Main can perform one durable migration without a re-resume race.
   */
  beginSessionMigration(sessionId: string, ownershipToken: string): SessionMigrationOwnership {
    if (this.shuttingDown) return { status: "failed", error: "ChatSessionManager has been closed" };
    if (this.residentMigrations.has(sessionId)) {
      return { status: "failed", error: `Session ${sessionId} migration is already in progress` };
    }
    const resident = this.sessions.get(sessionId);
    if (resident) return { status: "resident", session: resident };
    if (this.closingSessions.has(sessionId)) {
      return { status: "failed", error: `Session ${sessionId} is closing` };
    }
    if (this.migrationClaims.has(sessionId)) {
      return { status: "failed", error: `Session ${sessionId} migration is already in progress` };
    }

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.migrationClaims.set(sessionId, { ownershipToken, released, release });
    return { status: "not-resident", ownershipToken };
  }

  /** Idle eviction releases asynchronous module resources before Main acquires migration ownership. */
  async beginSessionMigrationAfterClose(
    sessionId: string,
    ownershipToken: string,
  ): Promise<SessionMigrationOwnership> {
    while (this.closingSessions.has(sessionId)) await this.closingSessions.get(sessionId);
    return this.beginSessionMigration(sessionId, ownershipToken);
  }

  /** Release only the exact claim minted for this Session. */
  completeSessionMigration(sessionId: string, ownershipToken: string): boolean {
    const claim = this.migrationClaims.get(sessionId);
    if (!claim || claim.ownershipToken !== ownershipToken) return false;
    this.migrationClaims.delete(sessionId);
    claim.release();
    return true;
  }

  /**
   * Rebuild an idle resident Engine against a new authoritative main root.
   *
   * Transaction order is intentional:
   * 1. construct and restore the candidate while durable state still points at
   *    the old owner (factory/restore failure is therefore a no-op),
   * 2. atomically commit durable state through the old owning Engine,
   * 3. synchronously swap the Engine inside the existing ChatSession,
   * 4. dispose the unreachable old Engine before reporting success.
   *
   * No await occurs between the idle check, durable commit and owner swap.
   */
  async migrateResidentSessionMainRoot(
    sessionId: string,
    target: ResidentSessionMainRootMigration,
  ): Promise<SessionWorkspace> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} is not resident`);
    if (session.isBusy() || session.queueDepth() > 0) {
      throw new Error(`Session ${sessionId} is running or has queued turns`);
    }
    if (this.residentMigrations.has(sessionId) || this.migrationClaims.has(sessionId)) {
      throw new Error(`Session ${sessionId} migration is already in progress`);
    }

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.residentMigrations.set(sessionId, { released, release });

    const previous = session.engine;
    let candidate: Engine | undefined;
    let committed = false;
    try {
      const successor = this.buildSuccessor(session, {
        cwd: target.mainRoot,
        workspaceContext: target.workspaceContext,
        projectTrusted: target.projectTrusted,
      });
      candidate = successor.engine;
      candidate.restoreSessionModel?.(sessionId);

      const workspace = previous.migrateSessionMainRoot(
        sessionId,
        target.project,
        target.mainRoot,
        target.commitTicket,
      );
      this.installSuccessor(session, successor);
      session.projectTrusted = target.projectTrusted;
      committed = true;
      await this.disposeEngine(previous, sessionId);
      return workspace;
    } catch (error) {
      if (!committed && candidate) await this.disposeEngine(candidate, sessionId);
      throw error;
    } finally {
      this.residentMigrations.delete(sessionId);
      release();
    }
  }

  /** Build an Engine to take over a resident Session. Nothing changes hands yet. */
  private buildSuccessor(session: ChatSession, changes: Partial<EngineConfigSlice>) {
    const { id, engine: previous } = session;
    const previousSlice = this.sessionSlices.get(id) ?? ({} as EngineConfigSlice);
    // Carry over only a permission somebody chose, never the Engine's built-in default.
    const permissionMode = previous.getConfig?.().permissionMode ?? previousSlice.permissionMode;
    const slice: EngineConfigSlice = {
      ...previousSlice,
      ...changes,
      ...(permissionMode ? { permissionMode } : {}),
    };
    const engine = this.factory(slice);
    if (engine === previous) {
      throw new Error(`Session ${id} Engine factory reused the resident owner`);
    }
    try {
      if (permissionMode && engine.getPermissionMode?.() !== permissionMode) {
        engine.setPermissionMode?.(permissionMode);
      }
      const generation =
        this.engineSessionManager(engine)?.registerSessionGeneration(id) ??
        this.sessionGeneration.get(id) ??
        1;
      return { previous, engine, slice, generation };
    } catch (error) {
      void this.disposeEngine(engine, id);
      throw error;
    }
  }

  /** Hand the Session over. The caller releases the previous Engine. */
  private installSuccessor(
    session: ChatSession,
    { previous, engine, slice, generation }: ReturnType<ChatSessionManager["buildSuccessor"]>,
  ): void {
    session.replaceEngine(previous, engine);
    this.baseOptions.onResidentEngine?.(engine, true);
    this.sessionGeneration.set(session.id, generation);
    this.sessionSlices.set(session.id, slice);
  }

  /**
   * An Engine keeps the project settings of the trust decision and the plugins
   * it was built with, so a turn only starts on one built for the current ones.
   * Queued turns, open questions and background work stay with the Session.
   * Throws, leaving the Session as it was, when no such Engine can be built.
   */
  private renewEngine(session: ChatSession, stated?: boolean): void {
    const { id } = session;
    const slice = this.sessionSlices.get(id);
    // A queued turn may outlive the decision that accompanied its request.
    const current = slice?.cwd ? registeredProjectTrust(slice.cwd) : undefined;
    session.projectTrusted = current ?? session.projectTrusted;
    // The host can revoke a grant, but a grant cannot relax this turn's explicit refusal.
    const projectTrusted = stated === false ? false : session.projectTrusted;
    const trustChanged = (projectTrusted ?? true) !== (slice?.projectTrusted ?? true);
    // A running sub-agent still calls the plugins its parent's Engine was built with.
    const pluginsChanged =
      this.baseOptions.isEngineOutdated?.(session.engine) === true &&
      !asyncAgentRegistry.hasRunningForSession(id);
    if (!trustChanged && !pluginsChanged) return;
    if (session.isBusy() || this.residentMigrations.has(id)) {
      if (trustChanged) throw new Error("Project trust changed. Retry when the Session is idle.");
      // A plugin refresh arriving during admission takes effect on the next turn.
      return;
    }
    if (this.closingSessions.has(id) || this.sessions.get(id) !== session) {
      throw new Error(`Session ${id} is closing or closed`);
    }
    let successor: ReturnType<ChatSessionManager["buildSuccessor"]>;
    try {
      successor = this.buildSuccessor(session, { projectTrusted });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      const change = trustChanged ? "This project's trust" : "The set of plugins";
      throw new Error(
        `${change} changed, but the Session could not be reopened for it: ${reason}`,
        { cause },
      );
    }
    try {
      successor.engine.restoreSessionModel?.(id);
    } catch (error) {
      // The stored model may be the project's own; a turn that still asks for it is refused.
      logger.warn("chat_session.model_restore_failed", { sessionId: id, error: String(error) });
    }
    this.installSuccessor(session, successor);
    session.wireEngine?.();
    // A memory closure stays with the Engine it was scheduled on; the next turn
    // replaces a waiting one. Under an earlier trust decision none may start any
    // more. Nothing is lost: the next begins at the same point in the conversation.
    const closures = this.runtime?.memoryClosures;
    if (trustChanged) closures?.cancel(id);
    void Promise.resolve(closures?.idle(id))
      .then(() => this.disposeEngine(successor.previous, id))
      .catch((error) => {
        logger.warn("chat_session.engine_dispose_failed", { sessionId: id, error: String(error) });
      });
  }

  /** Compaction and range archival can call the model outside the turn queue. */
  engineForMaintenance(session: ChatSession): Engine {
    this.renewEngine(session);
    return session.engine;
  }

  private metadata(slice: Partial<EngineConfigSlice> = {}) {
    if (slice.sessionStorageDir && slice.sessionStorageDir !== this.baseOptions.sessionStorageDir) {
      return new SessionManager(slice.sessionStorageDir);
    }
    return (this.sessionMetadata ??= new SessionManager(this.baseOptions.sessionStorageDir));
  }

  /** Cold-resume using storage metadata, without activating a detached Engine. */
  async getOrCreatePersisted(
    sessionId: string,
    slice: Partial<EngineConfigSlice> = {},
    restorePersistedModel = true,
    options: GetOrCreateSessionOptions = {},
  ): Promise<ChatSession | null> {
    options.signal?.throwIfAborted();
    if (this.isUnavailable(sessionId))
      throw new Error(`target Session is closing or closed: ${sessionId}`);
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    if (this.shuttingDown) throw new Error("ChatSessionManager has been closed");
    const metadata = this.metadata(slice);
    if (!metadata.exists(sessionId)) return null;
    const cwd = metadata.readSessionMainRoot(sessionId);
    if (!cwd) return null;
    const session = await this.getOrCreate(sessionId, { ...slice, cwd } as EngineConfigSlice, {
      ...options,
      allowReopen: false,
      restorePersistedModel,
    });
    options.signal?.throwIfAborted();
    if (this.isUnavailable(sessionId) || this.sessions.get(sessionId) !== session) {
      throw new Error(`target Session is closing or closed: ${sessionId}`);
    }
    return session;
  }

  private async getOrCreateNow(
    sessionId: string,
    slice: EngineConfigSlice,
    options: GetOrCreateSessionOptions,
  ): Promise<ChatSession> {
    openSessionPathApprovals(sessionId);
    openInteractiveApprovalSession(sessionId);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.lastActivityAt = Date.now();
      if (slice.permissionMode && existing.engine.getPermissionMode?.("next") !== slice.permissionMode) {
        existing.engine.setPermissionMode?.(slice.permissionMode);
      }
      return existing;
    }
    // A background wake may have filled the last slot since the previous selection.
    if (this.baseOptions.keepResident && this.sessions.size >= this.maxSessions) this.sweepIdle(0);
    if (this.sessions.size >= this.maxSessions) {
      const err = new Error(`Overloaded: maxSessions=${this.maxSessions} reached`);
      (err as any).code = -32001;
      throw err;
    }
    const projectTrusted =
      slice.projectTrusted ??
      (slice.cwd ? registeredProjectTrust(slice.cwd) : undefined) ??
      (this.metadata(slice).readSessionState?.(sessionId)?.projectTrusted === false
        ? false
        : undefined);
    const opened = projectTrusted === undefined ? slice : { ...slice, projectTrusted };
    const engine = this.factory(opened);
    try {
      if (options.restorePersistedModel) engine.restoreSessionModel?.(sessionId);
    } catch (error) {
      await this.disposeEngine(engine, sessionId);
      throw error;
    }
    const session = new ChatSession({
      id: sessionId,
      engine,
      cancelledSinceLastTurn: this.evictedStops.has(sessionId),
      stopState: this.metadata(slice),
      renewEngine: (session, stated) => this.renewEngine(session, stated),
    });
    session.projectTrusted = projectTrusted;
    const sessionManager = this.engineSessionManager(engine);
    const generation = sessionManager?.registerSessionGeneration(sessionId) ?? 1;
    this.sessionGeneration.set(sessionId, generation);
    this.sessionSlices.set(sessionId, { ...opened });
    this.sessions.set(sessionId, session);
    this.baseOptions.onResidentEngine?.(engine, true);
    this.evictedStops.delete(sessionId);
    // A direct user run is an explicit resume/open and may clear the tombstone.
    // Background wakeups must check isUnavailable() before reaching this path.
    this.closedSessions.delete(sessionId);
    // What a crashed process left running in this Session now ends with this one.
    backgroundShellManager.reapOrphansFromPidfiles(sessionId);
    return session;
  }

  get(sessionId: string): ChatSession | undefined {
    return this.sessions.get(sessionId);
  }

  isClosing(sessionId: string): boolean {
    return this.closingSessions.has(sessionId);
  }

  isClosed(sessionId: string): boolean {
    return this.closedSessions.has(sessionId);
  }

  /**
   * Closed: only the user reopens it. A Session that is merely leaving memory
   * is available, and opens again once its Engine is released.
   */
  isUnavailable(sessionId: string): boolean {
    return this.isClosed(sessionId);
  }

  readSessionArchivedAt(sessionId: string, slice: EngineConfigSlice): number | undefined {
    const metadata = this.metadata(this.sessionSlices.get(sessionId) ?? slice);
    if (!metadata.readSessionArchivedAt) throw new Error("Session archive metadata is unavailable");
    return metadata.readSessionArchivedAt(sessionId);
  }

  readPermissionProfileState(sessionId: string) {
    const live = this.sessions.get(sessionId);
    if (live) return live.engine.getSessionManager().readSessionState(sessionId);
    return this.metadata(this.sessionSlices.get(sessionId)).readSessionState?.(sessionId);
  }

  sessionExistsOnDisk(sessionId: string, slice: EngineConfigSlice): boolean {
    const existing = this.sessions.get(sessionId);
    if (existing) return true;
    return this.metadata(slice).exists(sessionId);
  }

  /**
   * Iterate every live session once. Public iterator so callers (e.g. the
   * protocol server's config hot-reload / sessions query) don't reach into
   * the private `sessions` map with an `as any` cast. Iterates a snapshot of
   * the values so a callback that closes a session can't perturb the walk.
   */
  forEachSession(fn: (s: ChatSession) => void): void {
    for (const s of [...this.sessions.values()]) fn(s);
  }

  /** First live Engine for legacy fallbacks that genuinely accept any owner. */
  getAnyLiveEngine(): Engine | undefined {
    return this.sessions.values().next().value?.engine;
  }

  /**
   * Build a detached Engine for global model/provider/settings queries. Keeping
   * this seam on the manager avoids protocol code reaching into its private
   * factory and, importantly, avoids borrowing project-local state from an
   * arbitrary live session.
   */
  createDetachedEngine(slice: Partial<EngineConfigSlice> = {}): Engine {
    return this.factory(slice as EngineConfigSlice);
  }

  get hasDynamicComposition(): boolean {
    return this.baseOptions.isEngineOutdated !== undefined;
  }

  private readonly queryReaders = new Map<Engine, number>();

  /** Global capability discovery observes the published generation without rebinding a running Session. */
  async withQueryComposition<T>(
    cached: () => Engine,
    query: (engine: Engine) => Promise<T>,
  ): Promise<T> {
    await this.baseOptions.beforeSession?.();
    const previous = cached();
    const temporary = this.baseOptions.isEngineOutdated?.(previous) === true;
    const engine = temporary ? this.createDetachedEngine() : previous;
    const readers = this.queryReaders.get(engine) ?? 0;
    this.queryReaders.set(engine, readers + 1);
    if (!readers) this.baseOptions.onResidentEngine?.(engine, true);
    try {
      return await query(engine);
    } finally {
      const remaining = this.queryReaders.get(engine)! - 1;
      if (remaining) this.queryReaders.set(engine, remaining);
      else {
        this.queryReaders.delete(engine);
        try {
          if (temporary) await engine.dispose();
        } finally {
          this.baseOptions.onResidentEngine?.(engine, false);
        }
      }
    }
  }

  /** Snapshot-safe, read-only source shared by query("sessions") and Pet projection. */
  getLiveSessionSnapshot(): LiveChatSessionSnapshot {
    const sessions: LiveChatSessionSnapshot["sessions"] = [];
    this.forEachSession((session) => {
      const sessionManager = this.engineSessionManager(session.engine);
      if (sessionManager?.isEphemeralSession?.(session.id)) return;
      sessions.push({
        sessionId: session.id,
        busy: session.isBusy(),
        queueDepth: session.queueDepth(),
        lastActivityAt: session.lastActivityAt,
        kind:
          (
            session.engine as Engine & {
              getSessionManager?: () => { readSessionKind?: (sessionId: string) => SessionKind };
            }
          )
            .getSessionManager?.()
            .readSessionKind?.(session.id) ?? "work",
      });
    });
    sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    return { generation: this.projectionGeneration, identity: this.identity, sessions };
  }

  /** End the Session: its turns, its goal and what it waits for. Only the user reopens it. */
  close(sessionId: string): Promise<void> {
    this.evictedStops.delete(sessionId);
    this.rememberClosedSession(sessionId);
    const alreadyClosing = this.closingSessions.get(sessionId);
    if (alreadyClosing) return alreadyClosing;
    const migration = this.residentMigrations.get(sessionId);
    if (migration) {
      // Publish closing intent before waiting so internal senders cannot
      // acquire the migrated owner ahead of this deferred close operation.
      const closing = migration.released.then(() => {
        this.closingSessions.delete(sessionId);
        return this.close(sessionId);
      });
      this.closingSessions.set(sessionId, closing);
      return closing;
    }
    const s = this.sessions.get(sessionId);
    if (!s) return Promise.resolve();

    // Closing a running session stops its goal; only the process exiting cuts it off.
    if (!this.shuttingDown && s.isBusy()) s.engine.releaseGoalDriver?.(sessionId);
    else if (this.shuttingDown && !s.wasCancelledSinceLastTurn())
      s.engine.prepareGoalForExit?.(sessionId);
    const generation = this.invalidate(s);
    const finalizeClosedRun = s.engine.prepareSessionCloseFinalization?.(sessionId, generation);
    s.cancel(this.shuttingDown ? "shutdown" : "stop");
    return this.release(s, () => {
      finalizeClosedRun?.();
      this.rememberClosedSession(sessionId);
    });
  }

  /** Retire an idle Engine for a Host checkpoint without tombstoning the Session ID. */
  unloadIdleSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (
      this.closingSessions.has(sessionId) ||
      this.residentMigrations.has(sessionId) ||
      this.migrationClaims.has(sessionId) ||
      session?.isBusy() ||
      session?.queueDepth() ||
      session?.pendingApprovals.size ||
      asyncAgentRegistry.hasRunningForSession(sessionId) ||
      backgroundJobRegistry.hasRunningForSession(sessionId) ||
      session?.engineInUse?.()
    )
      return Promise.reject(new Error("Session is not idle"));
    return session ? this.evict(session) : Promise.resolve();
  }

  /**
   * Take an idle Session out of memory. Nobody stopped it: what it waits for
   * stays armed and reopens it, and its goal and background work go on.
   */
  private evict(session: ChatSession): Promise<void> {
    if (session.wasCancelledSinceLastTurn()) {
      if (this.evictedStops.size >= CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT)
        return Promise.reject(
          new Error("Stopped Session retention is full; Session remains resident"),
        );
      this.evictedStops.add(session.id);
    }
    this.invalidate(session);
    return this.release(session);
  }

  /** Fence off writes from the Engine that is about to be released. */
  private invalidate({ id, engine }: ChatSession): number {
    const generation =
      this.engineSessionManager(engine)?.incrementSessionGeneration(id) ??
      (this.sessionGeneration.get(id) ?? 0) + 1;
    this.sessionGeneration.set(id, generation);
    return generation;
  }

  /** Forget the Session and release its Engine once its last turn has settled. */
  private release(session: ChatSession, onSettled?: () => void): Promise<void> {
    const { id, engine } = session;
    // The Engine is going away; the unread stretch is closed when the session next runs.
    this.runtime?.memoryClosures?.cancel(id);
    clearSessionPathApprovals(id);
    clearInteractiveApprovalSession(id);
    clearCredentialSessionAllow(id);
    clearInjectCredentialSessionAllow(id);
    const finish = () => {
      onSettled?.();
      // Drops a process-local run. A Quick Chat is persisted, so an idle unload keeps
      // its history; its owner deletes it when the chat is explicitly closed.
      this.engineSessionManager(engine)?.forgetEphemeralSession?.(id);
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      this.sessionGeneration.delete(id);
      this.sessionSlices.delete(id);
      return this.disposeEngine(engine, id);
    };
    const released = (session.isBusy() ? session.settled.then(finish) : finish()).finally(() =>
      this.closingSessions.delete(id),
    );
    this.closingSessions.set(id, released);
    return released;
  }

  private rememberClosedSession(sessionId: string): void {
    this.closedSessions.delete(sessionId);
    this.closedSessions.add(sessionId);
    while (this.closedSessions.size > CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT) {
      const oldest = this.closedSessions.values().next().value;
      if (oldest === undefined) break;
      this.closedSessions.delete(oldest);
    }
  }

  closeAll(): void {
    // Fire-and-forget variant for callers that can't await (e.g. AgentServer
    // teardown inside a sync stop path). The TUI exit path uses closeAllAsync()
    // below so the SIGTERM→SIGKILL grace actually completes before the process
    // exits — otherwise startInkRepl's process.exit(0) races the kill and the
    // detached shells leak as orphans.
    void this.closeAllAsync();
  }

  /**
   * Await-able shutdown. Cancels every session and reaps every background
   * shell, *waiting* for the kill grace so a caller that exits the process
   * immediately afterward (the TUI REPL) doesn't orphan detached dev servers.
   */
  closeAllAsync(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.shuttingDown = true;
    this.evictedStops.clear();
    this.stopIdleSweeper();
    this.shutdown = this.finishShutdown();
    return this.shutdown;
  }

  private async finishShutdown(): Promise<void> {
    for (const [sessionId, claim] of [...this.migrationClaims]) {
      this.completeSessionMigration(sessionId, claim.ownershipToken);
    }
    const currentClosures = [...this.sessions.keys()].map((id) => this.close(id));
    const results = await Promise.allSettled(
      new Set([...currentClosures, ...this.closingSessions.values()]),
    );
    // App/worker shutdown — reap every background shell so a detached
    // `npm run dev` doesn't outlive the process as an orphan holding a port
    // (design §6 / §难点1). NOTE: deliberately NOT in close()/sweepIdle() —
    // an idle chat tab must keep its dev server alive (§6 "切走再回来 server 还在").
    results.push(...(await Promise.allSettled([backgroundShellManager.killAll()])));
    // Background-agent output files are a debugging convenience, not durable
    // state — wipe this process's own on shutdown so they don't grow unbounded
    // across runs. (notificationQueue, the real result path, is in-memory and
    // already gone.)
    results.push(...(await Promise.allSettled([clearAgentOutputFiles()])));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, "ChatSessionManager shutdown failed");
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  /** Whether the Session can leave memory without ending anything it still has going. */
  private canEvict(session: ChatSession): boolean {
    const id = session.id;
    return (
      !isQuickChatSessionId(id) &&
      !this.residentMigrations.has(id) &&
      !this.closingSessions.has(id) &&
      !session.isBusy() &&
      session.queueDepth() === 0 &&
      session.pendingApprovals.size === 0 &&
      !backgroundJobRegistry.hasRunningForSession(id) &&
      // A sub-agent asks for approvals and answers through its parent.
      !asyncAgentRegistry.hasRunningForSession(id) &&
      !this.runtime?.memoryClosures?.hasPending(id) &&
      (!session.wasCancelledSinceLastTurn() ||
        this.evictedStops.size < CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT) &&
      !session.engineInUse?.()
    );
  }

  /** Release Sessions idle for `idleMs`; 0 makes all the room there is. */
  sweepIdle(idleMs = this.idleTtlMs): void {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of [...this.sessions]) {
      if (s.lastActivityAt > cutoff && !this.baseOptions.isEngineOutdated?.(s.engine)) continue;
      if (this.baseOptions.keepResident?.(id) || !this.canEvict(s)) continue;
      void this.evict(s).catch((error) => {
        logger.warn("chat_session.idle_eviction_failed", { sessionId: id, error: String(error) });
      });
    }
  }

  startIdleSweeper(intervalMs = 60_000): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweepIdle(), intervalMs);
    // Allow the process to exit even if sweeper is pending.
    (this.sweeper as any)?.unref?.();
  }

  stopIdleSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  private async disposeEngine(engine: Engine, sessionId: string): Promise<void> {
    try {
      await this.releaseEngineResources(engine, sessionId);
    } finally {
      this.baseOptions.onResidentEngine?.(engine, false);
    }
  }

  private async releaseEngineResources(engine: Engine, sessionId: string): Promise<void> {
    const dispose = (engine as Engine & { dispose?: () => void | Promise<void> }).dispose;
    if (typeof dispose === "function") {
      try {
        await dispose.call(engine);
      } catch (error) {
        logger.warn("chat_session.engine_dispose_failed", {
          sessionId,
          identity: this.identity,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    const mcpPool = (
      this.runtime as {
        mcpPool?: { unregisterOwner?: (owner: unknown) => Promise<void> };
      }
    ).mcpPool;
    if (typeof mcpPool?.unregisterOwner !== "function") return;
    try {
      await mcpPool.unregisterOwner(engine);
    } catch (error) {
      logger.warn("chat_session.mcp_owner_unregister_failed", {
        sessionId,
        identity: this.identity,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private engineSessionManager(engine: Engine):
    | {
        registerSessionGeneration: (sessionId: string) => number;
        incrementSessionGeneration: (sessionId: string) => number;
        forgetEphemeralSession?: (sessionId: string) => boolean;
        isEphemeralSession?: (sessionId: string) => boolean;
      }
    | undefined {
    const candidate = engine as Engine & {
      getSessionManager?: () => {
        registerSessionGeneration?: (sessionId: string) => number;
        incrementSessionGeneration?: (sessionId: string) => number;
        forgetEphemeralSession?: (sessionId: string) => boolean;
        isEphemeralSession?: (sessionId: string) => boolean;
      };
    };
    const manager = candidate.getSessionManager?.();
    if (
      typeof manager?.registerSessionGeneration !== "function" ||
      typeof manager.incrementSessionGeneration !== "function"
    ) {
      return undefined;
    }
    return manager as {
      registerSessionGeneration: (sessionId: string) => number;
      incrementSessionGeneration: (sessionId: string) => number;
      forgetEphemeralSession?: (sessionId: string) => boolean;
      isEphemeralSession?: (sessionId: string) => boolean;
    };
  }
}

/**
 * Factory counterpart of `new ChatSessionManager(opts)` for identity/dataRoot
 * aware hosts (identity dimension foundations, Task 2). Identity defaults to
 * "local" and dataRoot to `codeShellHome()`, so omitting both is exactly the
 * constructor every existing host already calls.
 */
export function createChatSessionManager(opts: ChatSessionManagerOptions): ChatSessionManager {
  return new ChatSessionManager(opts);
}
