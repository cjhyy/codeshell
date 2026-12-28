import {
  publishContextFork,
  verifySummarySource,
  resolveTurnSelection,
  type SelectionForkOptions,
  type SummaryForkOptions,
} from "./context-fork.js";
import {
  armedGoalLifecycle,
  captureGoalWrite,
  matchesGoalWrite,
  type GoalWriteCondition,
} from "./goal-write.js";
import { TranscriptRunCache } from "./transcript-run-cache.js";
import { setTimeout as waitForRunStateLock } from "node:timers/promises";
import { claimRootMigration } from "../storage/root-migration-permit.js";
import type { Dirent } from "node:fs";
/**
 * Session lifecycle manager.
 *
 * Owns Session creation/resume, the process-local (ephemeral) bundle registry,
 * close epochs and closing-run finalizers, the state.json CAS writer and its
 * domain updates (run, usage, workspace, Goal), and fork publication. Storage
 * roots/id validation, state-field interpretation, Goal alias migration,
 * state-file locking, fork snapshot rules and listing live in sibling
 * session-*.ts modules and are re-exported here for existing callers.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  lstatSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nanoid } from "nanoid";
import type {
  SessionForkLineage,
  SessionState,
  SubAgentContinuation,
  SubAgentDelivery,
  SessionKind,
  SessionWorkspace,
  TokenUsage,
  TranscriptEvent,
} from "../types.js";
import { Transcript } from "./transcript.js";
import {
  recoverRunInput,
  RunInputAlreadyAccepted,
  runInputStagingPath,
  stageRunInput,
  type RunInputCommit,
} from "./run-input-commit.js";
import {
  admissionReplayStamp,
  needsCommittedReplay,
  reloadAdmissionReplay,
  replayUnavailable,
  verifyArchiveInput,
  type ReplayPredecessor,
} from "./committed-replay.js";
import { bindSessionCreation, initialSessionState, type SessionCreation } from "./creation.js";
import { parseSubAgentContinuation } from "./subagent-continuation.js";
import { SessionError } from "../exceptions.js";
import { addCumulativeUsage, addTokenUsage, normalizeCumulativeUsageCounters } from "./usage.js";
import {
  addGoalProgress,
  armGoalLifecycle,
  carryGoalProgress,
  goalQuestionWasClosed,
  rememberClosedGoalQuestion,
  createGoalLifecycle,
  deriveLegacyGoalId,
  goalConfigFromLifecycle,
  isGoalLifecycleCurrent,
  isGoalPauseReason,
  terminateGoalLifecycle,
  goalProgressSnapshot,
  waitGoalLifecycle,
  withGoalPauseRun,
  withGoalWaitDetail,
  type GoalConfig,
  type GoalLifecycleV1,
  type GoalPauseReason,
  type GoalProgressSnapshot,
  type GoalWaitDetail,
  type GoalWaitKind,
  type PersistedGoalTerminationReason,
} from "../goal/lifecycle.js";
import { iterateProfileReferences } from "./profile-references.js";
import {
  assertSessionProfileCurrent,
  normalizeSessionProfilePatch,
  readSessionProfileChoice,
  sessionProfileChoiceFields,
  sessionProfileName,
  type ProfileChoice,
  type SessionRunProfileBinding,
} from "./profile-choice.js";
import type { SessionWorkspaceCapability } from "../capabilities/index.js";
import { shellHistory, shellSummary } from "./shell-deliveries.js";
import type { ShellDeliveryRef } from "../runtime/background-shell-delivery.js";
import { assertSafeSessionId, sessionsRoot } from "./session-paths.js";
import {
  isProcessLocalSessionState,
  isQuickChatSessionId,
  isSessionWorkspace,
  normalizedSessionKind,
  sessionMainRoot,
  validateResumeWorktreeRoot,
} from "./session-state-shape.js";
import {
  adoptCompatibilityGoalMutation,
  hydrateGoalLifecycle,
  lifecycleTerminalReason,
  stateForPersistence,
} from "./session-goal-state.js";
import {
  SESSION_STATE_LOCK_RETRY_DELAYS_MS,
  acquireStateLock,
  preservePersistedRecoveryFields,
  rebaseLiveState,
  writeStateAtomically as writeStateFileAtomically,
  type StateSaveAttempt,
} from "./session-state-file.js";
import {
  buildForkState,
  buildForkTranscript,
  buildSummaryTransferEvent,
  cleanupStaleForkStaging,
  freezeForkSnapshot,
  type FrozenForkSnapshot,
} from "./session-fork.js";
import { listSessionEntries, type SessionListEntry } from "./session-list.js";

export { assertSafeSessionId, codeShellHome, sessionsRoot } from "./session-paths.js";
export {
  isEphemeralSessionState,
  isQuickChatSessionId,
  sessionMainRoot,
} from "./session-state-shape.js";
export { buildForkState, buildForkTranscript } from "./session-fork.js";
export { listSessionEntries, type SessionListEntry } from "./session-list.js";

// Shared close epochs for SessionManager instances in this process. Concurrent
// Engines bind the same epoch; only close advances it. This intentionally does
// not claim cross-process/Worker protection.
const currentSessionCloseEpochs = new Map<string, number>();
const issuedClosingRunFinalizers = new Map<string, number>();

/** Non-Goal fields accepted by the generic latest-state merge path. */
export type SessionStateFieldPatch = Readonly<
  Partial<
    Omit<
      SessionState,
      "sessionId" | "goalLifecycle" | "activeGoal" | "goalTerminal" | "goalTerminals"
    >
  >
>;

const RUN_FINAL_STATE_FIELDS = [
  "status",
  "lastCompletionKind",
  "lastModelStop",
  "turnCount",
  "turnSeq",
  "tokenUsage",
  "toolSelection",
  "cacheUsageVersion",
  "cumulativePromptTokens",
  "cumulativeCacheReadTokens",
  "cumulativeCacheCreationTokens",
  "contextUsageAnchor",
  "costState",
  "completedSnapshotVersion",
  "completedThroughEventId",
] as const satisfies readonly (keyof SessionState)[];

/** Closing owners can publish final run fields, never detached domain metadata. */
export type SessionRunFinalStatePatch = Readonly<
  Pick<SessionState, (typeof RUN_FINAL_STATE_FIELDS)[number]>
>;

export interface SessionClosingRunFinalizer {
  readonly runId: string;
  commit: (
    readFinal: () => {
      fields: SessionRunFinalStatePatch;
      usageDelta: TokenUsage;
      cacheUsageDelta?: TokenUsage;
      previousContextUsageAnchor: SessionState["contextUsageAnchor"];
    },
  ) => boolean;
}

export type GoalTerminalSaveOutcome = "persisted" | "obsolete" | "failed";

export interface SessionBundle {
  state: SessionState;
  transcript: Transcript;
}

// Process-local ephemeral runs (Panel agent tasks, isolated validation,
// optimization runs) never touch disk. Quick Chats are persisted like ordinary
// Sessions and are not kept here. SessionManager instances are created per
// Engine, so this registry lives at module scope to let a fork created by one
// Engine be resumed by another. The storage root remains part of the key to
// preserve identity/data-root isolation.
const processLocalSessionBundles = new Map<string, SessionBundle>();

export interface ForkSessionOptions {
  targetSessionId?: string;
  /** Inclusive source event cursor; omitted means the frozen transcript tail. */
  throughEventId?: string;
  /** `completed` is the interrupted snapshot used by ephemeral side chats. */
  snapshotMode?: "tail" | "completed";
  /** Mark the fork ephemeral. Only a non-Quick Chat target stays in process memory. */
  ephemeral?: boolean;
  /** Creation proof id for a Quick Chat target; the Host commits it hidden. */
  creationProofId?: string;
  /** Private Host registration for a full branch of an external work Session. */
  externalForkProof?: {
    id: string;
    runtime: Exclude<NonNullable<SessionState["sessionV2Creation"]>["runtime"], "native">;
    title?: string;
  };
}

export interface ForkSessionResult {
  bundle: SessionBundle;
  lineage: SessionForkLineage;
  copiedEventCount: number;
}

export type { SelectionForkOptions, SummaryForkOptions } from "./context-fork.js";

export type SessionWorkspaceResumeResolution =
  | {
      ok: true;
      cwd: string;
      workspace: SessionWorkspace;
      message?: string;
      reason?: "main" | "worktree" | "legacy" | "worktree_missing_branch_gone";
    }
  | {
      ok: false;
      cwd: string;
      workspace: SessionWorkspace;
      message: string;
      reason:
        | "worktree_missing_branch_exists"
        | "workspace_capability_unavailable"
        | "subagent_worktree_unavailable";
    };

class SessionRunStateBusy extends SessionError {}

export class SessionManager {
  private readonly sessionsDir: string;
  private readonly runTranscriptCache = new TranscriptRunCache();
  private readonly admissionReplayProofs = new WeakMap<
    Transcript,
    { boundary: string; stamp: string }
  >();
  private readonly registeredCloseEpochs = new Map<string, number>();

  private readonly workspaceCapability?: SessionWorkspaceCapability;

  constructor(storageDir?: string, workspaceCapability?: SessionWorkspaceCapability) {
    this.sessionsDir = storageDir ?? sessionsRoot();
    // No process-global fallback: the workspace capability comes from the
    // owner's compiled composition (Engine passes it explicitly).
    this.workspaceCapability = workspaceCapability;
    mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(this.sessionsDir, 0o700);
    cleanupStaleForkStaging(this.sessionsDir);
  }

  private processLocalKey(sessionId: string): string {
    return `${this.sessionsDir}\0${sessionId}`;
  }

  private processLocalBundle(sessionId: string): SessionBundle | undefined {
    return processLocalSessionBundles.get(this.processLocalKey(sessionId));
  }

  /**
   * Tolerant state read for the cheap single-field probes below: the
   * process-local state when loaded, otherwise state.json. Undefined for an
   * unsafe id or a missing or unparseable file. The process-local object is
   * returned by reference, so callers must copy nested values they hand out.
   */
  private peekSessionState(sessionId: string): SessionState | undefined {
    try {
      assertSafeSessionId(sessionId);
    } catch {
      return undefined;
    }
    const processLocal = this.processLocalBundle(sessionId);
    if (processLocal) return processLocal.state;
    try {
      const state: unknown = JSON.parse(
        readFileSync(join(this.sessionsDir, sessionId, "state.json"), "utf-8"),
      );
      return state && typeof state === "object" ? (state as SessionState) : undefined;
    } catch {
      return undefined;
    }
  }

  private storeProcessLocalBundle(bundle: SessionBundle): void {
    processLocalSessionBundles.set(this.processLocalKey(bundle.state.sessionId), {
      state: structuredClone(bundle.state),
      transcript: bundle.transcript,
    });
  }

  /**
   * Forget a process-local ephemeral bundle immediately; nothing remains on
   * disk. A Quick Chat is persisted: its owner deletes its directory and Host
   * rows when the chat is explicitly closed, so this is a no-op for it.
   */
  forgetEphemeralSession(sessionId: string): boolean {
    assertSafeSessionId(sessionId);
    const bundle = this.processLocalBundle(sessionId);
    if (!bundle || !isProcessLocalSessionState(bundle.state)) return false;
    return processLocalSessionBundles.delete(this.processLocalKey(sessionId));
  }

  /** Bind one Engine/session pair to the current close epoch without advancing it. */
  registerSessionGeneration(sessionId: string): number {
    assertSafeSessionId(sessionId);
    const key = this.generationKey(sessionId);
    const generation = currentSessionCloseEpochs.get(key) ?? 0;
    this.registeredCloseEpochs.set(sessionId, generation);
    return generation;
  }

