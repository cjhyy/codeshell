import { TeamCoordination, TeamWithdrawal } from "../session/team-coordination.js";
import { recordSessionStop, retrySessionStop, type StopStateStore } from "../session/stop-state.js";
import { BackgroundResultDelivery } from "../session/background-continuation.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { needsInputAdmission } from "../session/run-input-admission.js";
import { runWithTurnModel } from "./turn-model.js";
import { randomUUID } from "node:crypto";
import type { Engine, EngineResult } from "../engine/engine.js";
import type { ModelEntry } from "../llm/model-pool.js";
import type { SessionRunTrigger, StreamEvent } from "../types.js";
import type { PermissionMode, SessionKind } from "../types.js";
import { isAbortError } from "../llm/client-base.js";
import { logger } from "../logging/logger.js";
import { withRunTrigger } from "../engine/turn-outcome.js";
import type {
  InputAttachmentMeta,
  PendingApprovalMetadata,
  QueuedInputRange,
  RequestAssignment,
} from "./types.js";
import type { ApprovalRouter } from "../tool-system/permission.js";
import type { EngineRunOptions, RunBehaviorMode } from "../engine/run-types.js";
import type { SessionMessageTarget } from "../session/session-message.js";
import type { LegacyPetWorkspaceOption } from "../types.js";
import { isSameGoalInstance, type GoalConfig } from "../goal/lifecycle.js";

export interface ChatSessionOptions {
  stopState?: StopStateStore;
  /** Same-process Stop policy restored after idle eviction. */
  cancelledSinceLastTurn?: boolean;
  id: string;
  engine: Engine;
  onStream?: (event: StreamEvent) => void;
  /** Called before a turn or a model switch uses the Engine: may replace it, or throw to refuse. */
  renewEngine?: (session: ChatSession, stated?: boolean) => void;
}

export interface PendingApprovalEntry {
  resolve: (decision: unknown) => void | Promise<void>;
  metadata: PendingApprovalMetadata;
  /** An asynchronous answer is validating/admitting; keep the question retryable. */
  submitting?: boolean;
  /** Raised by work that outlives the active run; stopping that run keeps it. */
  detached?: boolean;
  /** Cancel the auto-resolve deadline and republish the question without one. */
  keepWaiting?: () => void;
}

export interface TurnOpts {
  /** Private worker route. The unattended Host backend owns every approval on this turn. */
  hostApprovalPolicy?: true;
  captureSessionV2Creation?: boolean | string;
  /** Private Host reservation linked to the canonical input record. */
  sessionInputToken?: string;
  /** Host-attested connection for one reserved input only. */
  turnModel?: import("../engine/configured-text-model.js").TurnModelIntent;
  registeredRunTools?: readonly import("../engine/run-types.js").RunToolRegistration[];
  onSteerReady?: () => void;
  /** A refusal on this turn still applies if the Host grants trust while it waits. */
  projectTrusted?: boolean;
  /** Host-resolved configured text connection, immutable for this run. */
  configuredModel?: import("../engine/configured-text-model.js").ConfiguredTextModelIntent;
  /**
   * This queued run's own model-pool key and explicit effort. Applied when the
   * entry reaches the head of the queue; a selection the model cannot take
   * rejects only this entry with ModelSelectionError and never runs it.
   */
  modelSelection?: { key: string; effort?: string };
  /** Working directory override for this turn. If omitted, Engine uses its
   *  configured cwd. */
  cwd?: string;
  workspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  onStream?: (event: StreamEvent) => void;
  /** User-facing text persisted beside the full model-facing task. */
  displayText?: string;
  /** Publish identified protocol input once its run owns the durable user anchor. */
  echoDisplayTextOnStart?: boolean;
  /** Goal mode for this turn — forwarded to engine.run (loop-until-done).
   *  String objective or full GoalConfig (objective + optional budgets). */
  goal?: string | import("../goal/lifecycle.js").GoalConfig;
  goalContinuation?: import("../goal/lifecycle.js").GoalContinuation;
  /** Reserved mobile input only. Null requires the absence of a current Goal. */
  mobileGoalBase?: import("../goal/lifecycle.js").GoalContinuation | null;
  /** Disable all Goal resolution for this standalone turn. */
  disableGoal?: boolean;
  /** Marks this turn as a synthetic system-reminder injection (background-job
   *  completion notification) rather than the user's own input — persisted so
   *  the disk reader skips it as a user bubble on replay. See Engine.run. */
  injected?: boolean;
  backgroundDelivery?: BackgroundResultDelivery;
  /** The Host's own view of a team for the wake that delivers a member's result. Never from RPC. */
  teamWake?: import("../session/work-order.js").TeamWake;
  /** Stable id for this user-intent; forwarded to Engine.run for idempotency. */
  clientMessageId?: string;
  prepareBackgroundPark?: EngineRunOptions["prepareBackgroundPark"];
  backgroundParkOrigin?: EngineRunOptions["backgroundParkOrigin"];
  /** Host-issued authority for an operation batch, scoped to this queued turn. */
  operationBatchToken?: string;
  /** Host-authored team brief persisted by the native session. */
  sessionBrief?: string;
  sessionMessagePlan?: import("../types.js").SessionState["sessionMessagePlan"];
  sessionMessageTeamId?: string;
  teamAssignment?: import("./session-message-result.js").TeamDecisions;
  teamContact?: import("../session/team-coordination.js").MemberContact;
  /** Private Host origin of a newly materialized group member. */
  sessionMessageOrigin?: "hub";
  onContextArchived?: EngineRunOptions["onContextArchived"];
  /** Archive history before this turn at the engine's pre-model safe point. */
  archiveBeforeCurrentTurn?: {
    fromClientMessageId?: string;
    segmentId?: string;
    /** Host-authored replacement for the archived span; skips the summarizer. */
    summary?: string;
    /**
     * Host-authored replacement used only when the cheap notes rollover is
     * unavailable; avoids a blocking summarizer call before the first reply.
     */
    fallbackSummary?: string;
  };
  /** Structured input attachments for this turn. */
  attachments?: InputAttachmentMeta[];
  /** Permission mode snapshot for this queued turn only. */
  permissionMode?: PermissionMode;
  continues?: EngineRunOptions["continues"];
  /**
   * Decides what the turn runs with once it reaches the head of the queue. A
   * rejection ends only this turn, before it runs.
   */
  admit?: () => Promise<Pick<TurnOpts, "permissionMode" | "planMode" | "modelSelection">>;
  /** Host-selected sandbox mode for this turn only; other sandbox restrictions remain. */
  sandboxMode?: import("../tool-system/sandbox/index.js").SandboxMode;
  /** False narrows this turn's policy; true cannot relax an Engine-level prohibition. */
  allowBackgroundShells?: boolean;
  /** Plan-mode snapshot for this queued turn only. */
  planMode?: boolean;
  /** Named behavior profile snapshot for this queued turn only. */
  behaviorMode?: RunBehaviorMode;
  /** Host-authorized hard limits must survive the queued-turn boundary. */
  toolAllowlist?: readonly string[];
  skillAllowlist?: readonly string[];
  /** Host-owned Tasks must remain process-local when run through this queue. */
  ephemeral?: boolean;
  modelTraceSource?: string;
  nativePluginId?: string;
  /** Generic per-run parameters consumed by the active behavior profile. */
  profileParams?: Record<string, unknown>;
  /** Digital human to bind durably to this Work Session. */
  workspaceProfile?: string;
  profileChoice?: EngineRunOptions["profileChoice"];
  permissionCeiling?: EngineRunOptions["permissionCeiling"];
  /** Closed same-project Session catalog available to SendMessageToSession. */
  sessionMessageTargets?: readonly SessionMessageTarget[];
  /** @deprecated Compat alias for `profileParams.runtimeContext`. */
  petRuntimeContext?: string;
  /** @deprecated Compat alias for `profileParams.workspaces`. */
  petWorkspaces?: LegacyPetWorkspaceOption[];
  /** Durable classification used only when the Engine creates the session. */
  kind?: SessionKind;
  /** Connection owner router for permission prompts in this turn. */
  approvalRouter?: ApprovalRouter;
  /** May reject the turn when it reaches the head of the queue. */
  assertCanStart?: () => void;
  /** Why this turn runs; stamped on its top-level `session_started`. */
  trigger?: SessionRunTrigger;
}