  /** A registered writer must stop ordinary writes after its Session closes. */
  isSessionGenerationCurrent(sessionId: string): boolean {
    assertSafeSessionId(sessionId);
    const generation = this.registeredCloseEpochs.get(sessionId);
    return (
      generation !== undefined &&
      generation === (currentSessionCloseEpochs.get(this.generationKey(sessionId)) ?? 0)
    );
  }

  /** Advance the close epoch once before close waits for the old run to settle. */
  incrementSessionGeneration(sessionId: string): number {
    assertSafeSessionId(sessionId);
    const key = this.generationKey(sessionId);
    const next = (currentSessionCloseEpochs.get(key) ?? 0) + 1;
    currentSessionCloseEpochs.set(key, next);
    issuedClosingRunFinalizers.delete(key);
    return next;
  }

  /**
   * Give the closing owner one final merge after the revoked run has settled.
   * This does not rebind this manager: all its ordinary writers remain fenced.
   * The lease expires on another close or a durable run-identity replacement.
   */
  createClosingRunFinalizer(
    sessionId: string,
    closingEpoch: number,
    expectedRunId: string,
  ): SessionClosingRunFinalizer | undefined {
    assertSafeSessionId(sessionId);
    const key = this.generationKey(sessionId);
    if (
      this.registeredCloseEpochs.get(sessionId) !== closingEpoch - 1 ||
      currentSessionCloseEpochs.get(key) !== closingEpoch
    ) {
      return undefined;
    }
    const initial = this.readSessionState(sessionId);
    if (!expectedRunId || initial?.runId !== expectedRunId) return undefined;
    if (issuedClosingRunFinalizers.get(key) === closingEpoch) return undefined;
    issuedClosingRunFinalizers.set(key, closingEpoch);
    const runId = expectedRunId;
    let consumed = false;
    return {
      runId,
      commit: (readFinal) => {
        if (consumed) return false;
        consumed = true;
        try {
          for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
            if (currentSessionCloseEpochs.get(key) !== closingEpoch) return false;
            const latest = this.readPersistedState(sessionId);
            if (latest.runId !== runId) return false;
            // Read after settlement and on every CAS retry, including a fresh
            // ledger serialization. Do not freeze usage/cost before end hooks.
            const {
              fields: partial,
              usageDelta,
              previousContextUsageAnchor,
              cacheUsageDelta = { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            } = readFinal();
            if (typeof partial.status !== "string" || partial.status === "active") return false;
            // Project at runtime too: a cast/JavaScript caller cannot smuggle
            // domain metadata or a new run identity through the narrow lease.
            const fields = Object.fromEntries(
              RUN_FINAL_STATE_FIELDS.map((field) => [field, structuredClone(partial[field])]),
            );
            // Older closing callers have no loading snapshot; retain the latest hints.
            fields.toolSelection ??= latest.toolSelection;
            if (
              [...Object.values(usageDelta), ...Object.values(cacheUsageDelta)].some(
                (n) => !Number.isFinite(n) || n < 0,
              )
            )
              return false;
            // This delta belongs only to the revoked run's uncommitted usage.
            // Other owners' pre/post-close auxiliary usage stays in latest.
            fields.tokenUsage = addTokenUsage(latest.tokenUsage, usageDelta);
            Object.assign(
              fields,
              addCumulativeUsage(
                normalizeCumulativeUsageCounters(latest, latest.tokenUsage),
                cacheUsageDelta,
              ),
            );
            // An independent owner may have advanced context before close too.
            // Only replace the exact anchor our Engine last successfully wrote.
            if (!isDeepStrictEqual(latest.contextUsageAnchor, previousContextUsageAnchor)) {
              delete fields.contextUsageAnchor;
            }
            Object.assign(latest, fields);
            const result = this.saveStateAttempt(latest, closingEpoch);
            if (result.ok) return true;
            if (result.reason !== "revision_conflict") return false;
            // A domain writer won the CAS. Re-read it and recheck run identity;
            // never restore a stale snapshot merely to publish terminal fields.
          }
        } catch {
          return false;
        }
        return false;
      },
    };
  }

  /**
   * Create a session. Process-local ephemeral runs stay in memory; ordinary
   * sessions and Quick Chats materialize state.json + transcript.jsonl before
   * return.
   */
  create(
    cwd: string,
    model: string,
    provider: string,
    explicitSessionId?: string,
    parentSessionId?: string | null,
    origin?: import("../types.js").SessionOrigin,
    kind: SessionKind = "work",
    ephemeral = false,
    subAgentContinuation?: SubAgentContinuation,
    creation?: SessionCreation,
  ): SessionBundle {
    // External callers may pass any string; nanoid output is trusted. Either
    // way the ID gets joined into a filesystem path, so the public entry
    // point validates before that join.
    if (explicitSessionId !== undefined) assertSafeSessionId(explicitSessionId);
    const continuation =
      subAgentContinuation === undefined
        ? undefined
        : parseSubAgentContinuation(subAgentContinuation, parentSessionId);
    if (subAgentContinuation !== undefined && !continuation) {
      throw new SessionError("Invalid sub-agent continuation metadata or parent ownership");
    }
    const worktree = continuation?.worktree;
    if (worktree && cwd !== worktree.root) {
      throw new SessionError("Sub-agent session cwd does not match its worktree");
    }
    const sessionId = explicitSessionId ?? nanoid(16);
    const state = initialSessionState(
      sessionId,
      cwd,
      model,
      provider,
      parentSessionId,
      origin,
      kind,
      ephemeral,
      continuation,
    );

    if (isProcessLocalSessionState(state)) {
      if (this.processLocalBundle(sessionId)) {
        throw new SessionError(`Session already exists: ${sessionId}`);
      }
      const transcript = Transcript.inMemory(sessionId);
      transcript.append("session_meta", {
        sessionId,
        cwd,
        model,
        provider,
        startedAt: state.startedAt,
        kind,
      });
      if (transcript.flushFailed()) {
        throw new SessionError(`Failed to persist initial transcript for ${sessionId}`);
      }
      const bundle = { state, transcript };
      this.storeProcessLocalBundle(bundle);
      return bundle;
    }

    const sessionDir = join(this.sessionsDir, sessionId);
    try {
      mkdirSync(sessionDir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new SessionError(`Session already exists: ${sessionId}`);
      }
      throw err;
    }

    // Atomic write (tmp+rename) like saveState, so a crash during this one-time
    // create can't leave a torn state.json that resume() then fails to parse.
    try {
      const stateTarget = join(sessionDir, "state.json");
      if (creation) bindSessionCreation(this.sessionsDir, state, creation);
      this.writeStateAtomically(stateTarget, state, "create");

      const transcript = new Transcript(join(sessionDir, "transcript.jsonl"));
      transcript.append("session_meta", {
        sessionId,
        cwd,
        model,
        provider,
        startedAt: state.startedAt,
        kind,
      });

      return { state, transcript };
    } catch (error) {
      // A failed first materialization must not reserve the session id forever
      // with an empty/partial directory.
      rmSync(sessionDir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Whether a persisted or process-local session exists. */
  exists(sessionId: string): boolean {
    // exists() is a probe — callers use it to decide between resume and
    // create-with-explicit-sid. Treat an invalid id as "not present"
    // rather than letting the traversal-shaped string reach existsSync.
    try {
      assertSafeSessionId(sessionId);
    } catch {
      return false;
    }
    if (this.processLocalBundle(sessionId)) return true;
    return existsSync(join(this.sessionsDir, sessionId));
  }

  /**
   * Cheap persisted-main-root probe — reads only state.json, NOT the transcript
   * (unlike resume()). This deliberately reads legacy `state.cwd`, not the
   * current `state.workspace.root`; callers use it as the stable main-project
   * fallback when a worktree is unavailable or is being released.
   */
  readSessionMainRoot(sessionId: string): string | undefined {
    const state = this.peekSessionState(sessionId);
    return state ? sessionMainRoot(state) : undefined;
  }

  /** Cheap durable project-binding read; absent for legacy/no-repo Sessions. */
  readSessionProjectBinding(
    sessionId: string,
  ): import("../types.js").SessionProjectBinding | undefined {
    const project = this.peekSessionState(sessionId)?.project;
    return project &&
      typeof project.projectId === "string" &&
      project.projectId.length > 0 &&
      typeof project.mainRootId === "string" &&
      project.mainRootId.length > 0
      ? { projectId: project.projectId, mainRootId: project.mainRootId }
      : undefined;
  }

  /** Cheap durable classification read. Legacy sessions are ordinary work sessions. */
  readSessionKind(sessionId: string): SessionKind | undefined {
    const state = this.peekSessionState(sessionId);
    return state ? normalizedSessionKind(state.kind) : undefined;
  }

  /** Cheap durable digital-human binding read. */
  readSessionWorkspaceProfile(sessionId: string): string | undefined {
    return sessionProfileName(this.peekSessionState(sessionId));
  }

  readSessionProfileChoice(sessionId: string): ProfileChoice | undefined {
    return readSessionProfileChoice(this.peekSessionState(sessionId));
  }

  setSessionProfileChoice(
    sessionId: string,
    choice: ProfileChoice,
    beforeCommit?: () => void,
  ): void {
    const fields = sessionProfileChoiceFields(choice);
    this.mergeSessionState(sessionId, () => fields, undefined, beforeCommit);
  }

  setSessionWorkspaceProfile(
    sessionId: string,
    profile: string | undefined,
    beforeCommit?: () => void,
  ): void {
    if (profile) {
      this.setSessionProfileChoice(sessionId, { kind: "profile", name: profile }, beforeCommit);
    } else {
      this.mergeSessionState(
        sessionId,
        () => ({ workspaceProfile: undefined }),
        undefined,
        beforeCommit,
      );
    }
  }

  /** Clear this binding only while its latest durable value still matches. */
  clearSessionWorkspaceProfile(
    sessionId: string,
    expectedProfile: string,
    beforeCommit?: () => void,
  ): boolean {
    let cleared = false;
    this.mergeSessionState(
      sessionId,
      (current) => {
        cleared = sessionProfileName(current) === expectedProfile;
        return cleared ? { workspaceProfile: undefined } : undefined;
      },
      undefined,
      beforeCommit,
    );
    return cleared;
  }

  /** Visit all durable profile references without blocking on a synchronous full scan. */
  iterateSessionIdsByWorkspaceProfile(
    profileName: string,
    options: { includeArchived?: boolean } = {},
  ): AsyncGenerator<string> {
    return iterateProfileReferences(this.sessionsDir, profileName, options, assertSafeSessionId);
  }

  /**
   * Find durable Sessions currently bound to one digital-human profile without loading
   * transcripts. Used by profile deletion guards so a reusable/historical
   * Session cannot be left permanently unresumable.
   */
  /**
   * Sessions whose state pins this digital human.
   *
   * `includeArchived: false` drops archived Sessions: they are closed history,
   * not a live binding, so they should not block deleting the profile. A
   * dangling name is already handled downstream — resolveActiveWorkspaceProfile
   * logs `profile.active_missing_from_library` and returns undefined.
   */
  findSessionIdsByWorkspaceProfile(
    profileName: string,
    limit = 20,
    options: { includeArchived?: boolean } = {},
  ): string[] {
    const includeArchived = options.includeArchived !== false;
    const target = typeof profileName === "string" ? profileName.trim() : "";
    if (!target || target.length > 64 || limit <= 0) return [];
    const cap = Math.max(1, Math.min(100, Math.floor(limit)));
    let entries: Dirent[];
    try {
      entries = readdirSync(this.sessionsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const matches: string[] = [];
    for (const entry of entries) {
      if (matches.length >= cap) break;
      if (
        !entry.isDirectory() ||
        entry.name.startsWith(".pending-") ||
        entry.name.startsWith("qchat-")
      ) {
        continue;
      }
      try {
        assertSafeSessionId(entry.name);
        const stateFile = join(this.sessionsDir, entry.name, "state.json");
        const info = lstatSync(stateFile);
        if (info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) continue;
        const state = JSON.parse(readFileSync(stateFile, "utf-8")) as {
          workspaceProfile?: unknown;
          profileChoice?: unknown;
          archivedAt?: unknown;
        };
        if (sessionProfileName(state) !== target) continue;
        if (!includeArchived && typeof state.archivedAt === "number") continue;
        matches.push(entry.name);
      } catch {
        // Corrupt or unsafe Sessions are isolated from the deletion decision.
      }
    }
    return matches.sort();
  }

  /** @deprecated Use readSessionMainRoot; retained for public API compatibility. */
  readCwd(sessionId: string): string | undefined {
    return this.readSessionMainRoot(sessionId);
  }

  /** Direct-parent ACL metadata. Undefined means unprovable/corrupt. */
  readParentSessionId(sessionId: string): string | null | undefined {
    const parent = this.peekSessionState(sessionId)?.parentSessionId;
    return parent === null || typeof parent === "string" ? parent : undefined;
  }

  /** Validated frozen child scope. Missing/corrupt snapshots cannot authorize resume. */
  readSubAgentContinuation(sessionId: string): SubAgentContinuation | undefined {
    try {
      const state = this.readSessionState(sessionId);
      return state
        ? parseSubAgentContinuation(state.subAgentContinuation, state.parentSessionId)
        : undefined;
    } catch {
      return undefined;
    }
  }

  listShellDeliveries(sessionId: string) {
    return shellHistory(sessionId, this).map(shellSummary);
  }

  readShellDelivery(sessionId: string, ref: ShellDeliveryRef) {
    return shellHistory(sessionId, this).find(
      (row) => row.workRef === ref.workRef && row.startedAt === ref.startedAt,
    )?.delivery;
  }

  recordSubAgentDelivery(
    sessionId: string,
    parentSessionId: string,
    worktree: NonNullable<SubAgentContinuation["worktree"]>,
    snapshot: SubAgentDelivery,
  ): void {
    this.mergeSessionState(sessionId, (state) => {
      const continuation = parseSubAgentContinuation(state.subAgentContinuation, parentSessionId);
      if (
        state.parentSessionId !== parentSessionId ||
        !isDeepStrictEqual(continuation?.worktree, worktree)
      ) {
        throw new SessionError("Sub-agent delivery lost its worktree binding");
      }
      const previous = Array.isArray(state.subAgentDeliveries) ? state.subAgentDeliveries : [];
      return { subAgentDeliveries: [...previous.slice(-63), snapshot] };
    });
  }

  readSubAgentDelivery(parentSessionId: string, sessionId: string, deliveryId: string) {
    const state = this.peekSessionState(sessionId);
    if (!state || state.parentSessionId !== parentSessionId) return undefined;
    const worktree = parseSubAgentContinuation(
      state.subAgentContinuation,
      parentSessionId,
    )?.worktree;
    const delivery = Array.isArray(state.subAgentDeliveries)
      ? state.subAgentDeliveries.find((entry) => entry?.id === deliveryId)
      : undefined;
    if (
      !worktree ||
      !delivery ||
      typeof delivery.headRef !== "string" ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(delivery.headRef) ||
      typeof delivery.hasUncommittedChanges !== "boolean"
    ) {
      return undefined;
    }
    return { ...worktree, ...delivery };
  }

  /**
   * Workspace pointer reader. Legacy sessions written before
   * `workspace` existed are treated as main-workspace sessions rooted at
   * `state.cwd`; the read is intentionally non-mutating.
   */
  getSessionWorkspace(sessionId: string): SessionWorkspace | undefined {
    const state = this.peekSessionState(sessionId);
    if (!state) return undefined;
    if (isSessionWorkspace(state.workspace)) return structuredClone(state.workspace);
    const mainRoot = sessionMainRoot(state);
    return mainRoot ? { root: mainRoot, kind: "main" } : undefined;
  }

  /**
   * Persist the current session workspace pointer without changing legacy
   * `cwd`. P1 will teach ToolContext to resolve cwd from this field; for P0 it
   * is a safety pointer and resume breadcrumb.
   */
  setSessionWorkspace(sessionId: string, workspace: SessionWorkspace): number {
    assertSafeSessionId(sessionId);
    if (!isSessionWorkspace(workspace)) {
      throw new SessionError(`invalid workspace for session ${sessionId}`);
    }
    if (this.readSubAgentContinuation(sessionId)?.worktree) {
      throw new SessionError(`Sub-agent session ${sessionId} is bound to its own worktree`);
    }
    return this.updateSessionState(sessionId, { workspace });
  }

  /**
   * Commit a Session main-root migration as one state.json replacement.
   *
   * `cwd`, the durable project binding, and the execution workspace are one
   * consistency unit: exposing any subset would let a resumed run combine the
   * old authority with a new path. Derived availability such as dir_missing is
   * deliberately absent from this patch and is recomputed by the host.
   */
  migrateSessionMainRoot(
    sessionId: string,
    project: import("../types.js").SessionProjectBinding,
    mainRoot: string,
    commitTicket?: string,
  ): number {
    if (
      !project ||
      typeof project.projectId !== "string" ||
      project.projectId.length === 0 ||
      typeof project.mainRootId !== "string" ||
      project.mainRootId.length === 0 ||
      typeof mainRoot !== "string" ||
      mainRoot.length === 0
    ) {
      throw new SessionError(`invalid main-root migration for ${sessionId}`);
    }
    return this.mergeSessionState(
      sessionId,
      () => ({
        project: { ...project },
        cwd: mainRoot,
        workspace: { root: mainRoot, kind: "main" },
      }),
      undefined,
      commitTicket === undefined
        ? undefined
        : () =>
            claimRootMigration(this.sessionsDir, sessionId, commitTicket, { ...project, mainRoot }),
    );
  }

  /**
   * Commit a host-owned offline migration only if the durable snapshot Main
   * just revalidated is still current. Unlike the ordinary field-level writer,
   * this must not retry onto a newer revision: a new writer means ownership is
   * no longer provably unchanged, so the migration fails closed.
   */
  migrateSessionMainRootIfRevision(
    sessionId: string,
    project: import("../types.js").SessionProjectBinding,
    mainRoot: string,
    expectedStateRevision: number | undefined,
    beforeCommit?: () => void,
  ): number {
    assertSafeSessionId(sessionId);
    if (
      !project ||
      typeof project.projectId !== "string" ||
      project.projectId.length === 0 ||
      typeof project.mainRootId !== "string" ||
      project.mainRootId.length === 0 ||
      typeof mainRoot !== "string" ||
      mainRoot.length === 0
    ) {
      throw new SessionError(`invalid main-root migration for ${sessionId}`);
    }
    const state = this.readPersistedState(sessionId);
    if (state.stateRevision !== expectedStateRevision) {
      throw new SessionError(`Session state revision conflict for ${sessionId}`);
    }
    Object.assign(state, {
      project: { ...project },
      cwd: mainRoot,
      workspace: { root: mainRoot, kind: "main" } as SessionWorkspace,
    });
    const result = this.saveStateAttempt(state, undefined, beforeCommit);
    if (result.ok) return state.stateRevision!;
    if (result.reason === "generation_conflict") {
      throw new SessionError(`Session generation conflict for ${sessionId}`);
    }
    if (result.reason === "lock_conflict") {
      throw new SessionError(`Session state lock contention for ${sessionId}`);
    }
    if (result.reason === "kind_conflict") {
      throw new SessionError(`Session kind is immutable for ${sessionId}`);
    }
    throw new SessionError(`Session state revision conflict for ${sessionId}`);
  }

  /** Read the durable archival timestamp; undefined = not archived / unprovable. */
  readSessionArchivedAt(sessionId: string): number | undefined {
    const archivedAt = this.peekSessionState(sessionId)?.archivedAt;
    return typeof archivedAt === "number" ? archivedAt : undefined;
  }

  /** Set (number) or clear (undefined) the durable archival marker. */
  setSessionArchived(sessionId: string, archivedAt: number | undefined): number {
    return this.updateSessionState(sessionId, { archivedAt });
  }

  recordWorkspaceHandoff(
    sessionId: string,
    from: SessionWorkspace | undefined,
    to: SessionWorkspace,
  ): void {
    assertSafeSessionId(sessionId);
    const processLocal = this.processLocalBundle(sessionId);
    if (processLocal) {
      processLocal.transcript.append("session_meta", {
        sessionId,
        cwd: to.root,
        workspace: to,
        handoffFrom: from?.root,
        handoffAt: Date.now(),
      });
      return;
    }
    const transcriptFile = join(this.sessionsDir, sessionId, "transcript.jsonl");
    if (!existsSync(transcriptFile)) return;
    try {
      const transcript = new Transcript(transcriptFile);
      transcript.append("session_meta", {
        sessionId,
        cwd: to.root,
        workspace: to,
        handoffFrom: from?.root,
        handoffAt: Date.now(),
      });
    } catch {
      // Transcript handoff metadata is best-effort; state.workspace is the
      // authoritative switch pointer.
    }
  }

  /**
   * Resolve the cwd a resumed session must run in from its persisted workspace
   * pointer. A missing worktree directory is never silently treated as the main
   * repo: if the branch still exists callers get a blocking recreate message;
   * if the branch is gone the workspace pointer is reset to main and a warning
   * message is returned for the host to surface before continuing.
   */
  async resolveSessionWorkspaceForResume(
    sessionId: string,
  ): Promise<SessionWorkspaceResumeResolution> {
    assertSafeSessionId(sessionId);
    let state: SessionState;
    try {
      state = this.readPersistedState(sessionId);
    } catch (err) {
      if (err instanceof SessionError) throw err;
      throw new SessionError(
        `Session state is corrupt for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const mainRoot = sessionMainRoot(state);
    const legacyMain = mainRoot ? ({ root: mainRoot, kind: "main" } as const) : undefined;
    const workspace = isSessionWorkspace(state.workspace) ? state.workspace : legacyMain;
    if (!workspace) {
      throw new SessionError(`Session ${sessionId} has no recoverable cwd`);
    }

    const continuation = parseSubAgentContinuation(
      state.subAgentContinuation,
      state.parentSessionId,
    );
    if (state.subAgentContinuation !== undefined && !continuation) {
      throw new SessionError(`Session ${sessionId} has invalid sub-agent continuation metadata`);
    }
    const childWorktree = continuation?.worktree;
    if (childWorktree) {
      if (
        workspace.kind === "worktree" &&
        workspace.root === childWorktree.root &&
        workspace.worktree?.path === childWorktree.root &&
        workspace.worktree?.branch === childWorktree.branch &&
        mainRoot === childWorktree.repositoryRoot &&
        (await this.workspaceCapability?.subAgentWorktree?.validate(mainRoot, childWorktree))
      ) {
        return { ok: true, cwd: workspace.root, workspace, reason: "worktree" };
      }
      return {
        ok: false,
        cwd: childWorktree.root,
        workspace,
        reason: "subagent_worktree_unavailable",
        message: `Sub-agent worktree ${childWorktree.root} is unavailable. Restore its branch ${childWorktree.branch} at the original path before continuing.`,
      };
    }

    if (workspace.kind === "main") {
      return {
        ok: true,
        cwd: workspace.root,
        workspace,
        reason: isSessionWorkspace(state.workspace) ? "main" : "legacy",
      };
    }

    if (!this.workspaceCapability) {
      return {
        ok: false,
        cwd: mainRoot ?? workspace.root,
        workspace,
        reason: "workspace_capability_unavailable",
        message:
          `Session ${sessionId} uses a product workspace, but this host did not install ` +
          `the matching workspace capability. Install it before resuming this session.`,
      };
    }

    const invalidWorktreeReason = await validateResumeWorktreeRoot(
      workspace.root,
      this.workspaceCapability,
    );
    if (!invalidWorktreeReason) {
      return { ok: true, cwd: workspace.root, workspace, reason: "worktree" };
    }

    const branch = workspace.worktree?.branch;
    const fallbackMainRoot = mainRoot ?? workspace.root;
    if (
      branch &&
      existsSync(fallbackMainRoot) &&
      (await this.workspaceCapability.branchExists(fallbackMainRoot, branch))
    ) {
      return {
        ok: false,
        cwd: fallbackMainRoot,
        workspace,
        reason: "worktree_missing_branch_exists",
        message:
          `Session ${sessionId} is bound to worktree ${workspace.root}, but that directory ` +
          `${invalidWorktreeReason}. Branch ${branch} still exists; recreate the worktree at ` +
          `${workspace.worktree?.path ?? workspace.root} before resuming, or switch this session ` +
          `back to main explicitly.`,
      };
    }

    const fallback: SessionWorkspace = { root: fallbackMainRoot, kind: "main" };
    state.workspace = fallback;
    state.stateRevision = this.updateSessionState(sessionId, { workspace: fallback });
    return {
      ok: true,
      cwd: fallbackMainRoot,
      workspace: fallback,
      reason: "worktree_missing_branch_gone",
      message:
        `Session ${sessionId} was bound to worktree ${workspace.root}, but that directory ` +
        `${invalidWorktreeReason}${branch ? ` and branch ${branch} is gone` : ""}; fell back to main ` +
        `${fallbackMainRoot}. Re-run the request if you want to continue there.`,
    };
  }

  /**
   * Cheap "does this session have a persisted goal?" probe — reads only
   * state.json, NOT the transcript (like readSessionMainRoot). A persistent goal lives in
   * the canonical goalLifecycle union; it is never appended to the transcript as an event, so
   * a session rebuilt from disk (e.g. localStorage wiped) can't recover the
   * goal from its messages. The desktop host calls this on session load to
   * re-surface the active-goal block + its Cancel button, which would otherwise
   * be invisible (and thus uncancellable) after a reload of an aborted goal
   * run. Returns undefined for an unknown / malformed / traversal-shaped id, or
   * a session with no active goal — never throws.
   */
  readActiveGoal(sessionId: string): import("../goal/lifecycle.js").GoalConfig | undefined {
    try {
      assertSafeSessionId(sessionId);
    } catch {
      return undefined;
    }
    const processLocal = this.processLocalBundle(sessionId);
    if (processLocal) {
      try {
        const state = hydrateGoalLifecycle(structuredClone(processLocal.state));
        const lifecycle = state.goalLifecycle;
        if (!lifecycle || lifecycle.phase === "terminal") return undefined;
        const goal = goalConfigFromLifecycle(lifecycle);
        return {
          ...goal,
          goalId: goal.goalId ?? deriveLegacyGoalId(sessionId, goal),
          revision: goal.revision ?? 1,
        };
      } catch {
        return undefined;
      }
    }
    const stateFile = join(this.sessionsDir, sessionId, "state.json");
    if (!existsSync(stateFile)) return undefined;
    try {
      const state = hydrateGoalLifecycle(
        JSON.parse(readFileSync(stateFile, "utf-8")) as SessionState,
      );
      const lifecycle = state.goalLifecycle;
      if (!lifecycle || lifecycle.phase === "terminal") return undefined;
      const goal = goalConfigFromLifecycle(lifecycle);
      // Expose a concrete version even for legacy state.json so UI delete/edit
      // operations can send an expected fence instead of acting unconditionally.
      return {
        ...goal,
        goalId: goal.goalId ?? deriveLegacyGoalId(sessionId, goal),
        revision: goal.revision ?? 1,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Disk-only "wipe this session's persistent goal" — the counterpart to
   * readActiveGoal. Reads state.json, transitions the matching goalLifecycle
   * to terminal(user_cleared), and rewrites it through the field-level CAS.
   * Returns true only if a goal was actually
   * present (idempotent — clearing a session with no goal is a no-op returning
   * false). Never throws on an unknown / malformed / traversal-shaped id
   * (returns false), matching readActiveGoal's tolerance.
   *
   * Why it lives here and not only on Engine: a persistent goal can strand a
   * session whose worker is NOT live (aborted/reloaded) — Engine.clearGoal
   * needs a resumed in-RAM session and a matching in-flight hook, neither of
   * which exists once the worker has exited. Hosts (the desktop bridge) call
   * THIS to clear such a goal off disk without spinning up a full Engine.
   * Engine.clearGoal also delegates its disk write here so the wipe logic lives
   * in exactly one place.
   */
  clearActiveGoal(sessionId: string, expected?: { goalId?: string; revision?: number }): boolean {
    try {
      assertSafeSessionId(sessionId);
    } catch {
      return false;
    }
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      let state: SessionState;
      try {
        state = this.readPersistedState(sessionId);
      } catch {
        return false;
      }
      const lifecycle = state.goalLifecycle;
      if (!lifecycle || !isGoalLifecycleCurrent(lifecycle)) return false;
      const clearedGoal = goalConfigFromLifecycle(lifecycle);
      const revision = lifecycle.revision;
      if (expected?.goalId !== undefined && clearedGoal.goalId !== expected.goalId) return false;
      if (expected?.revision !== undefined && revision !== expected.revision) return false;

      const terminal = terminateGoalLifecycle(lifecycle, "user_cleared");
      if (!terminal) return false;
      state.goalLifecycle = terminal;
      hydrateGoalLifecycle(state);
      const result = this.saveStateAttempt(state);
      if (result.ok) return true;
      if (result.reason !== "revision_conflict") return false;
    }
    return false;
  }

  /**
   * Edit or pause/resume the currently active goal with an identity-checked,
   * field-level CAS. The goalId is preserved: editing the objective changes
   * the same user-owned goal rather than terminally cancelling it and arming a
   * replacement. A changed objective receives a fresh deadline anchor.
   *
   * Returns undefined when the session/goal is absent or the patch is invalid.
   * The returned state lets a live Engine rebase its in-memory bundle after
   * this control operation.
   */
  updateActiveGoal(
    sessionId: string,
    patch: {
      objective?: string;
      paused?: boolean;
      /** Recorded with `paused: true`; a resume drops it, an edit keeps it. */
      pauseReason?: GoalPauseReason;
      /** The run a `paused: true` ended, when the writer knows it; recorded beside the reason. */
      pauseRunId?: string;
      expectedGoalId?: string;
      expectedRevision?: number;
    },
  ): { goal: GoalConfig; stateRevision: number; state: SessionState } | undefined {
    try {
      assertSafeSessionId(sessionId);
    } catch {
      return undefined;
    }
    if (patch.objective === undefined && patch.paused === undefined) return undefined;
    if (patch.objective !== undefined && !patch.objective.trim()) return undefined;
    if (patch.paused !== undefined && typeof patch.paused !== "boolean") return undefined;

    let expectedGoalId = patch.expectedGoalId;
    let expectedRevision = patch.expectedRevision;
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      let state: SessionState;
      try {
        state = this.readPersistedState(sessionId);
      } catch {
        return undefined;
      }
      const lifecycle = state.goalLifecycle;
      if (!lifecycle || !isGoalLifecycleCurrent(lifecycle)) return undefined;
      const current = goalConfigFromLifecycle(lifecycle);
      const currentRevision = lifecycle.revision;
      expectedGoalId ??= current.goalId;
      expectedRevision ??= currentRevision;
      if (current.goalId !== expectedGoalId || currentRevision !== expectedRevision) {
        return undefined;
      }
      const objective = patch.objective?.trim() ?? current.objective;
      const objectiveChanged = objective !== current.objective;
      const goal: GoalConfig = {
        ...current,
        objective,
        revision: currentRevision + 1,
        ...(objectiveChanged ? { setAtMs: Date.now() } : {}),
      };
      if (patch.paused === true) {
        goal.paused = true;
        if (isGoalPauseReason(patch.pauseReason)) goal.pauseReason = patch.pauseReason;
        else delete goal.pauseReason;
      } else if (patch.paused === false) {
        delete goal.paused;
        delete goal.pauseReason;
      }
      // Same identity: edits and pause/resume keep the goal's accumulated
      // progress (an open background wait is settled up to now).
      state.goalLifecycle = withGoalPauseRun(
        carryGoalProgress(
          createGoalLifecycle(goal, goal.paused === true ? "paused" : "active"),
          lifecycle,
        ),
        patch.paused === true ? patch.pauseRunId : undefined,
      );
      hydrateGoalLifecycle(state);

      const result = this.saveStateAttempt(state);
      if (result.ok) return { goal, stateRevision: state.stateRevision!, state };
      if (result.reason !== "revision_conflict") return undefined;
    }
    return undefined;
  }

  resume(sessionId: string): SessionBundle {
    return this.resumeWithTranscriptMode(sessionId, "audit");
  }

  /**
   * A behavior profile may replay the active context after a verified archive
   * boundary. Audit and detail readers use resume() for the full event history.
   */
  resumeForRun(sessionId: string, replay: "full" | "after-archive" = "full"): SessionBundle {
    return this.resumeWithTranscriptMode(sessionId, replay);
  }

  /** Prepare only this manager's previously loaded, full-length native replay. */
  prepareNextRun(sessionId: string): void {
    assertSafeSessionId(sessionId);
    this.runTranscriptCache.prepareNextRun(join(this.sessionsDir, sessionId, "transcript.jsonl"));
  }

  private resumeWithTranscriptMode(
    sessionId: string,
    replay: "audit" | "full" | "after-archive",
  ): SessionBundle {
    assertSafeSessionId(sessionId);
    const processLocal = this.processLocalBundle(sessionId);
    if (processLocal) {
      const state = hydrateGoalLifecycle(structuredClone(processLocal.state));
      state.kind = normalizedSessionKind(state.kind);
      state.status = "active";
      delete state.lastCompletionKind;
      delete state.lastModelStop;
      Object.assign(state, normalizeCumulativeUsageCounters(state, state.tokenUsage));
      return { state, transcript: processLocal.transcript };
    }
    const sessionDir = join(this.sessionsDir, sessionId);
    if (!existsSync(sessionDir)) {
      throw new SessionError(`Session not found: ${sessionId}`);
    }

    const stateFile = join(sessionDir, "state.json");
    if (!existsSync(stateFile)) {
      throw new SessionError(`Session state file not found: ${sessionId}`);
    }

    let state: SessionState;
    try {
      state = hydrateGoalLifecycle(JSON.parse(readFileSync(stateFile, "utf-8")) as SessionState);
    } catch (err) {
      // A corrupt state.json (external tampering, disk corruption, or a crash
      // during the one-time create() write) must surface as a clean SessionError
      // — not a raw SyntaxError that escapes callers expecting SessionError.
      throw new SessionError(
        `Session state is corrupt for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const transcriptFile = join(sessionDir, "transcript.jsonl");
    if (existsSync(runInputStagingPath(sessionDir))) {
      const release = acquireStateLock(stateFile);
      if (!release) throw new SessionError(`Session input publication is busy for ${sessionId}`);
      try {
        state = this.readPersistedState(sessionId);
        recoverRunInput(sessionDir, state);
      } finally {
        release();
      }
    }
    if (process.platform !== "win32") {
      chmodSync(sessionDir, 0o700);
      chmodSync(stateFile, 0o600);
    }
    state.kind = normalizedSessionKind(state.kind);
    // Bind the completed cursor to the bytes this replay actually read. Merely
    // resuming the same saved state must not establish a verified predecessor.
    const mustProveReplay = replay !== "audit" && needsCommittedReplay(state);
    const replayStamp = mustProveReplay ? admissionReplayStamp(transcriptFile) : undefined;
    if (mustProveReplay && !replayStamp) {
      throw replayUnavailable(
        sessionId,
        state.runId,
        "Transcript is not an available regular file",
      );
    }
    const transcript =
      replay === "after-archive"
        ? Transcript.loadContextFromFile(transcriptFile)
        : Transcript.loadFromFile(
            transcriptFile,
            replay === "full" ? this.runTranscriptCache : undefined,
          );
    const boundary = state.completedThroughEventId;
    if (
      replayStamp &&
      boundary &&
      transcript.findLastEvent((event) => event.id === boundary) &&
      replayStamp === admissionReplayStamp(transcriptFile)
    ) {
      this.admissionReplayProofs.set(transcript, { boundary, stamp: replayStamp });
    }

    state.status = "active";
    delete state.lastCompletionKind;
    delete state.lastModelStop;
    Object.assign(state, normalizeCumulativeUsageCounters(state, state.tokenUsage));

    return { state, transcript };
  }

  /**
   * Return the exact persistence directory owned by this manager.
   *
   * Cross-session sidecars (for example versioned handoffs) use this to stay
   * inside an identity/custom-data-root boundary instead of falling back to
   * the process-global default sessions directory.
   */
  getStorageDir(): string {
    return this.sessionsDir;
  }

  /**
   * Read one durable session state without changing its lifecycle status.
   * `resume()` intentionally marks the returned in-memory state active; host
   * coordination code needs a read-only snapshot for completed cursors and
   * workspace/profile metadata.
   */
  readSessionState(sessionId: string): SessionState | undefined {
    return SessionManager.readSessionState(sessionId, this.sessionsDir);
  }

  /** Read a snapshot without initializing or cleaning up the storage directory. */
  static readSessionState(
    sessionId: string,
    storageDir = sessionsRoot(),
  ): SessionState | undefined {
    try {
      assertSafeSessionId(sessionId);
      return structuredClone(SessionManager.readStateAt(storageDir, sessionId));
    } catch {
      return undefined;
    }
  }

  /** Whether a live or persisted Session is explicitly process-local. */
  isEphemeralSession(sessionId: string): boolean {
    return this.readSessionState(sessionId)?.ephemeral === true;
  }

  /**
   * Merge a field-level state update into the latest persisted snapshot.
   *
   * Unlike saveState(), callers do not supply a potentially stale whole-state
   * object. saveState serializes the read/revision-check/write section with the
   * per-session lock and returns the new persisted revision to the caller.
   */
  updateSessionState(
    sessionId: string,
    partial: SessionStateFieldPatch,
    expectedRunId?: string,
  ): number {
    return this.mergeSessionState(sessionId, () => partial, expectedRunId);
  }

  confirmSessionCreation(sessionId: string, proofId: string): void {
    this.mergeSessionState(sessionId, ({ sessionV2Creation: proof }) => {
      if (proof?.id !== proofId) throw new SessionError("Session creation changed");
      if (!proof.ready) return { sessionV2Creation: { ...proof, ready: true } };
    });
  }

  /** A detached title owns neither the run nor a concurrent manual edit. */
  saveGeneratedTitle(
    sessionId: string,
    title: string,
    assertCurrent: (state: Readonly<SessionState>) => void,
  ): void {
    this.mergeSessionState(sessionId, (state) => {
      assertCurrent(state);
      if (state.title !== undefined) throw new SessionError("Session already titled");
      return { title };
    }, undefined, () => assertCurrent(this.readPersistedState(sessionId)));
  }

  /** Give a pre-ledger Session its first accounting reference without replacing a newer owner. */
  initializeUsageReference(
    sessionId: string,
    costState: Record<string, unknown>,
    assertCurrent: () => void,
  ): void {
    this.mergeSessionState(
      sessionId,
      (state) => state.costState === undefined ? { costState } : undefined,
      undefined,
      assertCurrent,
    );
  }

  /** A detached extractor can only advance the cursor it actually consumed. */
  commitMemoryCursor(
    sessionId: string,
    previous: SessionState["memoryCursor"],
    cursor: NonNullable<SessionState["memoryCursor"]>,
    assertCurrent: () => void,
  ): void {
    this.mergeSessionState(
      sessionId,
      (state) => {
        if (state.memoryCursor?.eventId !== previous?.eventId || state.memoryCursor?.at !== previous?.at)
          throw new SessionError("Memory cursor changed during extraction");
        return { memoryCursor: cursor };
      },
      undefined,
      assertCurrent,
    );
  }

  /** Compute an owned run's patch from the latest state on every CAS attempt. */
  updateSessionRunState(
    sessionId: string,
    expectedRunId: string,
    update: (current: Readonly<SessionState>) => SessionStateFieldPatch,
    /** Revalidate any physical ownership proof under the state lock before writing. */
    beforeCommit?: () => void,
  ): number {
    return this.mergeSessionState(sessionId, update, expectedRunId, beforeCommit);
  }

  private mergeSessionState(
    sessionId: string,
    update: (current: Readonly<SessionState>) => SessionStateFieldPatch | undefined,
    expectedRunId?: string,
    beforeCommit?: () => void,
  ): number {
    assertSafeSessionId(sessionId);
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const state = this.readPersistedState(sessionId);
      // Re-check on every CAS retry: an older run must not merge its terminal
      // status into a newer run's identity after another writer wins the lock.
      if (expectedRunId !== undefined && state.runId !== expectedRunId) {
        throw new SessionError(`Session run identity conflict for ${sessionId}`);
      }
      const partial = update(structuredClone(state));
      // A conditional metadata update may stop after a CAS retry observes a
      // different owner. Do not write or advance that owner's revision.
      if (partial === undefined) return state.stateRevision ?? 0;
      if (
        partial.kind !== undefined &&
        normalizedSessionKind(partial.kind) !== normalizedSessionKind(state.kind)
      ) {
        throw new SessionError(`Session kind is immutable for ${sessionId}`);
      }
      Object.assign(state, normalizeSessionProfilePatch(partial));
      state.sessionId = sessionId;
      const result = this.saveStateAttempt(state, undefined, beforeCommit);
      if (result.ok) return state.stateRevision!;
      if (result.reason === "generation_conflict") {
        throw new SessionError(`Session generation conflict for ${sessionId}`);
      }
      if (result.reason === "lock_conflict") {
        throw new SessionError(`Session state lock contention for ${sessionId}`);
      }
      if (result.reason === "kind_conflict") {
        throw new SessionError(`Session kind is immutable for ${sessionId}`);
      }
      // A field-level update is explicitly authorized to merge into the newest
      // snapshot. Re-read it on the next iteration instead of treating its CAS
      // miss like a lock collision.
    }
    throw new SessionError(`Session state revision conflict for ${sessionId}`);
  }

  /** Claim a run and return the identity replaced by the successful state CAS. */
  startSessionRun(
    state: SessionState,
    runId: string,
    clientMessageId?: string,
    actualModel?: { model: string; provider: string; modelConnectionId?: string },
    generation?: number,
    goalReply?: Omit<NonNullable<SessionState["externalGoalReply"]>, "runId" | "phase"> & {
      phase?: "accepted";
    },
    profileBinding?: SessionRunProfileBinding,
    admission?: RunInputCommit,
  ): string | undefined {
    assertSafeSessionId(state.sessionId);
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const latest = this.readPersistedState(state.sessionId);
      if (latest.sessionId !== state.sessionId) {
        throw new SessionError(`Session state identity mismatch for ${state.sessionId}`);
      }
      const previousRunId = latest.runId;
      const previousClientId = latest.clientMessageId;
      const previousTurnSeq = latest.turnSeq;
      const completedThrough = latest.completedThroughEventId;
      const completedVersion = latest.completedSnapshotVersion;
      const predecessor: ReplayPredecessor = {
        runId: previousRunId,
        turnSeq: previousTurnSeq,
        completedThroughEventId: completedThrough,
        completedSnapshotVersion: completedVersion,
      };
      const historyAdvanced =
        previousRunId !== state.runId ||
        previousTurnSeq !== state.turnSeq ||
        completedThrough !== state.completedThroughEventId ||
        completedVersion !== state.completedSnapshotVersion;
      const assertAdmission = () => {
        profileBinding?.assertAvailable?.();
        if (!admission) return;
        if (historyAdvanced && clientMessageId && previousClientId === clientMessageId) {
          throw new RunInputAlreadyAccepted();
        }
        const replayConfig = admission.replay;
        const proof = this.admissionReplayProofs.get(admission.transcript);
        const needsProof =
          replayConfig &&
          admission.transcript.isPersistent() &&
          needsCommittedReplay(predecessor) &&
          (!proof ||
            proof.boundary !== completedThrough ||
            proof.stamp !== admissionReplayStamp(admission.transcript.getFilePath()));
        const replay =
          replayConfig && (historyAdvanced || needsProof)
            ? reloadAdmissionReplay(
                state.sessionId,
                admission,
                predecessor,
                (mode) => this.resumeWithTranscriptMode(state.sessionId, mode),
                clientMessageId,
              )
            : undefined;
        if (!replay && replayConfig) {
          verifyArchiveInput({ state, transcript: admission.transcript }, clientMessageId);
        } else if (!replayConfig && clientMessageId && historyAdvanced) {
          const transcript = admission.transcript.isPersistent()
            ? Transcript.loadFromFile(admission.transcript.getFilePath())
            : admission.transcript;
          if (transcript.hasClientMessageId(clientMessageId)) throw new RunInputAlreadyAccepted();
        }
        if (replay && replayConfig) {
          replayConfig.refresh(replay.state, replay.transcript);
          admission.transcript = replay.transcript;
          admission.event.turnNumber = replay.transcript.turnNumber;
        }
      };
      if (profileBinding) assertSessionProfileCurrent(latest, profileBinding);
      if (
        admission?.project &&
        latest.project &&
        (admission.project.projectId !== latest.project.projectId ||
          admission.project.mainRootId !== latest.project.mainRootId)
      ) {
        throw new SessionError(`Session project binding changed for ${state.sessionId}`);
      }
      if (
        goalReply?.phase === "accepted" &&
        (previousRunId !== goalReply.sourceRunId ||
          latest.externalGoalReply?.runId !== runId ||
          latest.externalGoalReply.operationId !== goalReply.operationId ||
          latest.externalGoalReply.phase !== "accepted")
      )
        throw new SessionError(`Goal reply identity changed for ${state.sessionId}`);
      const runFields = {
        ...(profileBinding?.requested && sessionProfileChoiceFields(profileBinding.requested)),
        ...(!previousRunId && latest.summary === undefined && admission?.summary !== undefined
          ? { summary: admission.summary }
          : undefined),
        ...(!latest.project && admission?.project ? { project: admission.project } : undefined),
        ...(admission?.sessionBrief ? { sessionBrief: admission.sessionBrief } : undefined),
        ...actualModel,
        runId,
        clientMessageId,
        externalGoalReply: goalReply && {
          ...goalReply,
          runId,
          phase: goalReply.phase ?? "recording",
        },
        status: "active" as const,
        lastCompletionKind: undefined,
        lastModelStop: undefined,
        runPermissionProfile: undefined,
        turnSeq: (latest.turnSeq ?? 0) + 1,
      } satisfies SessionStateFieldPatch;
      Object.assign(latest, runFields);
      const result = this.saveStateAttempt(
        latest,
        generation,
        assertAdmission,
        !!admission,
        admission,
      );
      if (result.ok) {
        if (admission?.replay && historyAdvanced) rebaseLiveState(state, latest);
        else Object.assign(state, runFields, { stateRevision: latest.stateRevision });
        return previousRunId;
      }
      if (result.reason === "lock_conflict") {
        throw new SessionRunStateBusy(
          `Could not start session run for ${state.sessionId}: lock_conflict`,
        );
      }
      if (result.reason !== "revision_conflict") {
        throw new SessionError(
          `Could not start session run for ${state.sessionId}: ${result.reason}`,
        );
      }
      // A competing opener won after our read. Its run is now the predecessor;
      // recompute both that identity and the turn sequence on the next attempt.
    }
    throw new SessionError(`Session state revision conflict for ${state.sessionId}`);
  }

  /** Wait until the state claim and its input can be published together. */
  async startSessionRunWhenAvailable(
    state: SessionState,
    runId: string,
    clientMessageId: string | undefined,
    actualModel: { model: string; provider: string; modelConnectionId?: string },
    options: {
      signal?: AbortSignal;
      assertCurrent?: () => void;
      profileBinding?: SessionRunProfileBinding;
      admission?: RunInputCommit;
    },
  ): Promise<string | undefined> {
    const generation =
      this.registeredCloseEpochs.get(state.sessionId) ??
      currentSessionCloseEpochs.get(this.generationKey(state.sessionId)) ??
      0;
    for (let attempt = 0; ; attempt++) {
      // The uncontended first claim establishes the run whose initialization
      // publishes a durable cancellation terminal even for a pre-aborted call.
      // Later attempts must never claim on behalf of a cancelled waiter.
      if (attempt > 0) options.signal?.throwIfAborted();
      options.assertCurrent?.();
      try {
        return this.startSessionRun(
          state,
          runId,
          clientMessageId,
          actualModel,
          generation,
          undefined,
          options.profileBinding,
          options.admission,
        );
      } catch (error) {
        const delay = SESSION_STATE_LOCK_RETRY_DELAYS_MS[attempt];
        if (!(error instanceof SessionRunStateBusy) || delay === undefined) throw error;
        try {
          await waitForRunStateLock(delay, undefined, { signal: options.signal });
        } catch (waitError) {
          options.signal?.throwIfAborted();
          throw waitError;
        }
      }
    }
  }

  /**
   * Atomically add one billed auxiliary request to the latest source state.
   * This field-level read/add/write avoids publishing a detached stale state
   * snapshot and accounts every billed token and cost. Foreground cache metrics
   * remain unchanged; helper requests have a separate prompt/cache namespace.
   */
  recordAuxiliaryUsage(
    sessionId: string,
    usage: TokenUsage,
    costState?: Record<string, unknown> | (() => Record<string, unknown>),
  ): Pick<
    SessionState,
    | "tokenUsage"
    | "cacheUsageVersion"
    | "cumulativePromptTokens"
    | "cumulativeCacheReadTokens"
    | "cumulativeCacheCreationTokens"
    | "costState"
    | "stateRevision"
  > {
    assertSafeSessionId(sessionId);
    const capturedUsage = structuredClone(usage);
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const state = this.readPersistedState(sessionId);
      Object.assign(state, normalizeCumulativeUsageCounters(state, state.tokenUsage));
      state.tokenUsage = addTokenUsage(state.tokenUsage, capturedUsage);
      if (costState !== undefined) {
        state.costState = typeof costState === "function" ? costState() : costState;
      }
      const result = this.saveStateAttempt(state);
      if (result.ok) {
        return {
          tokenUsage: state.tokenUsage,
          cacheUsageVersion: state.cacheUsageVersion,
          cumulativePromptTokens: state.cumulativePromptTokens,
          cumulativeCacheReadTokens: state.cumulativeCacheReadTokens,
          cumulativeCacheCreationTokens: state.cumulativeCacheCreationTokens,
          costState: state.costState,
          stateRevision: state.stateRevision,
        };
      }
      if (result.reason === "generation_conflict") {
        throw new SessionError(`Session generation conflict for ${sessionId}`);
      }
      if (result.reason === "lock_conflict") {
        throw new SessionError(`Session state lock contention for ${sessionId}`);
      }
      // Recompute the delta from the latest counters after a CAS miss so the
      // auxiliary usage is added exactly once without overwriting another writer.
    }
    throw new SessionError(`Session state revision conflict for ${sessionId}`);
  }

  /** @deprecated Compatibility fixture writer; runtime code must use domain updates. */
  saveState(state: SessionState, generation?: number): boolean {
    adoptCompatibilityGoalMutation(state);
    return this.saveStateAttempt(state, generation).ok;
  }

  /**
   * Persist one goal terminal transition without allowing a revision race to
   * resurrect that goal. This is always a Goal-domain update: read the newest
   * snapshot, transition only the matching lifecycle identity, then commit. A detached run
   * snapshot is never used as the write candidate,
   * so a successful terminal transition cannot publish stale summary/workspace
   * or accounting fields. Lock/generation conflicts remain distinct failures.
   */
  saveGoalTerminal(
    state: SessionState,
    goal: GoalConfig | undefined,
    reason: PersistedGoalTerminationReason,
  ): boolean {
    return this.saveGoalTerminalOutcome(state, goal, reason) !== "failed";
  }

  /**
   * Persist a terminal transition and distinguish a durable commit from a stale
   * run whose Goal identity has already been replaced. Callers may publish a
   * terminal event only for `persisted`.
   */
  saveGoalTerminalOutcome(
    state: SessionState,
    goal: GoalConfig | undefined,
    reason: PersistedGoalTerminationReason,
  ): GoalTerminalSaveOutcome {
    if (!goal) return "failed";
    const terminalGoal: GoalConfig = {
      ...goal,
      goalId: goal.goalId ?? deriveLegacyGoalId(state.sessionId, goal),
      revision: goal.revision ?? 1,
    };
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const latest = this.readPersistedState(state.sessionId);
      const lifecycle = latest.goalLifecycle;
      if (!lifecycle) return "failed";
      if (
        lifecycle.goalId !== terminalGoal.goalId ||
        lifecycle.revision !== (terminalGoal.revision ?? 1)
      ) {
        // A newer replacement/edit already owns the canonical slot. The stale
        // run is obsolete, but must not mutate that newer goal.
        rebaseLiveState(state, latest);
        return "obsolete";
      }
      if (lifecycle.phase !== "terminal") {
        latest.goalLifecycle = terminateGoalLifecycle(lifecycle, lifecycleTerminalReason(reason));
        hydrateGoalLifecycle(latest);
      }
      const result = this.saveStateAttempt(latest);
      if (result.ok) {
        rebaseLiveState(state, latest);
        return "persisted";
      }
      if (result.reason !== "revision_conflict") return "failed";
    }
    return "failed";
  }

  captureGoalWrite(sessionId: string, base: GoalWriteCondition["base"]): GoalWriteCondition {
    const generation = this.registeredCloseEpochs.get(sessionId) ??
      currentSessionCloseEpochs.get(this.generationKey(sessionId)) ?? 0;
    const state = this.readSessionState(sessionId);
    return captureGoalWrite(this.sessionsDir, sessionId, state, base, generation);
  }

  /**
   * Arm or migrate one active goal as a Goal-domain update. The newest state is
   * always the write base, so unrelated fields written by another host survive.
   * Replacement is explicit and terminally closes the latest active identity;
   * a non-replacement write may only normalize the same legacy/current goal.
   * Optional expected identity/revision fences are rechecked on every CAS retry,
   * so re-arming a waiting Goal cannot roll back a concurrent edit or pause.
   */
  saveActiveGoal(
    state: SessionState,
    goal: GoalConfig,
    options: {
      replaceCurrent?: boolean;
      condition?: GoalWriteCondition;
      expectedGoalId?: string;
      expectedRevision?: number;
    } = {},
  ): boolean {
    const armedGoal: GoalConfig = {
      ...goal,
      goalId: goal.goalId ?? deriveLegacyGoalId(state.sessionId, goal),
      revision: goal.revision ?? 1,
    };
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const latest = this.readPersistedState(state.sessionId);
      const current = latest.goalLifecycle;
      if (
        (options.expectedGoalId !== undefined && current?.goalId !== options.expectedGoalId) ||
        (options.expectedRevision !== undefined && current?.revision !== options.expectedRevision)
      ) {
        rebaseLiveState(state, latest);
        return false;
      }
      if (current) {
        const sameIdentity = current.goalId === armedGoal.goalId;
        const sameRevision = current.revision === (armedGoal.revision ?? 1);
        if (current.phase === "terminal" && sameIdentity && sameRevision) return false;
        if (!options.replaceCurrent && sameIdentity && !sameRevision) {
          rebaseLiveState(state, latest);
          return false;
        }
        if (current.phase !== "terminal" && !options.replaceCurrent && !sameIdentity) return false;
      }
      latest.goalLifecycle = armedGoalLifecycle(current, armedGoal);
      hydrateGoalLifecycle(latest);
      const result = this.saveStateAttempt(latest, options.condition);
      if (result.ok) {
        rebaseLiveState(state, latest);
        return true;
      }
      if (result.reason !== "revision_conflict") return false;
    }
    return false;
  }

  /**
   * Persist active → waiting only for the expected concrete Goal version.
   * `detail` (a `user` wait's asking run and question) is recorded as given:
   * on a wait that is already open it replaces what was recorded, and an
   * empty one clears it. Without `detail` an open wait is left as it is.
   */
  markGoalWaiting(
    state: SessionState,
    goal: GoalConfig,
    waitKind: GoalWaitKind = "background",
    detail?: GoalWaitDetail,
  ): boolean {
    const expectedGoalId = goal.goalId ?? deriveLegacyGoalId(state.sessionId, goal);
    const expectedRevision = Math.max(1, Math.floor(goal.revision ?? 1));
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const latest = this.readPersistedState(state.sessionId);
      const lifecycle = latest.goalLifecycle;
      if (!lifecycle) return false;
      if (lifecycle.goalId !== expectedGoalId || lifecycle.revision !== expectedRevision) {
        rebaseLiveState(state, latest);
        return false;
      }
      const sameWait = lifecycle.phase === "waiting" && lifecycle.waitKind === waitKind;
      if (sameWait && (!detail || waitKind !== "user")) {
        rebaseLiveState(state, latest);
        return true;
      }
      // A wait of another kind is re-parked so its clock rule changes now
      // (an open background wait is settled first).
      const nowMs = Date.now();
      const active = lifecycle.phase === "waiting" ? armGoalLifecycle(lifecycle, nowMs) : lifecycle;
      const waiting = sameWait
        ? withGoalWaitDetail(lifecycle, detail!)
        : active
          ? waitGoalLifecycle(active, nowMs, waitKind, detail)
          : undefined;
      if (!waiting) return false;
      latest.goalLifecycle = waiting;
      hydrateGoalLifecycle(latest);
      const result = this.saveStateAttempt(latest);
      if (result.ok) {
        rebaseLiveState(state, latest);
        return true;
      }
      if (result.reason !== "revision_conflict") return false;
    }
    return false;
  }

  goalQuestionWasClosed(sessionId: string, goal: GoalConfig, question: string): boolean {
    const lifecycle = this.readSessionState(sessionId)?.goalLifecycle;
    return (
      !!lifecycle && lifecycle.goalId === goal.goalId && goalQuestionWasClosed(lifecycle, question)
    );
  }

  /**
   * Record (or, with an empty `detail`, clear) the question the user has not
   * answered yet, on the expected concrete Goal version while it is active or
   * waiting. Does not change the phase: a question alone never parks a Goal.
   */
  setGoalQuestion(
    state: SessionState,
    goal: GoalConfig,
    detail: GoalWaitDetail,
    expectedOpenText?: string,
    replyRunId?: string,
  ): boolean {
    const expectedGoalId = goal.goalId ?? deriveLegacyGoalId(state.sessionId, goal);
    const expectedRevision = Math.max(1, Math.floor(goal.revision ?? 1));
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      const latest = this.readPersistedState(state.sessionId);
      const lifecycle = latest.goalLifecycle;
      const reply = latest.externalGoalReply;
      if (
        (replyRunId !== undefined &&
          (expectedOpenText === undefined ||
            latest.outputRecoveryIncomplete ||
            reply?.runId !== replyRunId ||
            latest.runId !== (reply.sourceRunId ?? reply.runId) ||
            reply.phase !== "recording" ||
            (detail.question !== undefined &&
              (!reply.sourceRunId ||
                detail.question.text !== expectedOpenText ||
                detail.question.answer?.revision !== expectedRevision)))) ||
        !lifecycle ||
        lifecycle.goalId !== expectedGoalId ||
        lifecycle.revision !== expectedRevision ||
        (lifecycle.phase !== "active" && lifecycle.phase !== "waiting") ||
        (expectedOpenText !== undefined &&
          (lifecycle.question?.text !== expectedOpenText || !!lifecycle.question.answer))
      ) {
        rebaseLiveState(state, latest);
        return false;
      }
      if (
        detail.question &&
        !detail.question.answer &&
        goalQuestionWasClosed(lifecycle, detail.question.text)
      )
        return false;
      const closedText =
        expectedOpenText ?? (lifecycle.question?.answer ? lifecycle.question.text : undefined);
      const next = withGoalWaitDetail(lifecycle, detail);
      latest.goalLifecycle = closedText ? rememberClosedGoalQuestion(next, closedText) : next;
      if (replyRunId !== undefined && reply) {
        // The same state CAS closes the question and fences provider dispatch.
        latest.externalGoalReply = { ...reply, phase: "accepted" };
      }
      hydrateGoalLifecycle(latest);
      const result = this.saveStateAttempt(latest, undefined, undefined, replyRunId !== undefined);
      if (result.ok) {
        rebaseLiveState(state, latest);
        return true;
      }
      if (result.reason !== "revision_conflict") return false;
    }
    return false;
  }