export { withRunTrigger };

/** A queued run's own model/effort selection could not be applied; it never ran. */
export class ModelSelectionError extends Error {
  override readonly name = "ModelSelectionError";
}

/** What a queued turn ends with when Stop reaches it before its run. */
const cancelledBeforeRun = () =>
  Object.assign(new Error("cancelled: session aborted before turn ran"), { name: "AbortError" });

interface QueuedTurn {
  editable?: QueuedInputRange & { revision: string; version: number };
  /** Physical run observed for this queue entry, even when a submit id is replayed. */
  runId?: string;
  task: string;
  opts: TurnOpts;
  resolve: (r: EngineResult) => void;
  reject: (e: unknown) => void;
  /** Stable Goal instance for a queued synthetic resume turn. */
  goalResumeId?: string;
  goalStartupRetried?: boolean;
  /** Evaluated only when this entry reaches the head of the queue. */
  guard?: () => boolean;
  onSkipped?: () => void;
}

/**
 * One ChatSession per UI chat tab. Owns a single Engine, an AbortController
 * for the active turn, and a FIFO queue so a fast second send waits for the
 * first turn to finish instead of being silently rejected.
 */
export class ChatSession {
  readonly id: string;
  private currentEngine: Engine;
  /**
   * Per-session approval callbacks and resolver-free metadata indexed by requestId.
   * `readonly` guards the Map reference (preventing reassignment); the
   * contents are mutated by `.set()` / `.delete()` as approvals come and go.
   * The resolver stays process-local; only metadata is eligible for Pet snapshots.
   */
  readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  lastActivityAt = Date.now();
  /** The host's latest trust decision for the project. The next turn follows it. */
  projectTrusted?: boolean;
  /** Attaches the host's callbacks to the Engine that replaced the one holding them. */
  wireEngine?: () => void;
  /** Whether the host still uses the Engine between turns; the Session then stays in memory. */
  engineInUse?: () => boolean;
  private memberTurns = 0;

  /** The lead's live workflow cursor belongs to its Engine. Hold it while
   * an assigned turn is queued, running or waiting for a human. This is not
   * a busy turn: the lead can still accept a new input or be closed. */
  trackMemberTurn(run: Promise<EngineResult>): void {
    this.memberTurns++;
    const settled = () => {
      this.memberTurns--;
      this.lastActivityAt = Date.now();
    };
    void run.then(settled, settled);
  }

  get retainsEngine(): boolean {
    return this.memberTurns > 0 || this.engineInUse?.() === true;
  }