  /**
   * Add one run's goal accounting (judged rounds + running time) to the goal
   * that is still persisted under `goalId`. Revision is intentionally not
   * fenced: an edit or pause during the run keeps the same goal, and the
   * delta still belongs to it. A replaced goal (other id) drops the delta.
   * `after` commits who drives the goal in the same write. Does not bump the
   * goal revision — this is accounting, not a control.
   */
  recordGoalProgress(
    state: SessionState,
    goalId: string,
    delta: { rounds?: number; activeMs?: number },
    after: (lifecycle: GoalLifecycleV1) => GoalLifecycleV1 = (lifecycle) => lifecycle,
  ): boolean {
    for (let attempt = 0; attempt <= SESSION_STATE_LOCK_RETRY_DELAYS_MS.length; attempt++) {
      let latest: SessionState;
      try {
        latest = this.readPersistedState(state.sessionId);
      } catch {
        return false;
      }
      const lifecycle = latest.goalLifecycle;
      if (!lifecycle || lifecycle.goalId !== goalId) {
        rebaseLiveState(state, latest);
        return false;
      }
      const next = after(addGoalProgress(lifecycle, delta));
      if (next === lifecycle) return true;
      latest.goalLifecycle = next;
      hydrateGoalLifecycle(latest);
      const result = this.saveStateAttempt(latest);
      if (result.ok) {
        rebaseLiveState(state, latest);
        return true;
      }
      if (result.reason !== "revision_conflict") return false;
    }
    return false;
  }

  /**
   * Goal-level progress for the session's current (non-terminal) goal, for
   * clients restoring the Goal bar. Never throws; undefined when absent.
   */
  readGoalProgress(sessionId: string): (GoalProgressSnapshot & { goalId: string }) | undefined {
    try {
      assertSafeSessionId(sessionId);
      const lifecycle = this.readPersistedState(sessionId).goalLifecycle;
      if (!lifecycle || lifecycle.phase === "terminal") return undefined;
      const snapshot = goalProgressSnapshot(lifecycle);
      return snapshot && { goalId: lifecycle.goalId, ...snapshot };
    } catch {
      return undefined;
    }
  }

  /** Drop a matching active goal only when its terminal identity is durable. */
  clearTerminatedActiveGoal(state: SessionState, goal: GoalConfig): boolean {
    const latest = this.readPersistedState(state.sessionId);
    const expectedGoalId = goal.goalId ?? deriveLegacyGoalId(state.sessionId, goal);
    const lifecycle = latest.goalLifecycle;
    if (
      lifecycle?.goalId === expectedGoalId &&
      lifecycle.revision === Math.max(1, Math.floor(goal.revision ?? 1)) &&
      lifecycle.phase !== "terminal"
    )
      return false;
    rebaseLiveState(state, latest);
    return true;
  }