  private queue: QueuedTurn[] = [];
  private boundaryTasks: Array<() => void> = [];
  private active: QueuedTurn | null = null;
  private exclusiveOperation = false;
  private controller: AbortController | null = null;
  private readonly defaultOnStream?: (event: StreamEvent) => void;
  private readonly renewEngine?: (session: ChatSession, stated?: boolean) => void;
  /**
   * Model-pool key requested via requestModelSwitch while a turn was in
   * flight. Applied at the next run boundary (before the next turn starts) so
   * we never swap the model out from under a running LLM client — the bug the
   * session-isolation research flagged. null = nothing pending.
   */
  private pendingModel: { key: string; effort?: string } | null = null;
  /**
   * Set by cancel() so the in-flight turn's abort error resolves as a clean
   * "cancelled" result instead of rejecting (which the RPC layer would surface
   * as a scary red Error in the UI for what was a user-initiated Stop). The
   * onboarding flow cancels + immediately re-runs the same task; without this
   * the cancelled first run popped "Error: Request cancelled".
   */
  private cancelledActive = false;
  /**
   * Sticky flag: the user cancelled (Stop) and has not started a new turn
   * since. cancel() leaves the session idle (active=null), so isBusy() can't
   * distinguish "naturally idle" from "user just stopped me". A background-job
   * completion that lands in this window must NOT auto-resume the session —
   * that would defeat the Stop. Cleared the moment a real turn is enqueued
   * (the user is engaging again) so normal wakeups resume working afterward.
   */
  private cancelledSinceLastTurn = false;
  private readonly stopState?: StopStateStore;
  private stopSaved = true;

  get lastStopSaved() {
    return this.stopSaved;
  }
  private recoverAfterStop = false;
  private cancellationGeneration = 0;
  /** Questions and queued orders of the members this lead works with. They belong to
   * the Session: an Engine can be replaced while a member still waits for an answer. */
  private team = new TeamCoordination();
  private settlePromise: Promise<void> = Promise.resolve();
  private resolveSettled: (() => void) | null = null;

  constructor(opts: ChatSessionOptions) {
    this.id = opts.id;
    this.currentEngine = opts.engine;
    this.defaultOnStream = opts.onStream;
    this.renewEngine = opts.renewEngine;
    this.stopState = opts.stopState;
    this.cancelledSinceLastTurn =
      opts.cancelledSinceLastTurn === true ||
      this.stopState?.readSessionState?.(this.id)?.backgroundStopped === true;
  }

  get engine(): Engine {
    return this.currentEngine;
  }

  /**
   * Swap the Engine between runs without replacing the ChatSession that owns
   * the queue, stream callback, approvals, idle timestamp and id. Queued turns
   * run on the replacement.
   * The expected-owner check makes a stale migration fail closed.
   */
  replaceEngine(expected: Engine, replacement: Engine): void {
    if (this.isBusy()) throw new Error(`Session ${this.id} is running`);
    if (this.currentEngine !== expected) {
      throw new Error(`Session ${this.id} Engine ownership changed during migration`);
    }
    this.currentEngine = replacement;
  }

  private revokeBackgroundPark?: () => void;

  setBackgroundParkFence(revoke: () => void): void {
    this.revokeBackgroundPark = revoke;
  }

  enqueueTurn(task: string, opts: TurnOpts, editable?: QueuedInputRange): Promise<EngineResult> {
    if (opts.configuredModel && this.isBusy())
      return Promise.reject(
        new Error("Session is busy; a configured model selection cannot be queued"),
      );
    this.lastActivityAt = Date.now();
    // Only user input can lift Stop; a background event is not new consent.
    if (!opts.injected && (opts.trigger === "user" || !opts.trigger)) {
      this.revokeBackgroundPark?.();
      this.resumeAfterStop();
    }
    return new Promise((resolve, reject) => {
      this.queue.push({
        ...(editable && { editable: { ...editable, revision: randomUUID(), version: 0 } }),
        task,
        opts: {
          ...opts,
          ...(opts.configuredModel ? { configuredModel: { ...opts.configuredModel } } : {}),
          ...(opts.goalContinuation && { goalContinuation: { ...opts.goalContinuation } }),
          ...(opts.mobileGoalBase && { mobileGoalBase: { ...opts.mobileGoalBase } }),
          ...(opts.turnModel && { turnModel: { ...opts.turnModel } }),
          ...(opts.modelSelection ? { modelSelection: { ...opts.modelSelection } } : {}),
          ...(opts.toolAllowlist !== undefined ? { toolAllowlist: [...opts.toolAllowlist] } : {}),
          ...(opts.skillAllowlist !== undefined
            ? { skillAllowlist: [...opts.skillAllowlist] }
            : {}),
        },
        resolve,
        reject,
      });
      this.pump();
    });
  }

  /** Only the originating dispatch holds this callback. Look up in the
   * waiting queue on every operation, never the active or user turn. */
  teamQueueHandle(contact: () => TurnOpts["teamContact"], edited: (message: string) => void) {
    let revision = randomUUID();
    const turn = () => {
      const key = contact();
      return key && this.queue.find((item) => item.opts.teamContact === key);
    };
    return {
      snapshot: () => {
        const item = turn();
        return item && { message: item.task, revision };
      },
      change: (expected: string, replacement?: string) => {
        const item = turn();
        if (!item || expected !== revision) return false;
        if (replacement === undefined) {
          this.queue.splice(this.queue.indexOf(item), 1);
          item.reject(new TeamWithdrawal("Withdrawn by the team lead."));
        } else {
          item.task = replacement;
          edited(replacement);
          revision = randomUUID();
        }
        return true;
      },
    };
  }

  withdrawQueuedInput(clientMessageId: string) {
    const withdrawn = this.queue.filter((turn) => turn.opts.clientMessageId === clientMessageId);
    this.queue = this.queue.filter((turn) => turn.opts.clientMessageId !== clientMessageId);
    for (const turn of withdrawn)
      turn.reject(Object.assign(Error("Queued input withdrawn"), { name: "AbortError" }));
    return withdrawn.length > 0;
  }

  private editableQueuedTurn(clientMessageId: string) {
    const matches = this.queue.filter((turn) => turn.opts.clientMessageId === clientMessageId);
    return matches.length === 1 && matches[0]?.editable ? matches[0] : undefined;
  }

  queuedInputRevision(clientMessageId: string) {
    return this.editableQueuedTurn(clientMessageId)?.editable?.revision;
  }

  /** Only the authorized user input is editable. The surrounding Host instructions and
   * verified attachments keep their original content and custody. */
  changeQueuedInput(
    clientMessageId: string,
    revision: string,
    replacement?: string,
  ): number | undefined {
    const turn = this.editableQueuedTurn(clientMessageId);
    if (!turn?.editable || turn.editable.revision !== revision) return;
    const version = turn.editable.version + 1;
    if (replacement === undefined) {
      this.queue.splice(this.queue.indexOf(turn), 1);
      turn.reject(
        Object.assign(new Error("Queued input withdrawn before execution"), { name: "AbortError" }),
      );
    } else {
      const { start, end } = turn.editable;
      turn.task = turn.task.slice(0, start) + replacement + turn.task.slice(end);
      turn.opts.displayText = replacement;
      turn.editable = { start, end: start + replacement.length, revision: randomUUID(), version };
    }
    return version;
  }

  /** Preserve the requesting turn's authority for an asynchronous follow-up. */
  captureFollowUpOptions(queuedClientMessageId?: string): TurnOpts {
    const opts = queuedClientMessageId
      ? this.editableQueuedTurn(queuedClientMessageId)?.opts
      : this.active?.opts;
    if (!opts) return {};
    return {
      ...(opts.assertCanStart && { assertCanStart: opts.assertCanStart }),
      cwd: opts.cwd,
      workspaceContext: opts.workspaceContext
        ? {
            ...opts.workspaceContext,
            roots: opts.workspaceContext.roots.map((root) => ({ ...root })),
          }
        : undefined,
      disableGoal: opts.disableGoal,
      permissionMode: opts.permissionMode,
      permissionCeiling: opts.permissionCeiling,
      sandboxMode: opts.sandboxMode,
      allowBackgroundShells: opts.allowBackgroundShells,
      planMode: opts.planMode,
      behaviorMode: opts.behaviorMode,
      toolAllowlist: opts.toolAllowlist ? [...opts.toolAllowlist] : undefined,
      skillAllowlist: opts.skillAllowlist ? [...opts.skillAllowlist] : undefined,
      ephemeral: opts.ephemeral,
      profileParams: opts.profileParams ? { ...opts.profileParams } : undefined,
      workspaceProfile: opts.profileChoice === undefined ? opts.workspaceProfile : undefined,
      sessionMessageTargets: opts.sessionMessageTargets?.map((target) => ({ ...target })),
      kind: opts.kind,
      approvalRouter: opts.approvalRouter,
    };
  }