  /**
   * Commit only the fields owned by a live run. The detached `state` object is
   * used solely as a live-view target for the returned revision; it is never
   * serialized wholesale. This prevents a Goal/workspace/title domain write
   * from authorizing a later stale metadata overwrite.
   */
  saveStateOrUpdateFields(
    state: SessionState,
    partial: SessionStateFieldPatch,
    expectedRunId?: string,
  ): boolean {
    try {
      const stateRevision = this.updateSessionState(state.sessionId, partial, expectedRunId);
      Object.assign(state, normalizeSessionProfilePatch(partial), { stateRevision });
      return true;
    } catch {
      return false;
    }
  }

  private saveStateAttempt(
    state: SessionState,
    owner?: number | GoalWriteCondition,
    beforeCommit?: () => void,
    durable = false,
    admission?: RunInputCommit,
  ): StateSaveAttempt {
    // state.sessionId could come from a deserialized state.json that was
    // tampered with on disk. Validate before joining.
    assertSafeSessionId(state.sessionId);
    try {
      hydrateGoalLifecycle(state);
    } catch {
      return { ok: false, reason: "goal_schema_conflict" };
    }
    const goalWrite = typeof owner === "object" ? owner : undefined;
    const generation = typeof owner === "number" ? owner : goalWrite?.generation;
    const writerGeneration = generation ?? this.registeredCloseEpochs.get(state.sessionId);
    if (
      writerGeneration !== undefined &&
      (currentSessionCloseEpochs.get(this.generationKey(state.sessionId)) ?? 0) !== writerGeneration
    ) {
      return { ok: false, reason: "generation_conflict" };
    }

    const processLocal = this.processLocalBundle(state.sessionId);
    if (processLocal) {
      if (goalWrite) return { ok: false, reason: "generation_conflict" };
      const persisted = structuredClone(processLocal.state);
      const incomingKind = normalizedSessionKind(state.kind);
      const persistedKind = normalizedSessionKind(persisted.kind);
      if (incomingKind !== persistedKind) return { ok: false, reason: "kind_conflict" };
      state.kind = persistedKind;

      const persistedRevision = persisted.stateRevision;
      const incomingRevision = state.stateRevision;
      const revisionsMatch =
        (persistedRevision === undefined && incomingRevision === undefined) ||
        (typeof persistedRevision === "number" && incomingRevision === persistedRevision);
      if (!revisionsMatch) return { ok: false, reason: "revision_conflict" };

      if (persisted.title !== undefined && !("title" in state)) state.title = persisted.title;
      state.stateRevision = (persistedRevision ?? incomingRevision ?? 0) + 1;
      const next = hydrateGoalLifecycle(structuredClone(stateForPersistence(state)));
      beforeCommit?.();
      rebaseLiveState(processLocal.state, next);
      if (state !== processLocal.state) rebaseLiveState(state, next);
      if (admission) admission.transcript.appendClaimedInput(admission.event);
      return { ok: true };
    }

    // A closed process-local session must stay gone even if a late writer
    // races the close fence.
    if (isProcessLocalSessionState(state)) {
      return { ok: false, reason: "revision_conflict" };
    }

    const sessionDir = join(this.sessionsDir, state.sessionId);
    mkdirSync(sessionDir, { recursive: true });
    const target = join(sessionDir, "state.json");
    // proper-lockfile uses an atomic mkdir lock plus an mtime lease. It
    // recovers crash-orphaned locks after `stale` and refreshes live locks so a
    // slow writer is not stolen. Short genuine contention gets bounded retry.
    const release = acquireStateLock(target);
    if (!release) return { ok: false, reason: "lock_conflict" };

    try {
      let persisted: SessionState | undefined;
      if (existsSync(target)) {
        try {
          persisted = hydrateGoalLifecycle(
            JSON.parse(readFileSync(target, "utf-8")) as SessionState,
          );
        } catch {
          return { ok: false, reason: "goal_schema_conflict" };
        }
      }

      if (goalWrite && !matchesGoalWrite(this.sessionsDir, persisted, goalWrite))
        return { ok: false, reason: "generation_conflict" };
      const incomingKind = normalizedSessionKind(state.kind);
      const persistedKind = persisted ? normalizedSessionKind(persisted.kind) : incomingKind;
      if (persisted && incomingKind !== persistedKind) {
        return { ok: false, reason: "kind_conflict" };
      }
      state.kind = persistedKind;

      const persistedRevision = persisted?.stateRevision;
      const incomingRevision = state.stateRevision;
      const revisionsMatch =
        persisted === undefined ||
        (persistedRevision === undefined && incomingRevision === undefined) ||
        (typeof persistedRevision === "number" && incomingRevision === persistedRevision);
      if (!revisionsMatch) return { ok: false, reason: "revision_conflict" };

      // A title can be generated by a field-level writer while this bundle is
      // live. Preserve it when the incoming object never owned the field.
      if (persisted?.title !== undefined && !("title" in state)) {
        state.title = persisted.title;
      }
      preservePersistedRecoveryFields(state, persisted);
      state.runActivityAt =
        persisted && (persisted.status !== state.status || persisted.runId !== state.runId)
          ? Date.now()
          : (persisted?.runActivityAt ?? state.startedAt);

      state.stateRevision = (persistedRevision ?? incomingRevision ?? 0) + 1;
      recoverRunInput(sessionDir, persisted);
      beforeCommit?.();
      const staged = runInputStagingPath(sessionDir);
      if (admission) stageRunInput(staged, admission.event);
      const publishInput = admission && (() => {
        admission.transcript.appendClaimedInput(admission.event);
        admission.transcript.sync();
        rmSync(staged);
      });
      this.writeStateAtomically(target, stateForPersistence(state), "state", durable, publishInput);
      return { ok: true };
    } finally {
      try {
        release();
      } catch {
        // A compromised/reaped lease must not mask the persistence result.
      }
    }
  }