  /**
   * Run session maintenance (for example context-package summarization) under
   * the same per-session mutex as turns. Existing activity fails fast; turns
   * arriving after the lock is acquired remain queued until maintenance has
   * persisted its final usage/state update.
   */
  async runExclusive<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active || this.exclusiveOperation || this.queue.length > 0) {
      throw new Error("source session is still producing or has queued turns");
    }
    this.lastActivityAt = Date.now();
    this.exclusiveOperation = true;
    this.settlePromise = new Promise<void>((resolve) => {
      this.resolveSettled = resolve;
    });
    this.controller = new AbortController();
    try {
      return await operation(this.controller.signal);
    } finally {
      this.lastActivityAt = Date.now();
      this.resolveSettled?.();
      this.resolveSettled = null;
      this.controller = null;
      this.exclusiveOperation = false;
      this.applyPendingModelSwitchAtRunBoundary();
      this.runBoundaryTasks();
      if (this.queue.length > 0) void this.pump();
    }
  }

  /**
   * True when the user hit Stop and hasn't started a new turn since. The server
   * consults this before auto-waking an idle session on a background-job
   * completion, so a download finishing right after Stop doesn't restart the
   * agent the user just halted.
   */
  isBackgroundStopped(): boolean {
    return (
      this.cancelledSinceLastTurn ||
      this.stopState?.readSessionState?.(this.id)?.backgroundStopped === true
    );
  }

  private resumeAfterStop(): void {
    if (this.isBackgroundStopped()) this.recoverAfterStop = true;
    this.cancelledSinceLastTurn = false;
  }

  wasCancelledSinceLastTurn(): boolean {
    return this.cancelledSinceLastTurn;
  }

  /** Monotonic Stop boundary, including across a subsequent user-started turn. */
  get cancellationEpoch(): number {
    return this.cancellationGeneration;
  }

  /**
   * Abort the in-flight turn and drain queued turns.
   *
   * Relies on `engine.run()` honouring the `AbortSignal`. If `engine.run` were
   * to swallow the abort and resolve successfully, the caller of the in-flight
   * `enqueueTurn` would observe success — not a cancellation. The queued turns
   * are always rejected regardless.
   */
  cancel(reason: "stop" | "shutdown" = "stop"): void {
    this.revokeBackgroundPark?.();
    this.cancellationGeneration += 1;
    this.closeTeam();
    // Mark the in-flight turn as user-cancelled so pump()'s catch resolves it
    // as a clean aborted result rather than rejecting (→ UI Error).
    if (this.active) this.cancelledActive = true;
    // Suppress auto-wakeup until the user engages again (see the field doc).
    this.cancelledSinceLastTurn = true;
    this.controller?.abort();
    // Drain queued turns as cancelled
    for (const turn of this.queue.splice(0)) turn.reject(cancelledBeforeRun());
    this.stopSaved =
      reason === "stop"
        ? recordSessionStop(this.stopState, this.id, true, this.activeRunId)
        : retrySessionStop(this.stopState, this.id, this.stopSaved);
  }

  /** Later turns start afresh. A run still ending keeps the closed one and can add nothing. */
  private closeTeam(): void {
    this.team.close();
    this.team = new TeamCoordination();
  }

  get hostApprovalPolicy(): boolean {
    return this.active?.opts.hostApprovalPolicy === true;
  }

  /** The run now holding the queue, once its first event named it. */
  get activeRunId(): string | undefined {
    return this.active?.runId;
  }

  /** Only the live member run that raised the request may count its outcome. */
  get activeTeamAssignment() {
    return this.active?.opts.teamAssignment;
  }

  /** What a request raised by this run says about it. Only the live run is known. */
  assignmentOf(runId: string | undefined): RequestAssignment | undefined {
    const teamId = runId && runId === this.activeRunId && this.activeTeamAssignment?.teamId;
    return teamId ? { teamId } : undefined;
  }

  /** Check the queue's actual owner, rather than a persisted previous run. */
  matchesActiveTurn(
    clientMessageId: string,
    expectedRunId?: string,
    withdrawInput = false,
  ): boolean {
    if (!this.active) return false;
    const { opts, runId } = this.active;
    // Only withdrawal follows the original input across runs. An ordinary
    // Stop after rebinding still needs to match the exact active run.
    if (!opts.clientMessageId && opts.trigger === "background_wake")
      return (
        opts.backgroundParkOrigin === clientMessageId &&
        (withdrawInput || (expectedRunId !== undefined && expectedRunId === runId))
      );
    return (
      opts.clientMessageId === clientMessageId &&
      (expectedRunId === undefined || runId === expectedRunId)
    );
  }

  /** Stop this exact turn while preserving unrelated queued work. */
  cancelActiveTurn(
    clientMessageId: string,
    expectedRunId?: string,
    withdrawInput = false,
  ): boolean {
    if (!this.matchesActiveTurn(clientMessageId, expectedRunId, withdrawInput)) return false;
    this.revokeBackgroundPark?.();
    this.cancellationGeneration += 1;
    this.closeTeam();
    this.cancelledActive = true;
    this.cancelledSinceLastTurn = true;
    this.controller?.abort();
    this.stopSaved = recordSessionStop(this.stopState, this.id, true, this.activeRunId);
    return true;
  }

  isBusy(): boolean {
    return this.active !== null || this.exclusiveOperation;
  }

  /**
   * Run a transcript write while no turn or maintenance owns the Session: now
   * when idle, else at the next run boundary before a queued turn starts, so
   * it never lands between a tool call and its result. True when it ran now.
   */
  atRunBoundary(task: () => void): boolean {
    if (!this.isBusy()) {
      task();
      return true;
    }
    this.boundaryTasks.push(task);
    return false;
  }

  private runBoundaryTasks(): void {
    for (const task of this.boundaryTasks.splice(0)) {
      try {
        task();
      } catch (error) {
        logger.warn("chat_session.boundary_task_failed", {
          sessionId: this.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Resolves after the active engine.run() has completed its pump finally. */
  get settled(): Promise<void> {
    return this.settlePromise;
  }

  /**
   * Extend the in-flight goal run's turn/budget ceilings (TODO 3.1). Delegates
   * to the engine, which forwards to the active TurnLoop. Returns null when no
   * run is active (or the run has no extendable loop). Mirrors the cancel()
   * mid-run control path.
   */
  extendGoalRun(opts: {
    addTurns?: number;
    addTokenBudget?: number;
    addTimeBudgetMs?: number;
    addStopBlocks?: number;
    operationId?: string;
  }): {
    maxTurns: number;
    tokenBudget?: number;
    timeBudgetMs?: number;
    maxStopBlocks: number;
  } | null {
    return this.engine.extendGoalRun(opts);
  }

  /**
   * Read this session's persisted active goal (state.goalLifecycle), or undefined
   * when none. Cheap — reads only state.json. The host calls this on session
   * load to re-surface the goal block + Cancel button after a reload.
   */
  getGoal(): import("../goal/lifecycle.js").GoalConfig | undefined {
    return this.engine.getGoal(this.id);
  }

  /**
   * Clear this session's persisted active goal (CC /goal clear). Works idle or
   * mid-run. Returns true if a goal was actually cleared.
   */
  clearGoal(expected?: { goalId?: string; revision?: number }): boolean {
    return this.engine.clearGoal(this.id, expected);
  }

  /** Edit or pause/resume this session's persistent goal. */
  updateGoal(patch: {
    objective?: string;
    paused?: boolean;
    pauseReason?: import("../goal/lifecycle.js").GoalPauseReason;
    expectedGoalId?: string;
    expectedRevision?: number;
  }): import("../goal/lifecycle.js").GoalConfig | undefined {
    return this.engine.updateGoal(this.id, patch);
  }

  /** Whether a paused Goal can reuse this run's already Goal-capable prompt/tools. */
  canResumeGoalInPlace(): boolean {
    return this.engine.canResumeGoalInPlace(this.id);
  }

  /**
   * Queue the synthetic turn which actually drives an idle/dormant Goal after
   * Resume. The version guard is checked at queue head, so a later edit/delete
   * cannot leave a stale "resume" turn behind another user turn.
   */
  enqueueGoalResumeTurn(
    goal: GoalConfig,
    opts: Omit<TurnOpts, "goal"> = {},
    task = "<system-reminder>\n用户已恢复持久目标。请读取当前持久目标并继续执行。\n</system-reminder>",
  ): Promise<boolean> {
    this.lastActivityAt = Date.now();
    this.resumeAfterStop();
    return new Promise<boolean>((resolve, reject) => {
      // Resume is level-triggered, not an instruction that should accumulate.
      // While another turn owns the session, pause -> resume can otherwise
      // leave multiple continuation turns for the same Goal instance queued.
      // Supersede only pending entries; an already-active resume is governed by
      // the live TurnLoop control path.
      if (goal.goalId) {
        for (let index = this.queue.length - 1; index >= 0; index--) {
          const pending = this.queue[index];
          if (pending?.goalResumeId !== goal.goalId) continue;
          this.queue.splice(index, 1);
          pending.onSkipped?.();
        }
      }
      this.queue.push({
        task,
        opts: { ...opts, injected: true },
        ...(goal.goalId ? { goalResumeId: goal.goalId } : {}),
        guard: () => {
          const current = this.engine.getGoal(this.id);
          // Edits retain the same user-owned goalId and should update the
          // queued resume, not cancel it. Pause/delete/replacement must skip.
          return current?.paused !== true && isSameGoalInstance(current, goal);
        },
        onSkipped: () => resolve(false),
        // A run that never reached a model turn (e.g. missing workspace
        // authority) did not resume anything; report it as a failure. A user
        // cancellation is not a failed resume.
        resolve: (result) =>
          result.goalContinuationHeld
            ? resolve(false)
            : result.turnCount === 0 &&
                result.reason !== "aborted_streaming" &&
                result.reason !== "aborted_tools"
              ? reject(new Error(result.text || `Goal resume did not start (${result.reason})`))
              : resolve(true),
        reject,
      });
      void this.pump();
    });
  }

  /** The model the next turn will use, also while a requested switch waits for this one. */
  get nextModelKey(): string | undefined {
    return this.pendingModel?.key ?? this.engine.getConfig().llm.modelKey;
  }

  /**
   * Switch this session's active model (per-session, not worker-global).
   * Applies immediately when idle; defers to the next run boundary when a
   * turn is in flight so a hot switch never mutates the model under a
   * running LLM client.
   */
  requestModelSwitch(key: string, effort?: string): ModelEntry {
    if (this.isBusy()) {
      const entry = this.engine.resolveModelEntry(key);
      if (!entry) throw new Error(`Model not found: ${key}`);
      this.pendingModel = { key, ...(effort !== undefined ? { effort } : {}) };
      return entry;
    }
    return this.applyModelSwitch(key, effort);
  }

  /**
   * Model selection carried by one agent/run. An idle session with nothing
   * queued switches now, exactly like requestModelSwitch (errors throw to the
   * caller). Otherwise this run's choice is returned for its own queue entry,
   * so a later request cannot overwrite it and an earlier queued run does not
   * start with it. The separate deferred requestModelSwitch slot is untouched.
   */
  selectRunModel(key: string, effort?: string, stated?: boolean): TurnOpts["modelSelection"] {
    if (!this.isBusy() && this.queue.length === 0) {
      this.applyModelSwitch(key, effort, stated);
      return undefined;
    }
    if (!this.engine.resolveModelEntry(key)) throw new Error(`Model not found: ${key}`);
    return { key, ...(effort !== undefined ? { effort } : {}) };
  }

  /**
   * Apply a queued run's own selection right before it starts. A refused
   * switch changes nothing in the Engine and rejects only that run.
   */
  private applyRunModelSelection(selection: TurnOpts["modelSelection"]): void {
    if (!selection) return;
    try {
      this.engine.switchModel(selection.key, {
        persist: false,
        ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
      });
    } catch (error) {
      throw new ModelSelectionError(error instanceof Error ? error.message : String(error));
    }
    // The model is already switched for this run; a usage-window reset failure
    // must not reject it and leave its selection behind for a later run.
    try {
      this.engine.resetSessionUsage(this.id);
    } catch (error) {
      logger.warn("chat_session.model_usage_reset_failed", {
        sessionId: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Perform the actual model switch for this session: rotate the engine's model
   * and reset the session's cumulative usage on disk — a different model has a
   * different prompt cache, so the old cache-hit stats no longer apply. The
   * renderer zeroes its own cumulative display when it issues the switch (it's
   * renderer-initiated), so no stream event is needed here. Shared by the idle
   * path and the deferred run-boundary path.
   */
  private applyModelSwitch(key: string, effort?: string, stated?: boolean): ModelEntry {
    this.renewEngine?.(this, stated);
    // persist: false — a per-session switch must not become the global boot
    // default (settings.defaults.text); only explicit default-model changes
    // (legacy single-engine path, TUI /model) persist.
    const entry = this.engine.switchModel(key, {
      persist: false,
      ...(effort !== undefined ? { effort } : {}),
    });
    this.engine.resetSessionUsage(this.id);
    return entry;
  }

  /** Apply and clear a deferred switch before another run may start. */
  private applyPendingModelSwitchAtRunBoundary(): void {
    const pending = this.pendingModel;
    this.pendingModel = null;
    if (pending === null) return;
    try {
      this.applyModelSwitch(pending.key, pending.effort);
    } catch {
      // requestModelSwitch already returned when the switch was queued. A
      // run-boundary persistence failure must not become an unhandled pump
      // rejection or prevent the session from settling/continuing.
    }
  }

  queueDepth(): number {
    return this.queue.length;
  }

  private async pump(): Promise<void> {
    if (this.active || this.exclusiveOperation) return;
    let next = this.queue.shift();
    while (next) {
      let allowed: boolean;
      try {
        allowed = next.guard?.() ?? true;
      } catch {
        allowed = false;
      }
      if (allowed) {
        try {
          next.opts.assertCanStart?.();
          const base = next.opts.mobileGoalBase;
          if (base !== undefined) {
            const goal = this.getGoal();
            if (
              base === null
                ? !!goal
                : goal?.goalId !== base.goalId || goal.revision !== base.revision
            )
              throw Error("Goal changed before this mobile input reached the queue head");
          }
          this.renewEngine?.(this, next.opts.projectTrusted);
          this.applyRunModelSelection(next.opts.modelSelection);
          break;
        } catch (error) {
          next.reject(error);
        }
      } else {
        next.onSkipped?.();
      }
      next = this.queue.shift();
    }
    if (!next) return;
    // Scoped cancellation can preserve a previously queued successor. Starting
    // it re-enables its own background wakeups just like a fresh enqueue does.
    if (!next.opts.injected && (next.opts.trigger === "user" || !next.opts.trigger)) {
      this.revokeBackgroundPark?.();
      this.resumeAfterStop();
    }
    this.active = next;
    this.settlePromise = new Promise<void>((resolve) => {
      this.resolveSettled = resolve;
    });
    this.cancelledActive = false;
    this.controller = new AbortController();
    const { signal } = this.controller;
    let recovered: BackgroundResultDelivery | undefined;
    try {
      if (next.opts.admit) {
        try {
          const admitted = await next.opts.admit();
          signal.throwIfAborted();
          next.opts.assertCanStart?.();
          // The Host may have changed trust while admission was pending. An
          // active turn cannot swap Engines, so reject before running on the old one.
          this.renewEngine?.(this, next.opts.projectTrusted);
          this.applyRunModelSelection(admitted.modelSelection);
          next.opts = { ...next.opts, ...admitted };
        } catch (error) {
          next.reject(signal.aborted ? cancelledBeforeRun() : error);
          return;
        }
      }
      const userTurn = !next.opts.injected && (!next.opts.trigger || next.opts.trigger === "user");
      if (this.recoverAfterStop && (userTurn || next.goalResumeId)) {
        this.recoverAfterStop = false;
        recordSessionStop(this.stopState, this.id, false);
        const claim = notificationQueue.claimResults(this.id);
        if (claim) recovered = new BackgroundResultDelivery(claim);
      }
      const onStream = next.opts.onStream ?? this.defaultOnStream;
      // Capture identity per queued run, including automatic background wakeups.
      // A late callback must never borrow the identity of this.active's next run.
      const deferredEcho = next.opts.echoDisplayTextOnStart && needsInputAdmission(next.opts);
      let echoDisplayText =
        next.opts.echoDisplayTextOnStart && !deferredEcho ? next.opts.displayText : undefined;
      let runId: string | undefined;
      let clientMessageId = next.opts.clientMessageId;
      const trigger = next.opts.trigger;
      const stream = (raw: StreamEvent): void => {
        const event = withRunTrigger(raw, trigger);
        if (
          event.type === "session_started" &&
          event.sessionId === this.id &&
          !("agentId" in event && event.agentId !== undefined)
        ) {
          runId = event.runId;
          next.runId = runId;
          clientMessageId = event.clientMessageId;
          // Admission to the queue may precede this input's journal entry by an entire turn.
          if (echoDisplayText && runId && clientMessageId === next.opts.clientMessageId) {
            onStream?.({ type: "session_user_message", text: echoDisplayText, clientMessageId });
            echoDisplayText = undefined;
          }
        }
        onStream?.(
          (runId || clientMessageId) && !("agentId" in event && event.agentId !== undefined)
            ? {
                ...event,
                runId,
                // New queued input owns its submit identity. Other stream
                // events retain this run's envelope, including legacy peers.
                clientMessageId:
                  event.type === "steer_injected" && event.sessionId === this.id
                    ? event.clientMessageId
                    : clientMessageId,
              }
            : event,
        );
      };
      // Require every queued option to be accounted for. Stream callbacks and
      // trigger metadata are handled above; all other TurnOpts reach Engine.run.
      const runOptions = {
        configuredModel: next.opts.configuredModel,
        registeredRunTools: next.opts.registeredRunTools,
        cwd: next.opts.cwd,
        workspaceContext: next.opts.workspaceContext,
        captureSessionV2Creation: next.opts.captureSessionV2Creation,
        sessionInputToken: next.opts.sessionInputToken,
        sessionId: this.id,
        displayText: next.opts.displayText,
        ...(deferredEcho && { echoOnAdmission: true }),
        signal,
        onStream: (event: StreamEvent) => {
          if (event.type !== "turn_complete") recovered?.observe(event);
          stream(event);
        },
        ...(recovered && { recoveredResults: { ids: recovered.ids, message: recovered.message } }),
        backgroundDelivery: recovered ?? next.opts.backgroundDelivery,
        onSteerReady: next.opts.onSteerReady,
        goal: next.opts.goal,
        mobileGoalBase: next.opts.mobileGoalBase,
        goalContinuation: next.opts.goalContinuation,
        disableGoal: next.opts.disableGoal,
        injected: next.opts.injected,
        clientMessageId: next.opts.clientMessageId,
        prepareBackgroundPark: next.opts.prepareBackgroundPark,
        backgroundParkOrigin: next.opts.backgroundParkOrigin,
        operationBatchToken: next.opts.operationBatchToken,
        sessionBrief: next.opts.sessionBrief,
        sessionMessagePlan: next.opts.sessionMessagePlan,
        sessionMessageTeamId: next.opts.sessionMessageTeamId,
        teamWake: next.opts.teamWake,
        teamAssignment: next.opts.teamAssignment ? true : undefined,
        teamContact: next.opts.teamContact,
        teamCoordination: this.team,
        sessionMessageOrigin: next.opts.sessionMessageOrigin,
        archiveBeforeCurrentTurn: next.opts.archiveBeforeCurrentTurn,
        onContextArchived: next.opts.onContextArchived,
        attachments: next.opts.attachments,
        permissionMode: next.opts.permissionMode,
        continues: next.opts.continues,
        sandboxMode: next.opts.sandboxMode,
        allowBackgroundShells: next.opts.allowBackgroundShells,
        planMode: next.opts.planMode,
        behaviorMode: next.opts.behaviorMode,
        toolAllowlist: next.opts.toolAllowlist,
        skillAllowlist: next.opts.skillAllowlist,
        ephemeral: next.opts.ephemeral,
        modelTraceSource: next.opts.modelTraceSource,
        nativePluginId: next.opts.nativePluginId,
        profileParams: next.opts.profileParams,
        workspaceProfile: next.opts.workspaceProfile,
        profileChoice: next.opts.profileChoice,
        permissionCeiling: next.opts.permissionCeiling,
        sessionMessageTargets: next.opts.sessionMessageTargets,
        petRuntimeContext: next.opts.petRuntimeContext,
        petWorkspaces: next.opts.petWorkspaces,
        kind: next.opts.kind,
        approvalRouter: next.opts.approvalRouter,
        trigger: next.opts.trigger,
      } satisfies EngineRunOptions &
        Record<
          keyof Omit<
            TurnOpts,
            | "onStream"
            | "echoDisplayTextOnStart"
            | "hostApprovalPolicy"
            | "assertCanStart"
            | "admit"
            | "projectTrusted"
            | "modelSelection"
            | "turnModel"
          >,
          unknown
        >;
      const ownerEngine = this.engine;
      const stopEpoch = this.cancellationEpoch;
      const result = next.opts.turnModel
        ? await runWithTurnModel(ownerEngine, next.task, runOptions, next.opts.turnModel)
        : await ownerEngine.run(next.task, runOptions);
      this.lastActivityAt = Date.now();
      if (result.turnCount > 0 && result.reason === "completed") recovered?.accept();
      const retryGoalId = result.goalContinuationHeld?.retryGoalId;
      const resumeId = next.goalResumeId;
      if (
        retryGoalId &&
        !next.goalStartupRetried &&
        next.opts.injected &&
        !next.opts.clientMessageId &&
        !next.opts.goal &&
        !next.opts.goalContinuation &&
        (!resumeId || !this.queue.some((queued) => queued.goalResumeId === resumeId))
      ) {
        const original = next;
        const guard = () => {
          const goal = this.engine.getGoal(this.id);
          return (
            this.engine === ownerEngine &&
            this.cancellationEpoch === stopEpoch &&
            !this.cancelledSinceLastTurn &&
            goal?.goalId === retryGoalId &&
            goal.paused !== true &&
            !this.engine.isGoalContinuationBlocked?.(this.id) &&
            (original.guard?.() ?? true)
          );
        };
        // Keep the original delivery promise/claim until the fresh attempt has
        // settled. Never re-enter the explicit Resume API: it would clear Stop.
        // One budget follows the queue entry, including edits on both attempts.
        this.queue.push({
          ...original,
          goalStartupRetried: true,
          guard,
          onSkipped: () => original.resolve(result),
        });
      } else next.resolve(result);
    } catch (err) {
      // A user-initiated cancel (Stop, or the onboarding cancel+rerun flow)
      // aborts the in-flight run. That's not a failure — resolve it as a clean
      // aborted result so the RPC layer doesn't surface "Error: Request
      // cancelled" in the UI. Only abort errors on a cancelled turn are
      // swallowed this way; a genuine error still rejects.
      if (this.cancelledActive && (isAbortError(err) || this.controller?.signal.aborted)) {
        next.resolve({
          text: "",
          reason: "aborted_streaming",
          sessionId: this.id,
          turnCount: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        });
      } else {
        next.reject(err);
      }
    } finally {
      recovered?.finish();
      this.stopSaved = retrySessionStop(this.stopState, this.id, this.stopSaved);
      // close() must never be held hostage by run-boundary cleanup. Resolve
      // before model switching or any other operation that may throw.
      this.resolveSettled?.();
      this.resolveSettled = null;
      this.active = null;
      this.controller = null;
      this.cancelledActive = false;
      // Run boundary: apply any model switch that was deferred because it was
      // requested mid-run. Done here (not in pump) so it still applies when
      // no further turn is queued.
      this.applyPendingModelSwitchAtRunBoundary();
      this.runBoundaryTasks();
      // Drain the next turn even if deferred model switching failed.
      if (this.queue.length > 0) {
        // Let the just-settled turn's resolve/reject handlers publish their
        // terminal lifecycle before a queued turn can synchronously emit its
        // session_started event. This preserves external QueryGuard ordering.
        queueMicrotask(() => void this.pump());
      }
    }
  }
}