  /** Kept as an instance seam so tests can inject a state.json write failure. */
  private writeStateAtomically(
    target: string,
    state: SessionState,
    label = "state",
    durable = false,
    publishInput?: () => void,
  ): void {
    writeStateFileAtomically(target, state, label, durable, publishInput);
  }

  private readPersistedState(sessionId: string): SessionState {
    return SessionManager.readStateAt(this.sessionsDir, sessionId);
  }

  private static readStateAt(storageDir: string, sessionId: string): SessionState {
    const processLocal = processLocalSessionBundles.get(`${storageDir}\0${sessionId}`);
    if (processLocal) return hydrateGoalLifecycle(structuredClone(processLocal.state));
    const stateFile = join(storageDir, sessionId, "state.json");
    if (!existsSync(stateFile)) {
      throw new SessionError(`Session state file not found: ${sessionId}`);
    }
    try {
      return hydrateGoalLifecycle(JSON.parse(readFileSync(stateFile, "utf-8")) as SessionState);
    } catch (err) {
      throw new SessionError(
        `Session state is corrupt for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private generationKey(sessionId: string): string {
    return `${this.sessionsDir}\0${sessionId}`;
  }

  /** Create an independent, top-level session from a frozen event cursor. */
  fork(sourceSessionId: string, options: ForkSessionOptions = {}): ForkSessionResult {
    assertSafeSessionId(sourceSessionId);
    if (options.targetSessionId !== undefined) assertSafeSessionId(options.targetSessionId);
    if (options.snapshotMode === "completed" && options.throughEventId !== undefined) {
      throw new SessionError(`Completed snapshot cannot use an explicit fork cursor`);
    }
    const snapshot = this.readForkSnapshot(
      sourceSessionId,
      options.throughEventId,
      options.snapshotMode ?? "tail",
    );
    const targetSessionId = options.targetSessionId ?? nanoid(16);
    const createdAt = Date.now();
    const lineage: SessionForkLineage = {
      sessionId: sourceSessionId,
      mode: "full",
      fromEventId: snapshot.copiedEvents[0]?.id,
      throughEventId: snapshot.copiedEvents[snapshot.copiedEvents.length - 1]?.id,
      sourceEventCount: snapshot.copiedEvents.length,
      createdAt,
    };
    const state = buildForkState(snapshot.sourceState, targetSessionId, lineage, createdAt);
    if (options.ephemeral === true) state.ephemeral = true;
    const external = options.externalForkProof;
    if (external) {
      if (
        state.ephemeral || options.creationProofId || isQuickChatSessionId(targetSessionId) ||
        external.runtime !== state.provider || !external.id ||
        options.snapshotMode === "completed" || options.throughEventId !== undefined
      )
        throw new SessionError("Invalid external work Session fork");
      if (external.title) state.title = external.title;
      state.profileChoice = snapshot.sourceState.profileChoice;
      state.workspaceProfile = snapshot.sourceState.workspaceProfile;
    }
    const proofId = options.creationProofId;
    // The Quick Chat proof belongs only to a hidden ephemeral fork.
    if (proofId !== undefined && (!isQuickChatSessionId(targetSessionId) || !state.ephemeral))
      throw new SessionError("Only a Quick Chat fork carries a creation proof");
    // A completed marker without a persisted cursor is degraded, unlike a new empty parent.
    const { completedSnapshotVersion, completedThroughEventId } = snapshot.sourceState;
    if (proofId !== undefined && options.snapshotMode === "completed" &&
        completedSnapshotVersion !== undefined && completedThroughEventId === undefined)
      throw new SessionError("Cannot verify the completed snapshot for Quick Chat");
    const events = buildForkTranscript(snapshot.replayEvents ?? snapshot.copiedEvents, state);
    const bundle = this.publishSessionAtomically(targetSessionId, state, events);
    if (proofId !== undefined || external) {
      const { project } = snapshot.sourceState;
      const proof = external
        ? { id: external.id, runtime: external.runtime, origin: "desktop" as const }
        : { id: proofId!, origin: "desktop", runtime: "native" } as const;
      bindSessionCreation(this.sessionsDir, bundle.state, { ...(project && { project }), capture: true, proof });
      if (!this.saveState(bundle.state)) throw new SessionError("Fork creation proof was not saved");
    }
    return { bundle, lineage, copiedEventCount: snapshot.copiedEvents.length };
  }

  private readSourceEvents(sourceSessionId: string): readonly TranscriptEvent[] {
    assertSafeSessionId(sourceSessionId);
    const processLocal = this.processLocalBundle(sourceSessionId);
    if (processLocal) return processLocal.transcript.getEvents();
    const transcriptFile = join(this.sessionsDir, sourceSessionId, "transcript.jsonl");
    const stateFile = join(this.sessionsDir, sourceSessionId, "state.json");
    if (!existsSync(stateFile)) throw new SessionError(`Session not found: ${sourceSessionId}`);
    const parsed = Transcript.readEvents(transcriptFile);
    if (parsed.malformedLineCount > 0) {
      throw new SessionError(
        `Session transcript is malformed for ${sourceSessionId}: ${parsed.malformedLineCount} invalid line(s)`,
      );
    }
    return parsed.events;
  }

  /** The inclusive range covering everything the source has recorded so far. */
  wholeSourceRange(sourceSessionId: string): {
    fromEventId: string;
    toEventId: string;
    sourceEventCount: number;
  } {
    const events = this.readSourceEvents(sourceSessionId);
    const first = events[0];
    const last = events[events.length - 1];
    if (!first || !last) throw new SessionError("Invalid summary fork: the source is empty");
    return { fromEventId: first.id, toEventId: last.id, sourceEventCount: events.length };
  }

  /** Publish a summary-only top-level fork after summarization has succeeded. */
  createSummaryFork(sourceSessionId: string, options: SummaryForkOptions): ForkSessionResult {
    assertSafeSessionId(sourceSessionId);
    if (options.targetSessionId !== undefined) assertSafeSessionId(options.targetSessionId);
    if (!options.fromEventId || !options.toEventId) {
      throw new SessionError("Summary fork requires a closed source event range");
    }
    if (!options.summary.trim())
      throw new SessionError("Summary fork requires a non-empty summary");
    if (options.incarnation)
      verifySummarySource(this.sessionsDir, sourceSessionId, options.incarnation);
    const source = this.resume(sourceSessionId);
    const targetSessionId = options.targetSessionId ?? nanoid(16);
    const createdAt = Date.now();
    const lineage: SessionForkLineage = {
      sessionId: sourceSessionId,
      mode: "summary",
      fromEventId: options.fromEventId,
      throughEventId: options.toEventId,
      sourceEventCount: options.sourceEventCount,
      createdAt,
    };
    const state = buildForkState(source.state, targetSessionId, lineage, createdAt);
    const [meta] = buildForkTranscript([], state);
    const summaryEvent = buildSummaryTransferEvent(sourceSessionId, options, createdAt);
    const bundle = this.publishSessionAtomically(targetSessionId, state, [meta!, summaryEvent]);
    if (options.incarnation) publishContextFork(this, source.state, bundle.state, [summaryEvent]);
    return { bundle, lineage, copiedEventCount: 0 };
  }

  /** Publish a top-level fork holding only hand-picked source ranges. */
  createSelectionFork(sourceSessionId: string, options: SelectionForkOptions): ForkSessionResult {
    assertSafeSessionId(sourceSessionId);
    if (options.targetSessionId !== undefined) assertSafeSessionId(options.targetSessionId);
    const source = this.resume(sourceSessionId);
    const raw = this.readSourceEvents(sourceSessionId);
    const { ranges, tools, selected } = resolveTurnSelection(
      this.sessionsDir,
      sourceSessionId,
      raw,
      options,
      source.state.provider,
    );
    const targetSessionId = options.targetSessionId ?? nanoid(16);
    const createdAt = Date.now();
    const lineage: SessionForkLineage = {
      sessionId: sourceSessionId,
      mode: "selection",
      fromEventId: ranges[0]!.fromEventId,
      throughEventId: ranges[ranges.length - 1]!.toEventId,
      sourceEventCount: selected.sourceEventCount,
      createdAt,
    };
    const state = buildForkState(source.state, targetSessionId, lineage, createdAt);
    const events = buildForkTranscript(selected.events, state);
    const bundle = this.publishSessionAtomically(targetSessionId, state, events);
    publishContextFork(this, source.state, bundle.state, events, tools);
    return { bundle, lineage, copiedEventCount: selected.sourceEventCount };
  }

  private readForkSnapshot(
    sourceSessionId: string,
    throughEventId: string | undefined,
    snapshotMode: "tail" | "completed",
  ): FrozenForkSnapshot {
    const processLocal = this.processLocalBundle(sourceSessionId);
    if (processLocal) {
      return freezeForkSnapshot(
        sourceSessionId,
        structuredClone(processLocal.state),
        processLocal.transcript.getEvents(),
        throughEventId,
        snapshotMode,
      );
    }
    const sessionDir = join(this.sessionsDir, sourceSessionId);
    const stateFile = join(sessionDir, "state.json");
    const transcriptFile = join(sessionDir, "transcript.jsonl");
    if (!existsSync(stateFile)) throw new SessionError(`Session not found: ${sourceSessionId}`);
    let sourceState: SessionState;
    try {
      sourceState = JSON.parse(readFileSync(stateFile, "utf-8")) as SessionState;
    } catch (err) {
      throw new SessionError(
        `Session state is corrupt for ${sourceSessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const parsed = Transcript.readEvents(transcriptFile);
    if (parsed.malformedLineCount > 0) {
      throw new SessionError(
        `Session transcript is malformed for ${sourceSessionId}: ${parsed.malformedLineCount} invalid line(s)`,
      );
    }
    return freezeForkSnapshot(
      sourceSessionId,
      sourceState,
      parsed.events,
      throughEventId,
      snapshotMode,
    );
  }

  private publishSessionAtomically(
    targetSessionId: string,
    state: SessionState,
    events: readonly TranscriptEvent[],
  ): SessionBundle {
    const targetDir = join(this.sessionsDir, targetSessionId);
    if (isProcessLocalSessionState(state)) {
      if (this.processLocalBundle(targetSessionId) || existsSync(targetDir)) {
        throw new SessionError(`Session already exists: ${targetSessionId}`);
      }
      const bundle = {
        state: hydrateGoalLifecycle(structuredClone(state)),
        transcript: Transcript.fromMemoryEvents(targetSessionId, events),
      };
      this.storeProcessLocalBundle(bundle);
      return bundle;
    }
    if (existsSync(targetDir)) throw new SessionError(`Session already exists: ${targetSessionId}`);
    const stagingDir = join(this.sessionsDir, `.pending-fork-${targetSessionId}-${nanoid(8)}`);
    let published = false;
    try {
      mkdirSync(stagingDir, { mode: 0o700 });
      writeFileSync(join(stagingDir, "state.json"), JSON.stringify(state, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      const jsonl = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
      writeFileSync(join(stagingDir, "transcript.jsonl"), jsonl, {
        encoding: "utf-8",
        mode: 0o600,
      });
      if (existsSync(targetDir)) {
        throw new SessionError(`Session already exists: ${targetSessionId}`);
      }
      renameSync(stagingDir, targetDir);
      published = true;
      return this.resume(targetSessionId);
    } finally {
      if (!published) rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  list(
    limit = 20,
    opts?: {
      excludeKinds?: readonly string[];
      /** Metadata-only callers must not open transcript bodies for previews. */
      includePreview?: boolean;
      /** Apply workspace/visibility filters before the result limit and previews. */
      cwd?: string;
      archived?: boolean;
      rootsOnly?: boolean;
      before?: { lastActiveAt: number; sessionId: string };
      filter?: (entry: Readonly<SessionListEntry>) => boolean;
    },
  ): SessionListEntry[] {
    return listSessionEntries(this.sessionsDir, limit, opts);
  }
}
