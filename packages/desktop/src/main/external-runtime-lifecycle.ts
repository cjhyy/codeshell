import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertDesktopSessionId } from "./session-validation.js";
import {
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
  externalTargetChanged,
} from "../shared/external-runtime-rpc.js";
import { deliverRunningGoalReply, runTurnExclusive } from "./external-runtime-turn.js";
import {
  queueExternalRuntimeTurn,
  type QueuedSubmissionReplay,
} from "./external-runtime-turn-queue.js";
import { captureExternalRuntimeToolTurn } from "./external-runtime-tool-context.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import { delegatedWorkGeneration, stopDelegatedWork } from "./external-runtime-delegated-work.js";
import { goalReplyKey } from "../shared/goal-questions.js";
import { goalReplyQuestionDigest } from "./external-runtime-goal-attention.js";
import { externalApprovalCapture } from "./external-runtime-approval-turn.js";
import type { ExternalRuntimeSessionView } from "./external-runtime-control.js";
import { ExternalRuntimeViews, observedLifecycle } from "./external-runtime-views.js";
/**
 * Desktop wiring for external Agent Runtimes (Codex / Claude Code).
 *
 * Desktop main is the composition root the design calls for (§7.4): it is the only
 * layer that knows the window that owns a session, whether the project is trusted,
 * and which feature flags are on. Everything security-relevant is resolved HERE
 * and passed down explicitly — the layers below deliberately refuse to default it.
 *
 * Two host-side obligations that only Desktop can meet:
 *
 *  1. **Owner claim.** `Panel.invoke` refuses to broadcast, so a session with no
 *     owning renderer window cannot invoke a Panel App tool at all. An external
 *     runtime's turns never pass through `agent/run`, so nothing claims an owner
 *     implicitly — this service claims it explicitly (§9.3.2).
 *  2. **Trust.** `permissions` is the first `DANGEROUS_PROJECT_FIELD`; an
 *     untrusted project's rules must be stripped. Desktop owns the trust store,
 *     so it resolves the real value rather than letting a default decide.
 */
import {
  createExternalRuntimeToolSurface,
  externalConfiguredMcpOptions,
  externalToolHostContext,
  externalRuntimePermissionPolicy,
} from "./external-runtime-tool-profile.js";
import { ExternalRuntimeToolPresets } from "./external-runtime-tool-presets.js";
import {
  externalAskUser,
  externalRuntimeApprovalOptions,
  prepareExternalRuntimeApprovals,
} from "./external-runtime-native-approvals.js";
import {
  submissionHooks,
  type ExternalRuntimeSubmissionHooks,
} from "./external-runtime-main-callbacks.js";
import {
  ExternalRuntimeSteerRejected,
  runtimeUsageAccounting,
  startExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { ExternalRuntimeSession } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  SessionManager,
  sessionsRoot,
  type StreamEvent,
  type TerminalReason,
} from "@cjhyy/code-shell-core";
import { isFeatureEnabled, type ToolVisibilityInputs } from "@cjhyy/code-shell-core/extension";
import {
  canonicalKey,
  needsIndependentOutput,
  BackgroundContinuationController,
  type BackgroundResultDelivery,
} from "@cjhyy/code-shell-core/internal";
import {
  ExternalRuntimeAuthorities,
  type ExternalRuntimeAuthority,
} from "./external-runtime-authority.js";
import { dlog } from "./desktop-logger.js";
import {
  scheduleBackgroundWake,
  type BackgroundWakeResult,
} from "./external-runtime-background-wake.js";
import { logBackgroundWakeSkip } from "./external-runtime-background-wake-reason.js";
import {
  assertLocalRuntimeSelection,
  connectExternalRuntimeProvider,
  createRuntimeLaunchResolver,
  needsRuntimeLaunchRenewal,
  prepareExternalRuntimeProvider,
} from "./external-runtime-launch.js";
import {
  bindExternalRuntimeOutput,
  ColdSessionOutput,
  ExternalRuntimeSessionRecorder,
  externalRecoverySessionIdentity,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import {
  assertCurrentAcpBinding,
  establishAcpBinding,
  persistConfirmedRuntimeBinding,
} from "./external-runtime-binding-commit.js";
import {
  bindingTarget,
  bindingUnavailable,
  resolveRuntimeBinding,
} from "./external-runtime-binding-identity.js";
import {
  resolveExternalRuntimeContinuation,
  type RecoveredExternalRuntimeContinuation,
} from "./external-runtime-continuation.js";
import {
  normalizeExternalSubmission,
  readRuntimeSubmission,
} from "./external-runtime-submission.js";
import { externalInputDigest, runningGoalReplyDigest } from "./external-runtime-receipt.js";
import {
  ExternalRuntimeGoals,
  type ExternalGoalExtension,
  type ExternalGoalUpdate,
} from "./external-runtime-goals.js";
import {
  externalRuntimeConfigurationKey,
  externalRuntimeRoutingKey,
} from "./external-runtime-configuration-key.js";
import {
  type ExternalRuntimeOperationRun,
  EXTERNAL_UNVERIFIED_WRITE_NOTICE,
} from "./external-runtime-operations.js";
import { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
import { EXTERNAL_GOAL_TOOL_CATALOG, runExternalGoalTool } from "./external-runtime-goal-tools.js";
import {
  bindExternalRuntimeProfileWithBasis,
  externalRuntimeProfileInstructions,
  liveExternalRuntimeProfileCurrent,
  externalRuntimeProfileTarget,
  persistedExternalRuntimeProfile,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
import { requestedProfileChoice } from "./external-runtime-profile-choice.js";
import type { ExternalRuntimeLifecycleDeps } from "./external-runtime-service-deps.js";
import type { ExternalNativeRuntimePolicy } from "../shared/external-runtime-native-policy.js";
import {
  externalRuntimeModelKeyFromProvider,
  localExternalRuntimeModelKey,
} from "../shared/external-runtime-models.js";
import { composeExternalRuntimeInstructions } from "./external-runtime-instructions.js";
import { ExternalRuntimeWorkspaceGate } from "./external-runtime-workspace-gate.js";
import { assertExternalSubmission, ExternalRunEnvelope } from "./external-runtime-run-envelope.js";

export type {
  ExternalRuntimeBackgroundWorkDelivery,
  ExternalRuntimeServiceDeps,
} from "./external-runtime-service-deps.js";

/**
 * `code` of the refusal to change a runtime's model/permission/instructions
 * while its run is open. Callers branch on this, never on the message text.
 */
export const EXTERNAL_RUNTIME_CONFIGURATION_LOCKED = "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED";
export { EXTERNAL_RUNTIME_TARGET_CHANGED, EXTERNAL_RUNTIME_SUBMISSION_STOPPED };

export type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";

import { SessionCreationConflict } from "./desktop-host/session-creation.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";
export type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";

/**
 * Owns the live external-runtime sessions for this Desktop process.
 *
 * One session per business session id; starting a second for the same id closes
 * the first, because two runtimes writing the same session would interleave turns.
 */
export class ExternalRuntimeLifecycle {
  private readonly sessions = new Map<string, ExternalRuntimeLiveSession>();
  private readonly submissionTargets = new WeakMap<ExternalRuntimeSession, string>();

  submissionTarget(session: ExternalRuntimeSession): string | undefined {
    return this.submissionTargets.get(session);
  }
  /** Serializes start/stop for one business id, including concurrent IPC calls. */
  private readonly lifecycleTails = new Map<string, Promise<void>>();
  private readonly admissionTails = new Map<string, Promise<void>>();
  /** Refuse starts carrying a cwd captured while a workspace mutation is pending. */
  private readonly workspaceMutations = new ExternalRuntimeWorkspaceGate();
  /** At most one notification-drain continuation may be scheduled per Session. */
  private readonly backgroundWakeups = new Set<string>();
  /** User Stop belongs to the business Session, including physical runtime replacements. */
  private readonly backgroundWakePaused = new Set<string>();
  private readonly recoveryContinuations = new Map<string, RecoveredExternalRuntimeContinuation>();
  /** Keep business-session custody while its physical runtime is being replaced. */
  private readonly retainedBackgroundOwners = new Map<
    string,
    { ownerWebContentsId?: number; cwd: string; authority: ExternalRuntimeAuthority }
  >();
  /** Fences starts already awaiting executable/environment preparation at revocation. */
  private readonly authorities: ExternalRuntimeAuthorities;
  private backgroundWorkUnsubscribe?: () => void;
  private readonly prepareRuntimeLaunch: ReturnType<typeof createRuntimeLaunchResolver>;
  private readonly goals: ExternalRuntimeGoals;
  private readonly toolPresets: ExternalRuntimeToolPresets;
  private readonly goalEventScopes = new Map<string, (event: StreamEvent) => void>();
  private readonly views = new ExternalRuntimeViews((sessionId) => ({
    entry: this.sessions.get(sessionId),
    retained: this.retainedBackgroundOwners.get(sessionId),
  }));
  private runtimeEpochs = 0;

  constructor(
    private readonly deps: ExternalRuntimeLifecycleDeps,
    private readonly nativePolicy: ExternalNativeRuntimePolicy,
  ) {
    this.toolPresets = new ExternalRuntimeToolPresets(
      deps.immediateDelegation,
      deps.mimiSessionsRead,
    );
    this.authorities = new ExternalRuntimeAuthorities(deps.readMainAuthority);
    this.goals = new ExternalRuntimeGoals((sessionId, event) => {
      this.views.refreshGoal(sessionId, () => this.goals.get(sessionId));
      const owned = this.goalEventScopes.get(sessionId);
      if (owned) owned(event);
      else this.emitSafely(sessionId, event);
    });
    this.prepareRuntimeLaunch = deps.prepareRuntimeLaunch ?? createRuntimeLaunchResolver();
    this.backgroundWorkUnsubscribe = deps.backgroundWork?.subscribe((sessionId, event) => {
      if (!this.sessions.has(sessionId)) return;
      // Completion/progress is observational and belongs to the async job, not
      // the provider turn that happens to be active when it arrives.
      this.emitSafely(sessionId, event);
      if (event.type === "background_agent_completed") {
        this.maybeWakeForBackgroundWork(sessionId);
      }
    });
  }

  /** Bind only this synchronous Goal operation's output, never a later control action. */
  private withGoalOutput<T>(
    sessionId: string,
    publish: (event: StreamEvent) => void,
    operation: () => T,
  ): T {
    const previous = this.goalEventScopes.get(sessionId);
    this.goalEventScopes.set(sessionId, publish);
    try {
      return operation();
    } finally {
      if (previous) this.goalEventScopes.set(sessionId, previous);
      else this.goalEventScopes.delete(sessionId);
    }
  }

  /** Serializable per-session state for Main's mirror; see `external-runtime-control.ts`. */
  subscribeViews(
    listener: (sessionId: string, view: ExternalRuntimeSessionView | undefined) => void,
  ): () => void {
    return this.views.subscribe(listener);
  }

  /** Whether the product currently permits an external runtime at all. */
  isEnabled(): boolean {
    return isFeatureEnabled(this.deps.featureFlags(), "external_agent_runtime");
  }

  /** Whether CodeShell tools may be exposed to it. Separate flag, on purpose. */
  areHostToolsEnabled(): boolean {
    return isFeatureEnabled(this.deps.featureFlags(), "external_host_tools");
  }

  /** The current view of one Session, as published to subscribers. */
  view(sessionId: string): ExternalRuntimeSessionView | undefined {
    return this.views.view(sessionId);
  }

  workGeneration(sessionId: string, clientMessageId: string, runId?: string) {
    return delegatedWorkGeneration(this.sessions.get(sessionId), clientMessageId, runId, (entry) =>
      this.authorityStillCurrent(entry.cwd, entry.authority),
    );
  }

  async controlDelegatedWork(
    sessionId: string,
    clientMessageId: string,
    expected: { runtimeEpoch: number; runId: string },
    action: "append" | "cancel",
    inputId: string,
    text: string,
  ) {
    const generation = this.workGeneration(sessionId, clientMessageId, expected.runId);
    if (!generation || generation.runtimeEpoch !== expected.runtimeEpoch) return false;
    const entry = this.sessions.get(sessionId)!;
    if (action === "cancel")
      return stopDelegatedWork(entry, () =>
        this.interruptCurrent(sessionId, undefined, expected, true, true),
      );
    const admitted = Promise.withResolvers<boolean>();
    const input = { text, displayText: text, clientMessageId: inputId };
    assertExternalSubmission(input);
    const work = this.submit(
      sessionId,
      () => {
        if (
          this.sessions.get(sessionId) !== entry ||
          !this.authorityStillCurrent(entry.cwd, entry.authority)
        )
          throw Error("The original external runtime was revoked");
        return input;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      () => admitted.resolve(true),
    );
    void work.catch((error) => {
      admitted.reject(error);
      dlog("external-runtime", "delegated.followup.failed", {
        sessionId,
        inputId,
        error: String(error),
      });
    });
    return admitted.promise;
  }

  /** Allocation alone is not live work; task projections need the authoritative turn state. */
  private isSessionRunning(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return (
      !!entry?.lifecycle.active && (entry.lifecycle.turnActive || entry.lifecycle.goalRunActive)
    );
  }

  /** `required`: the settings the Host decided now; a runtime started with others is replaced. */
  canResumeGoal(
    sessionId: string,
    callerWebContentsId?: number,
    required?: { modelKey: string; permissionMode: string },
  ): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    return (
      !!entry &&
      entry.lifecycle.active &&
      !entry.lifecycle.faulted &&
      entry.goalToolsAvailable &&
      (!required ||
        (entry.modelKey === required.modelKey &&
          (entry.continuationConfiguration.permissionMode ?? "default") ===
            required.permissionMode))
    );
  }

  getGoal(sessionId: string, callerWebContentsId?: number) {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.goals.get(sessionId);
  }

  async updateGoal(sessionId: string, patch: ExternalGoalUpdate, callerWebContentsId?: number) {
    this.deps.captureHistoryWrite(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (patch.paused === false && !this.canResumeGoal(sessionId, callerWebContentsId)) {
      throw new Error("Resume requires the owning external runtime to be started first");
    }
    const previousRun = this.goals.running(sessionId);
    const result = this.goals.update(sessionId, patch);
    if (!result.updated) return result;
    if (previousRun && entry?.lifecycle.turnActive) {
      try {
        await this.interruptGoalTurn(sessionId, previousRun);
      } catch (error) {
        entry.lifecycle.faulted = true;
        if (!result.paused) {
          this.goals.update(sessionId, {
            paused: true,
            expectedGoalId: result.goalId!,
            expectedRevision: result.revision!,
          });
        }
        throw new Error("The external runtime could not stop; the goal remains paused for retry", {
          cause: error,
        });
      }
    }
    if (!result.paused && (patch.paused === false || previousRun) && entry) {
      const expected = { goalId: result.goalId!, revision: result.revision! };
      void this.send(
        sessionId,
        { text: "继续执行已保存的目标。", injected: true },
        callerWebContentsId,
        expected,
      ).catch((error) => {
        this.goals.update(
          sessionId,
          {
            paused: true,
            expectedGoalId: expected.goalId,
            expectedRevision: expected.revision,
          },
          "start_failed",
        );
        dlog("external-runtime", "goal.resume_failed", { sessionId, error: String(error) });
      });
    }
    return result;
  }

  deleteGoal(
    sessionId: string,
    expected?: { expectedGoalId?: string; expectedRevision?: number },
    callerWebContentsId?: number,
  ) {
    this.deps.captureHistoryWrite(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const run = this.goals.running(sessionId);
    const result = this.goals.delete(sessionId, expected);
    if (result.cleared && run) {
      void this.interruptGoalTurn(sessionId, run).catch((error) => {
        const entry = this.sessions.get(sessionId);
        if (entry) entry.lifecycle.faulted = true;
        dlog("external-runtime", "goal.interrupt_failed", { sessionId, error: String(error) });
      });
    }
    return result;
  }

  extendGoal(sessionId: string, extension: ExternalGoalExtension, callerWebContentsId?: number) {
    this.deps.captureHistoryWrite(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    return this.goals.extend(sessionId, extension);
  }

  /**
   * Whether an existing runtime can accept a turn with this route as-is.
   * Developer instructions are intentionally excluded: a Panel submission that
   * carries no instruction snapshot must reuse the live session rather than
   * restart it and discard richer instructions supplied by the chat renderer.
   */
  isCompatible(request: ExternalRuntimeStartRequest): boolean {
    if (this.ownerClosed(request)) return false;
    const ownerId = request.ownerWebContentsId;
    this.assertOwner(request.sessionId, ownerId);
    const entry = this.sessions.get(request.sessionId);
    return (
      entry !== undefined &&
      !entry.lifecycle.faulted &&
      !needsRuntimeLaunchRenewal(entry.admission) &&
      this.runtimeAdmissionCurrent(entry) &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.routingKey === this.routingKey(request) &&
      liveExternalRuntimeProfileCurrent(entry, request)
    );
  }

  private async authorizeStart(startAuthority: string | undefined): Promise<void> {
    if (startAuthority !== undefined) await this.deps.mainCallbacks!.authorizeStart(startAuthority);
  }

  private hasLocalStartAuthority(request: ExternalRuntimeStartRequest): boolean {
    return this.deps.isLocalRuntimeOwner
      ? request.startAuthority !== undefined && this.deps.isLocalRuntimeOwner(request)
      : request.startAuthority === undefined;
  }

  private ownerClosed(request: ExternalRuntimeStartRequest): boolean {
    const id = request.ownerWebContentsId;
    return id !== undefined && this.deps.ownerAlive?.(id) === false;
  }

  private assertOwner(sessionId: string, callerWebContentsId?: number): void {
    if (callerWebContentsId === undefined) return; // trusted main-process caller
    const entry = this.sessions.get(sessionId) ?? this.retainedBackgroundOwners.get(sessionId);
    // An existing ownerless session was created by trusted main-process code;
    // renderer IPC must not claim it merely because its owner field is absent.
    if (entry && entry.ownerWebContentsId !== callerWebContentsId) {
      throw new Error(`external runtime session is owned by another window: ${sessionId}`);
    }
  }

  private enqueueLifecycle<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTails.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.lifecycleTails.get(sessionId) === tail) this.lifecycleTails.delete(sessionId);
    });
    return result;
  }

  /** Serialize durable admission across producers and physical runtime replacements. */
  private acquireSubmission(sessionId: string): (() => void) | Promise<() => void> {
    const previous = this.admissionTails.get(sessionId);
    const slot = Promise.withResolvers<void>();
    this.admissionTails.set(sessionId, slot.promise);
    const release = () => {
      if (this.admissionTails.get(sessionId) === slot.promise)
        this.admissionTails.delete(sessionId);
      slot.resolve();
    };
    return previous ? previous.then(() => release) : release;
  }

  private async enqueueRuntimeStart(
    sessionId: string,
    operation: () => Promise<ExternalRuntimeSession>,
  ): Promise<ExternalRuntimeSession> {
    this.workspaceMutations.assertAvailable(sessionId);
    return this.enqueueLifecycle(sessionId, operation);
  }

  /** One long-lived producer for cold Session output (see ColdSessionOutput). */
  private readonly coldOutput = new ColdSessionOutput();

  private emitSafely(sessionId: string, event: StreamEvent): void {
    if (needsIndependentOutput(event)) {
      const entry = this.sessions.get(sessionId);
      try {
        entry?.flushOutput();
        // Cold Goal edits are synchronous, already authorized by Main, and do
        // not allocate a CLI or borrow a prior runtime's asynchronous identity.
        event = entry
          ? entry.recorder.recordIndependentOutput(event)
          : this.coldOutput.publish(sessionId, event);
      } catch (error) {
        // Never publish an unjournaled visible event or attach a late source
        // to a replacement Session. The existing failure path retains its fence.
        if (!entry) throw error;
        entry.outputFailure("independent_output", error, { afterTerminal: "ignore" });
        return;
      }
    }
    let queuedAtTerminal: number | undefined;
    if (event.type === "turn_complete") {
      const entry = this.sessions.get(sessionId);
      if (entry) {
        queuedAtTerminal = this.queuedTurns(entry);
        entry.queuedAtTerminal = queuedAtTerminal;
      }
    }
    // Main's mirror sees run/queue changes before any listener reacts to the event.
    this.views.publish(sessionId);
    try {
      this.deps.emit(sessionId, event, queuedAtTerminal);
    } catch (error) {
      dlog("external-runtime", "event.emit_failed", {
        sessionId,
        eventType: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Running background work will wake the Session, and no result is queued yet. */
  private awaitsBackground(sessionId: string): boolean {
    const work = this.deps.backgroundWork;
    return work?.hasRunning(sessionId) === true && !work.hasPending(sessionId);
  }

  private notifySessionStateSafely(
    sessionId: string,
    active: boolean,
    ownerWebContentsId?: number,
  ): void {
    this.views.publish(sessionId);
    try {
      this.deps.sessionStateChanged?.(sessionId, active, ownerWebContentsId);
    } catch (error) {
      dlog("external-runtime", "session_state.emit_failed", {
        sessionId,
        active,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private readonly routingKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeRoutingKey(request, this.areHostToolsEnabled());
  private readonly configurationKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeConfigurationKey(request, this.areHostToolsEnabled());

  private submissionConfiguration(
    request: ExternalRuntimeStartRequest,
    authority: ExternalRuntimeAuthority,
    profile: string | undefined,
    admissionRevision?: string,
  ): string {
    return JSON.stringify([
      this.configurationKey({ ...request, ownerWebContentsId: undefined }),
      admissionRevision,
      profile,
      authority.projectBinding?.projectId,
      authority.projectBinding?.mainRootId,
    ]);
  }

  private runtimeAdmissionCurrent(entry: Pick<ExternalRuntimeLiveSession, "admission">): boolean {
    try {
      entry.admission?.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  private authorityStillCurrent(cwd: string, authority: ExternalRuntimeAuthority): boolean {
    try {
      return (
        this.authorities.capture({ cwd, ...authority }, this.areHostToolsEnabled()).key ===
        authority.key
      );
    } catch {
      return false;
    }
  }

  /** Always attempt both registry and approval cleanup; return the first failure. */
  private async releaseHostSession(
    sessionId: string,
    preserveBackgroundWork = false,
  ): Promise<unknown> {
    let firstError: unknown;
    try {
      await this.deps.releaseSession(sessionId);
    } catch (error) {
      firstError = error;
    }
    try {
      this.deps.cancelApprovals?.(sessionId);
    } catch (error) {
      firstError ??= error;
    }
    if (!preserveBackgroundWork) {
      this.retainedBackgroundOwners.delete(sessionId);
      this.views.publish(sessionId);
      this.backgroundWakePaused.delete(sessionId);
      this.recoveryContinuations.delete(sessionId);
      try {
        this.deps.backgroundWork?.dropSession(sessionId);
      } catch (error) {
        firstError ??= error;
      }
    }
    return firstError;
  }

  /**
   * Queue one synthetic continuation after the current provider turn. The queue
   * is claimed only after that turn settles, so stopping/replacing the Session
   * while a job is running does not consume a result nobody can receive.
   */
  private maybeWakeForBackgroundWork(sessionId: string): void {
    void scheduleBackgroundWake(sessionId, this.backgroundWakeups, {
      hasPending: () => this.deps.backgroundWork?.hasPending(sessionId) ?? false,
      canWake: () => this.backgroundContinuation(sessionId)?.canContinue() ?? false,
      currentOwner: () => this.sessions.get(sessionId),
      wake: () => this.wakeForBackgroundWork(sessionId),
      onSkip: () => {
        const entry = this.sessions.get(sessionId);
        logBackgroundWakeSkip(
          sessionId,
          entry,
          this.backgroundWakePaused.has(sessionId),
          () => (entry ? this.authorityStillCurrent(entry.cwd, entry.authority) : false),
          this.goals,
        );
      },
    });
  }

  private backgroundContinuation(sessionId: string, automatic = true) {
    const entry = this.sessions.get(sessionId);
    if (!entry || !this.deps.backgroundWork) return undefined;
    const generation = entry.lifecycle.interruptGeneration;
    return new BackgroundContinuationController(this.deps.backgroundWork, sessionId, {
      isCurrent: () =>
        this.sessions.get(sessionId) === entry &&
        entry.lifecycle.active &&
        !entry.lifecycle.faulted &&
        generation === entry.lifecycle.interruptGeneration,
      isStopped: () => this.backgroundWakePaused.has(sessionId),
      isEligible: () =>
        this.authorityStillCurrent(entry.cwd, entry.authority) &&
        (!automatic ||
          (!this.goals.read(sessionId)?.paused && !this.goals.isWaitingForUser(sessionId))),
    });
  }

  private async wakeForBackgroundWork(sessionId: string): Promise<BackgroundWakeResult> {
    const entry = this.sessions.get(sessionId);
    const continuation = this.backgroundContinuation(sessionId);
    if (!entry || !continuation) return "skipped";
    // A completion can arrive before the launching turn reaches its terminal
    // callback, and user input can queue behind it. Claim and recheck Goal
    // pause/question state only in the serialized slot that actually runs: a
    // user turn ahead of this one consumes the results itself, and a refusal
    // leaves them queued for the next resume.
    let delivery: BackgroundResultDelivery | undefined;
    let emptySlot = false;
    try {
      await this.submit(
        sessionId,
        () => {
          emptySlot = !this.deps.backgroundWork?.hasPending(sessionId);
          delivery = continuation.claim();
          return delivery
            ? { text: `<system-reminder>\n${delivery.message}\n</system-reminder>`, injected: true }
            : undefined;
        },
        undefined,
        undefined,
        undefined,
        () => delivery,
      ).catch((error) => {
        if (this.sessions.get(sessionId) === entry) throw error;
      });
      // An empty slot can race a new completion before the scheduler releases
      // its in-flight marker. Recheck that case; only a restored failed attempt
      // must wait for a later trigger instead of immediately retrying itself.
      return delivery
        ? delivery.wasAccepted
          ? "accepted"
          : "unaccepted"
        : emptySlot
          ? "skipped"
          : "unaccepted";
    } finally {
      delivery?.finish();
    }
  }

  /**
   * Start (or restart) an external-runtime session.
   *
   * Refuses when the feature flag is off rather than silently falling back to the
   * native Engine: a caller that asked for Codex and got the native engine without
   * being told would be debugging the wrong thing.
   */
  start(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.startExclusive(request));
  }

  /**
   * Reuse an already-compatible runtime, otherwise replace it.
   *
   * Main-originated Panel submissions and renderer-originated chat sends do not
   * share an in-memory start cache. This method makes their common boundary
   * idempotent so the second caller cannot accidentally restart a live Codex
   * thread before sending its turn.
   */
  ensure(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.ensureExclusive(request));
  }

  /** A remote continuation cannot discard policy/instructions owned by the live Desktop runtime. */
  ensureContinuation(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () =>
      this.ensureContinuationExclusive(request),
    );
  }

  private ensureContinuationExclusive(request: ExternalRuntimeStartRequest) {
    const entry = this.sessions.get(request.sessionId);
    const continuation = this.continuationRequest(request);
    if (
      entry?.recorder.hasOpenRun &&
      (entry.configurationKey !== this.configurationKey(continuation) ||
        entry.profileKey !== requestedExternalRuntimeProfile(continuation))
    )
      throw Object.assign(
        new Error("Stop the running task before changing its runtime configuration"),
        { code: EXTERNAL_RUNTIME_CONFIGURATION_LOCKED },
      );
    return this.ensureExclusive(continuation, true);
  }

  private continuationRequest(
    request: ExternalRuntimeStartRequest,
    receipt = false,
  ): ExternalRuntimeStartRequest {
    return resolveExternalRuntimeContinuation(
      request,
      this.sessions.get(request.sessionId)?.continuationConfiguration,
      this.recoveryContinuations.get(request.sessionId),
      receipt,
    );
  }

  /** Main's idempotent delivery can be acknowledged without starting a provider. */
  async lookupSubmission(
    request: ExternalRuntimeStartRequest,
    input: DesktopExternalRuntimeTurnInput,
    expectedGoal?: { goalId: string; revision: number },
  ): Promise<ExternalRuntimeTurnOutcome | undefined> {
    const { sessionId, ownerWebContentsId } = request;
    assertDesktopSessionId(sessionId);
    const { turnInput } = normalizeExternalSubmission(input);
    if (!turnInput.clientMessageId) return undefined;
    await this.authorizeStart(request.startAuthority);
    this.assertOwner(sessionId, ownerWebContentsId);
    this.workspaceMutations.assertAvailable(sessionId);
    if (!this.isEnabled() || this.ownerClosed(request))
      throw new Error("External runtime authority is unavailable");
    const continuation = this.continuationRequest(request, true);
    const authority = this.authorities.capture(continuation, this.areHostToolsEnabled());
    let admissionRevision: string | undefined;
    if (continuation.runtimeId && continuation.runtimeId !== continuation.kind) {
      if (
        !authority.projectTrusted ||
        !this.hasLocalStartAuthority(request) ||
        !this.deps.runtimeDirectory
      ) {
        throw new Error("Local runtime receipt requires an authorized local Host workspace");
      }
      const approved = this.deps.runtimeDirectory.approvedRuntime(continuation.runtimeId);
      assertLocalRuntimeSelection(continuation, approved.descriptor);
      admissionRevision = approved.revision;
    }
    const root = sessionsRoot();
    const state = SessionManager.readSessionState(sessionId, root);
    if (!state) return undefined;
    if (
      state.sessionId !== sessionId ||
      canonicalKey(state.cwd) !== authority.mainRootKey ||
      (state.project &&
        (state.project.projectId !== authority.projectBinding?.projectId ||
          state.project.mainRootId !== authority.projectBinding?.mainRootId))
    )
      throw new Error("External runtime Session project authority changed");
    const profile = continuation.workspaceProfile ?? state.workspaceProfile;
    const configuration = this.submissionConfiguration(
      continuation,
      authority,
      profile,
      admissionRevision,
    );
    const prior = readRuntimeSubmission(
      join(root, sessionId, "transcript.jsonl"),
      sessionId,
      turnInput,
      configuration,
      expectedGoal,
    );
    const proof = state.sessionV2Creation;
    if (
      request.creation?.origin === "automation" &&
      proof?.origin === "automation" &&
      !proof.ready &&
      proof.runtime === request.kind &&
      prior?.receipt &&
      prior.reason !== "replay_incomplete" &&
      proof.occurrence === prior.receipt.operationId &&
      request.creation.occurrence === proof.occurrence &&
      state.runId === prior.receipt.turnId
    ) {
      await this.deps.creation
        ?.external({
          sessionId,
          createdAt: state.startedAt,
          proofId: proof.id,
          runtime: request.kind,
          settings: request.creation.settings,
          occurrence: proof.occurrence,
        })
        .catch(this.deps.creation.failed);
    }
    return prior;
  }

  /** Recheck the cold receipt under admission before any provider continuation. */
  async prepareSubmission(
    request: ExternalRuntimeStartRequest,
    input: DesktopExternalRuntimeTurnInput,
    expectedGoal: { goalId: string; revision: number } | undefined,
    requireContinuation: boolean,
  ): Promise<{ receipt: ExternalRuntimeTurnOutcome } | { session: ExternalRuntimeSession }> {
    const release = await this.acquireSubmission(request.sessionId);
    try {
      return await this.enqueueLifecycle(request.sessionId, async () => {
        const receipt = await this.lookupSubmission(request, input, expectedGoal);
        if (receipt) return { receipt };
        if (
          this.isSessionRunning(request.sessionId) &&
          !(await this.releaseIdle(request.sessionId))
        )
          throw new Error("当前外部会话仍在运行，请等待本轮结束后重试；未切换到 API 模型。");
        return {
          session: await (requireContinuation
            ? this.ensureContinuationExclusive(request)
            : this.ensureExclusive(request)),
        };
      });
    } finally {
      release();
    }
  }

  private async ensureExclusive(
    request: ExternalRuntimeStartRequest,
    requireContinuation = false,
  ): Promise<ExternalRuntimeSession> {
    await this.authorizeStart(request.startAuthority);
    if (
      request.runtimeId &&
      request.runtimeId !== request.kind &&
      !this.hasLocalStartAuthority(request)
    )
      throw new Error("Locally described runtimes require an authorized local Host owner");
    this.toolPresets.beginRun(request.sessionId, request.toolProfile);
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on an external runtime.",
      );
    }
    if (this.ownerClosed(request)) {
      throw new Error(`external runtime owner window is closed: ${request.sessionId}`);
    }
    const ownerId = request.ownerWebContentsId;
    this.assertOwner(request.sessionId, ownerId);
    const entry = this.sessions.get(request.sessionId);
    // A faulted runtime is never reused: the caller has already been told its
    // turn failed and dropped its own binding expecting the next start to
    // replace the provider, not to hand back the one that just broke.
    if (
      entry &&
      !entry.lifecycle.faulted &&
      this.runtimeAdmissionCurrent(entry) &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.configurationKey === this.configurationKey(request) &&
      liveExternalRuntimeProfileCurrent(entry, request)
    ) {
      await this.authorizeStart(request.startAuthority);
      if (needsRuntimeLaunchRenewal(entry.admission)) {
        if (this.isSessionRunning(request.sessionId))
          throw new Error(
            "Wait for the current external runtime turn to finish before starting another",
          );
        return this.startExclusive(request, requireContinuation, entry.session.runtimeSessionId);
      }
      if (entry.kind === "acp") {
        try {
          assertCurrentAcpBinding(
            request.sessionId,
            bindingTarget(entry.kind, entry.cwd, entry.model, entry.admission),
            entry.session.runtimeSessionId,
          );
        } catch (error) {
          await this.stopExclusive(request.sessionId).catch((cause) =>
            dlog("external-runtime", "binding.cleanup_failed", {
              sessionId: request.sessionId,
              error: String(cause),
            }),
          );
          throw error;
        }
      }
      if (request.creation?.origin === "desktop")
        await entry.recorder.registerReady(this.deps.creation);
      return entry.session;
    }
    return this.startExclusive(request, requireContinuation);
  }

  private async startExclusive(
    request: ExternalRuntimeStartRequest,
    requireContinuation = false,
    renewalSessionId?: string,
  ): Promise<ExternalRuntimeSession> {
    const assertHistoryCurrent = this.deps.captureHistoryWrite(request.sessionId);
    const localStart =
      request.runtimeId !== undefined &&
      request.runtimeId !== request.kind &&
      this.hasLocalStartAuthority(request);
    // Do not retain a paired socket's startup grant in the long-lived runtime
    // hooks. A disconnect after successful startup must not revoke its work.
    const { startAuthority, ...runtimeRequest } = request;
    request = runtimeRequest;
    const toolProfile = this.toolPresets.profile(request.sessionId, request.toolProfile);
    await this.authorizeStart(startAuthority);
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on an external runtime.",
      );
    }

    const ownerId = request.ownerWebContentsId;
    this.assertOwner(request.sessionId, ownerId);

    let authority: ExternalRuntimeAuthority;
    try {
      authority = this.authorities.capture(request, this.areHostToolsEnabled());
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const previous =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    // A new permission/root/trust scope is not a physical restart of the old grant.
    // Revoke before awaiting preflight: even a failed new start cannot keep the
    // old CLI running with authority the user has just withdrawn.
    if (previous && (!authority.projectTrusted || previous.authority.key !== authority.key)) {
      await this.stopExclusive(request.sessionId);
      await this.authorizeStart(startAuthority);
    }

    // Do not tear down a usable runtime or reserve its replacement until the
    // replacement's program and working directory have passed preflight.
    const live = this.sessions.get(request.sessionId);
    if (live && !this.runtimeAdmissionCurrent(live)) await this.stopExclusive(request.sessionId);
    const launch = await prepareExternalRuntimeProvider(
      request,
      this.prepareRuntimeLaunch,
      this.deps.admitRuntime,
      authority.projectTrusted,
      localStart,
      this.deps.runtimeDirectory,
    );
    const { descriptor, options: launchOptions } = launch;
    const admission = "admission" in launchOptions ? launchOptions.admission : undefined;
    const acpAdmission = request.kind === "acp" ? admission : undefined;
    const target = {
      ...bindingTarget(request.kind, request.cwd, request.model, admission),
      ...externalRuntimeProfileTarget(request, authority.mainRoot, !!admission),
    };
    const resumeRuntimeSessionId = resolveRuntimeBinding(
      request.sessionId,
      target,
      descriptor.options.includes("resume"),
      requireContinuation || renewalSessionId !== undefined,
    );
    if (renewalSessionId !== undefined && resumeRuntimeSessionId !== renewalSessionId)
      throw bindingUnavailable();
    const currentAuthority = () =>
      this.authorityStillCurrent(request.cwd, authority) &&
      this.runtimeAdmissionCurrent({ admission });
    if (admission && requestedExternalRuntimeProfile(request).startsWith("profile:"))
      throw new Error("The locally described runtime cannot honor the pinned profile");
    await this.authorizeStart(startAuthority);

    // Environment recovery can wait for a shell. Recheck the caller's authority
    // after that wait, before closing a live runtime or spawning its replacement.
    if (!this.isEnabled()) {
      throw new Error("External Agent Runtimes were disabled while preparing the session.");
    }
    if (this.ownerClosed(request)) {
      throw new Error(`external runtime owner window closed while preparing: ${request.sessionId}`);
    }

    if (this.authorities.wasRevoked(authority)) {
      await this.stopExclusive(request.sessionId);
      throw new Error("Project trust was revoked while preparing the external runtime");
    }
    try {
      authority = this.authorities.capture(request, this.areHostToolsEnabled());
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const current =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    const preserveBackgroundWork =
      authority.projectTrusted && current?.authority.key === authority.key;

    // Close the old runtime first to prevent interleaved turns on the same business session.
    const replaced = preserveBackgroundWork ? this.sessions.get(request.sessionId) : undefined;
    const blockedLaunch = replaced && needsRuntimeLaunchRenewal(replaced.admission);
    const routingKey = this.routingKey(request);
    const sameTarget =
      replaced &&
      !blockedLaunch &&
      replaced.routingKey === routingKey &&
      replaced.profileKey === requestedExternalRuntimeProfile(request) &&
      replaced.admission?.revision === admission?.revision
        ? replaced
        : undefined;
    if (sameTarget) sameTarget.lifecycle.carryOver = sameTarget.lifecycle.interruptGeneration;
    // A newly measured print process cannot inherit input admitted under a rejected launch.
    if (blockedLaunch) this.cancelQueuedTurns(request.sessionId, replaced);
    await this.stopExclusive(request.sessionId, preserveBackgroundWork);
    await this.authorizeStart(startAuthority);
    if (!currentAuthority()) {
      await this.stopExclusive(request.sessionId);
      throw new Error("External runtime authority changed while replacing its provider");
    }

    // Main supplies the trust decision for this project root. An untrusted
    // project cannot supply permission rules to the runtime.
    const projectTrusted = authority.projectTrusted;
    const planMode = request.planMode === true || request.permissionMode === "plan";
    const configuredMcp =
      projectTrusted && !admission && this.areHostToolsEnabled() && !planMode && !toolProfile;

    const { registry, exposure, mimiTools, managerReadNotice, goalToolsAvailable, presetRules } =
      createExternalRuntimeToolSurface({
        toolProfile: toolProfile,
        codexThreadWriter: this.deps.codexThreadWriter,
        configuredMcp,
        localDescription: !!admission,
        hostToolsEnabled: this.areHostToolsEnabled(),
        planMode,
        sessionId: request.sessionId,
        createMainToolDispatch: this.deps.createMainToolDispatch,
        mainToolBindings: () => ({
          cwd: request.cwd,
          sessionId: request.sessionId,
          settingsScope: "full",
          panels: contextOverrides.panels,
          browser: contextOverrides.browser,
          injectCredentialToBrowser: contextOverrides.injectCredentialToBrowser,
          askUser: contextOverrides.askUser,
        }),
        captureMainToolAuthority: () => {
          const entry = this.sessions.get(request.sessionId);
          const turn = entry?.providerTurn;
          return () =>
            !!turn &&
            entry?.lifecycle === lifecycle &&
            entry.providerTurn === turn &&
            lifecycle.active &&
            lifecycle.turnActive &&
            currentAuthority();
        },
        mimiHost: () => this.deps.mimiTools?.(),
        readGoal: () => this.goals.read(request.sessionId),
        assertActive: () => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
        },
      });
    const { fullAccess, hostPermissionMode, sandbox, approvalPolicy } =
      externalRuntimePermissionPolicy({ ...request, toolProfile });
    const toolFree = toolProfile?.catalog.length === 0;
    const { toolApprovalBackend, nativeOffer } = await prepareExternalRuntimeApprovals({
      request,
      fullAccess: fullAccess && !toolFree,
      restricted: !!admission || toolProfile !== undefined,
      requestApproval: toolFree ? undefined : this.deps.requestApproval,
      policy: this.nativePolicy,
      featureFlags: this.deps.featureFlags,
    });
    const recorder = new ExternalRuntimeSessionRecorder(
      request.sessionId,
      authority.mainRoot,
      admission
        ? (request.modelKey ??
            (request.kind === "acp"
              ? localExternalRuntimeModelKey(admission.descriptor.protocol, admission.descriptor.id)
              : `${admission.descriptor.id}/${request.model ?? "default"}`))
        : externalRuntimeModelKeyFromProvider(
            request.kind,
            request.modelKey ?? request.model ?? "default",
          )!,
      request.kind,
      authority.projectBinding,
      toolProfile?.sessionKind,
      runtimeUsageAccounting(descriptor),
      request.creation,
    );
    recorder.envelope = new ExternalRunEnvelope(
      (name) => registry.getTool(name)?.bookkeeping === true,
      () => this.awaitsBackground(request.sessionId),
    );
    // The recorder materializes the canonical Session, so the Profile pin can
    // be bound and resolved before instructions, tools or source access use it.
    const { profile, basis: profileBasis } = bindExternalRuntimeProfileWithBasis({
      sessionId: request.sessionId,
      cwd: authority.mainRoot,
      requested: requestedProfileChoice(request),
      expectedBasis: target.profileBasis,
      permissionMode: request.permissionMode,
    });
    const memoryIndex =
      projectTrusted &&
      !admission &&
      !toolProfile?.disableMemory &&
      this.areHostToolsEnabled() &&
      exposure.toolNames.has("MemoryRead")
        ? await this.deps
            .readMemoryIndex?.({
              projectDir: authority.mainRoot,
              profileDir: profile.profileMemoryDir,
            })
            .catch(() => null)
        : null;
    const developerInstructions = composeExternalRuntimeInstructions({
      runtime: descriptor,
      tools: exposure.toolNames,
      mimiTools,
      nativeInstructions: nativeOffer?.instructions,
      profileInstructions: externalRuntimeProfileInstructions(profile),
      memoryIndex,
      developerInstructions: request.developerInstructions,
      taskInstructions: toolProfile?.instructions,
    });
    const lifecycle = observedLifecycle(
      {
        active: true,
        turnActive: false,
        faulted: false,
        goalRunActive: false,
        interruptGeneration: 0,
        delegatedStopGeneration: 0,
      },
      () => this.views.publish(request.sessionId),
    );
    const operations: { current?: ExternalRuntimeOperationRun } = {};
    let operationNoticeRunId: string | undefined;
    const finalizeOperations = (reason: TerminalReason): TerminalReason => {
      const current = operations.current;
      if (!current) return reason;
      const terminal = current.terminalReason(reason);
      if (current.finish() && operationNoticeRunId !== recorder.outputRunId) {
        operationNoticeRunId = recorder.outputRunId;
        for (const event of [
          { type: "error", error: EXTERNAL_UNVERIFIED_WRITE_NOTICE },
          { type: "text_delta", text: `\n\n${EXTERNAL_UNVERIFIED_WRITE_NOTICE}` },
        ] as StreamEvent[]) {
          const published = recorder.onEvent(event);
          if (published) this.emitSafely(request.sessionId, published);
        }
      }
      return terminal;
    };
    for (const { definition, exposure: toolExposure } of EXTERNAL_GOAL_TOOL_CATALOG) {
      const name = definition.name;
      // Replace static Goal guards with this provider's live, version-checked controller.
      registry.unregisterTool(name);
      registry.registerTool(
        definition,
        async (args, context) => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
          if (name === "complete_goal" && operations.current?.hasUnverifiedWrites())
            return JSON.stringify({ ok: false, error: EXTERNAL_UNVERIFIED_WRITE_NOTICE });
          const entry = this.sessions.get(request.sessionId);
          const live =
            entry?.lifecycle === lifecycle &&
            lifecycle.turnActive &&
            entry.toolTurnAbort?.signal.aborted === false
              ? entry
              : undefined;
          const operation = () =>
            runExternalGoalTool(
              this.goals,
              request.sessionId,
              name,
              args,
              () => this.awaitsBackground(request.sessionId),
              live?.pausedGoalForTurn,
              live?.session,
            );
          return context?.streamCallback
            ? this.withGoalOutput(
                request.sessionId,
                (event) => {
                  void context.streamCallback?.(event);
                },
                operation,
              )
            : operation();
        },
        toolExposure,
      );
    }
    const { forwardEvent, outputFailure } = bindExternalRuntimeOutput({
      runtimeLabel: descriptor.displayName,
      sessionId: request.sessionId,
      recorder,
      lifecycle,
      currentEntry: () => this.sessions.get(request.sessionId),
      emit: (event) => this.emitSafely(request.sessionId, event),
      finishOperations: () => {
        operations.current?.finish();
      },
      needsOperationFinalization: () => operations.current?.hasUnverifiedWrites() === true,
      finalizeOperations,
      observeUsage: () => {
        const run = this.goals.running(request.sessionId);
        if (
          run?.tokenBudget !== undefined &&
          this.goals.isCurrent(run) &&
          run.tokensUsed + recorder.turnTokensUsed >= run.tokenBudget
        ) {
          this.withGoalOutput(
            request.sessionId,
            (event) => this.emitSafely(request.sessionId, recorder.recordControlOutput(event)),
            () => this.goals.pause(run, "token_budget"),
          );
          void this.interruptGoalTurn(request.sessionId, run).catch((error) => {
            lifecycle.faulted = true;
            dlog("external-runtime", "goal.interrupt_failed", {
              sessionId: request.sessionId,
              error: String(error),
            });
          });
        }
      },
    });
    const capture = externalApprovalCapture(
      request.sessionId,
      () => this.sessions.get(request.sessionId),
      lifecycle,
      () => this.isEnabled() && currentAuthority(),
      profile.name,
    );
    const contextOverrides = {
      ...(this.deps.toolContextOverrides?.(request.sessionId) ?? {}),
      ...(profile.profileMemoryDir ? { profileMemoryDir: profile.profileMemoryDir } : {}),
      ...toolProfile?.context,
      streamCallback: (event: StreamEvent) => {
        forwardEvent(event);
      },
      externalRuntimeBackgroundDelivery: this.deps.backgroundWork !== undefined,
      ...(this.deps.requestApproval
        ? {
            askUser: externalAskUser(
              request.sessionId,
              this.deps.requestApproval,
              capture,
              forwardEvent,
            ),
          }
        : {}),
    };

    const getVisibility = (): ToolVisibilityInputs => {
      const hostContext = this.deps.toolContextOverrides?.(request.sessionId) ?? {};
      const primaryRoot = hostContext.workspace?.roots.find((root) => root.role === "primary");
      if (primaryRoot && canonicalKey(primaryRoot.path) !== canonicalKey(request.cwd)) {
        throw new Error("External runtime workspace changed; start a newly authorized runtime");
      }
      return {
        ...hostContext.toolVisibility,
        ...toolProfile?.visibility(),
        cwd: request.cwd,
        workspace: hostContext.workspace,
        hasGoal: this.goals.read(request.sessionId) !== undefined,
        host: "desktop",
        isSubAgent: false,
        sessionId: request.sessionId,
        settingsScope: "full",
      };
    };

    let session: ExternalRuntimeSession;
    const revokeAdmission = () => {
      const entry = this.sessions.get(request.sessionId);
      if (entry?.lifecycle === lifecycle) {
        entry.lifecycle.interruptGeneration++;
        entry.queuedTurns.clear();
        entry.toolTurnAbort?.abort(admission?.signal?.reason);
        try {
          entry.finalizeOperations("aborted_streaming");
          this.deps.cancelApprovals?.(request.sessionId);
        } catch (error) {
          entry.outputFailure("admission_revoked", error);
        }
        this.abortRecordedRun(request.sessionId, true);
        void this.enqueueLifecycle(request.sessionId, async () => {
          if (this.sessions.get(request.sessionId) === entry)
            await this.stopExclusive(request.sessionId);
        }).catch((error) =>
          dlog("external-runtime", "admission.revocation_cleanup_failed", { error: String(error) }),
        );
      }
      lifecycle.active = false;
    };
    const unsubscribeAdmission = () =>
      admission?.signal?.removeEventListener("abort", revokeAdmission);
    // Register immediately before the runtime starts: a host tool call on the
    // first turn needs its bucket, while all fallible preparation above should
    // happen before this externally visible reservation is made.
    await this.authorizeStart(startAuthority);
    assertHistoryCurrent();
    admission?.signal?.throwIfAborted();
    await this.deps.registerSession(request.sessionId, request.cwd, ownerId);
    try {
      admission?.signal?.addEventListener("abort", revokeAdmission, { once: true });
      admission?.signal?.throwIfAborted();
      await this.authorizeStart(startAuthority);
      assertHistoryCurrent();
      if (this.ownerClosed(request) || !currentAuthority())
        throw new Error("External runtime authority changed while registering the session");
      session = await connectExternalRuntimeProvider(
        this.deps.startSession ?? startExternalRuntimeSession,
        request,
        {
          ...launchOptions,
          resumeRuntimeSessionId,
          providerFactories: this.deps.providerFactories,
          codexThreadWriter: this.deps.codexThreadWriter,
          getRuntimeAuthorization: () =>
            currentAuthority()
              ? { steer: true, releaseIdle: true, toolResultImages: true }
              : { steer: false, releaseIdle: false, toolResultImages: false },
          getRuntimeToolAuthorization: () => this.areHostToolsEnabled() && currentAuthority(),
          onProviderDisconnect: () => {
            lifecycle.faulted = true;
            const entry = this.sessions.get(request.sessionId);
            if (entry?.lifecycle !== lifecycle) return;
            entry.toolTurnAbort?.abort("External provider disconnected");
            this.deps.cancelApprovals?.(request.sessionId);
            void this.enqueueLifecycle(request.sessionId, async () => {
              if (this.sessions.get(request.sessionId) === entry)
                await this.stopExclusive(request.sessionId);
            }).catch((err) =>
              dlog("external-runtime", "provider_disconnect_cleanup_failed", {
                error: String(err),
              }),
            );
          },
          registry,
          permissionMode: hostPermissionMode,
          pathAccess: fullAccess ? "full" : "default",
          presetRules,
          projectTrusted,
          ...externalConfiguredMcpOptions(configuredMcp),
          planMode,
          // This is the same trusted Desktop scope used by its native stdio
          // Engine. projectTrusted still filters executable project permission rules.
          settingsScope: "full",
          getProfileOverrides: () =>
            readExternalRuntimeProfileOverrides({
              sessionId: request.sessionId,
              cwd: authority.mainRoot,
              settingsScope: "full",
              projectTrusted,
            }),
          visibility: getVisibility(),
          getVisibility,
          goalController: goalToolsAvailable,
          mimiHost: mimiTools.length > 0 || toolProfile?.mimiHost === true,
          ...(exposure ? { exposure } : {}),
          developerInstructions:
            admission && !admission.descriptor.options.includes("instructions")
              ? request.developerInstructions
              : developerInstructions,
          sandbox,
          ...(toolProfile?.readOnly ? { disableNativeTools: true } : {}),
          approvalPolicy,
          nativePermissionMode: request.permissionMode,
          ...(nativeOffer ? { hostMcpServers: nativeOffer.servers } : {}),
          ...externalRuntimeApprovalOptions({
            sessionId: request.sessionId,
            policy: this.nativePolicy,
            offer: nativeOffer,
            readOnly: !!admission || sandbox === "read-only",
            capture,
            current: () => lifecycle.active && currentAuthority(),
            approval: toolApprovalBackend,
            ask:
              !toolFree && this.deps.requestApproval
                ? (approval, options) =>
                    this.deps.requestApproval!(request.sessionId, approval, options)
                : undefined,
            onEvent: forwardEvent,
          }),
          contextOverrides: toolProfile
            ? contextOverrides
            : externalToolHostContext(contextOverrides),
          captureRunContext: () =>
            captureExternalRuntimeToolTurn({
              entry: this.sessions.get(request.sessionId),
              operations,
              toolProfile,
              managerReadNotice,
              sessionId: request.sessionId,
              current: currentAuthority,
            }),
          log: (event, data) => dlog("external-runtime", event, data),
        },
      );
    } catch (error) {
      unsubscribeAdmission();
      lifecycle.active = false;
      // Startup failure does not revoke work owned by this business Session.
      // A later replacement can receive its result; explicit Stop still cancels it.
      const cleanupError = await this.releaseHostSession(
        request.sessionId,
        admission?.signal?.aborted !== true,
      );
      if (cleanupError) {
        dlog("external-runtime", "session.start_cleanup_failed", {
          sessionId: request.sessionId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      throw admission?.signal?.reason ?? error;
    }

    try {
      await this.authorizeStart(startAuthority);
      assertHistoryCurrent();
      admission?.signal?.throwIfAborted();
      if (lifecycle.faulted || !currentAuthority()) {
        throw new Error("External runtime authority changed while starting");
      }
      if (this.ownerClosed(request)) {
        throw new Error(
          `external runtime owner window closed while starting: ${request.sessionId}`,
        );
      }
      const assertBindingAuthority = () => {
        assertHistoryCurrent();
        admission?.assertCurrent();
        recorder.assertBindingOwner();
        if (!currentAuthority() || this.ownerClosed(request))
          throw new Error("External runtime authority changed before binding confirmation");
      };
      if (acpAdmission) {
        establishAcpBinding(
          request.sessionId,
          target,
          session,
          resumeRuntimeSessionId,
          recorder,
          this.deps.writeBinding,
          assertBindingAuthority,
        );
      } else {
        persistConfirmedRuntimeBinding(
          request.sessionId,
          target,
          session,
          this.deps.writeBinding,
          assertBindingAuthority,
        );
      }
    } catch (error) {
      unsubscribeAdmission();
      lifecycle.active = false;
      try {
        await session.close();
      } catch (closeError) {
        if (request.kind !== "acp") throw closeError;
        dlog("external-runtime", "session.start_cleanup_failed", {
          sessionId: request.sessionId,
          error: String(closeError),
        });
      } finally {
        await this.releaseHostSession(request.sessionId);
      }
      throw error;
    }

    // The persisted pin can change while stopping the old process or awaiting startup authority.
    const profileKey = persistedExternalRuntimeProfile(request.sessionId);
    const submissionTarget =
      sameTarget?.profileKey === profileKey ? sameTarget.submissionTarget : randomUUID();
    this.submissionTargets.set(session, submissionTarget);
    this.sessions.set(request.sessionId, {
      session,
      recorder,
      kind: request.kind,
      cwd: request.cwd,
      developerInstructions,
      initialContext: request.initialContext,
      profileKey,
      profileBasis,
      routingKey,
      submissionTarget,
      configurationKey: this.configurationKey(request),
      submissionConfiguration: this.submissionConfiguration(
        request,
        authority,
        profile.pinned,
        admission?.revision,
      ),
      modelKey: request.modelKey,
      continuationConfiguration: {
        runtimeId: request.runtimeId,
        planMode: request.planMode,
        hasGoal: request.hasGoal,
        developerInstructions: request.developerInstructions,
        workspaceProfile: request.workspaceProfile,
        permissionMode: request.permissionMode,
        toolProfile: request.toolProfile,
      },
      authority,
      admission,
      unsubscribeAdmission,
      turnTail: Promise.resolve(),
      queuedTurns: new Set(),
      pendingSubmissions: 0,
      queuedAtTerminal: 0,
      lifecycle,
      goalToolsAvailable,
      runtimeEpoch: ++this.runtimeEpochs,
      forwardEvent,
      flushOutput: () => recorder.flushDeltas(),
      outputFailure,
      operations,
      finalizeOperations,
      ...(ownerId !== undefined ? { ownerWebContentsId: ownerId } : {}),
      ...(request.model ? { model: request.model } : {}),
    });
    this.retainedBackgroundOwners.delete(request.sessionId);
    this.recoveryContinuations.delete(request.sessionId);
    try {
      await recorder.registerReady(this.deps.creation);
    } catch (error) {
      // Only a lost reply can be retried against this same live instance.
      if (error instanceof SessionCreationConflict) await this.stopExclusive(request.sessionId);
      throw error;
    }
    this.views.refreshGoal(request.sessionId, () => this.goals.get(request.sessionId));
    this.notifySessionStateSafely(request.sessionId, true, ownerId);
    dlog("external-runtime", "session.started", {
      kind: request.kind,
      sessionId: request.sessionId,
      projectTrusted,
      hostToolsEnabled: this.areHostToolsEnabled(),
      exposedToolCount: session.listTools().length,
      hasOwnerWindow: ownerId !== undefined,
    });
    // A completion may have arrived while the previous runtime was closing,
    // when there was no physical receiver. The queue belongs to the Session.
    if (this.deps.backgroundWork?.hasPending(request.sessionId)) {
      this.maybeWakeForBackgroundWork(request.sessionId);
    }
    return session;
  }

  async send(
    sessionId: string,
    input: DesktopExternalRuntimeTurnInput | string,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    submission?: string,
  ): Promise<ExternalRuntimeTurnOutcome> {
    return this.sendWithHooks(
      sessionId,
      input,
      callerWebContentsId,
      expectedGoal,
      submissionHooks(this.deps.mainCallbacks, submission),
    );
  }

  async sendWithHooks(
    sessionId: string,
    input: DesktopExternalRuntimeTurnInput | string,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    hooks?: ExternalRuntimeSubmissionHooks,
  ): Promise<ExternalRuntimeTurnOutcome> {
    const { turnInput, submissionTarget } = normalizeExternalSubmission(input);
    // Someone's message (typed, or passed on by Mimi) must not wait out a Goal run.
    if (!turnInput.injected && this.goals.running(sessionId)) {
      try {
        this.assertOwner(sessionId, callerWebContentsId);
        this.yieldGoalToUser(sessionId);
      } catch {
        /* submit() reports the ownership failure. */
      }
    }
    if (expectedGoal) expectedGoal = { ...expectedGoal };
    if (turnInput.mobileGoalBase) turnInput.mobileGoalBase = { ...turnInput.mobileGoalBase };
    const base = turnInput.mobileGoalBase;
    const goalWrite =
      base !== undefined
        ? this.goals.captureWrite(sessionId, base)
        : expectedGoal && turnInput.sessionInputToken && !turnInput.goalReplyKey
          ? this.goals.captureWrite(sessionId, expectedGoal)
          : undefined;
    let replay: QueuedSubmissionReplay | undefined;
    if (hooks && submissionTarget !== undefined && turnInput.clientMessageId) {
      const operationId = turnInput.clientMessageId;
      const read = async (assertQueuedCurrent?: () => void) => {
        await hooks.beforeInput();
        assertQueuedCurrent?.();
        this.workspaceMutations.assertAvailable(sessionId);
        this.deps.captureHistoryWrite(sessionId);
        this.assertOwner(sessionId, callerWebContentsId);
        const current = this.sessions.get(sessionId);
        if (
          current?.submissionTarget !== submissionTarget ||
          !current.lifecycle.active ||
          persistedExternalRuntimeProfile(sessionId) !== current.profileKey ||
          !this.runtimeAdmissionCurrent(current) ||
          !this.authorityStillCurrent(current.cwd, current.authority)
        )
          throw externalTargetChanged();
        if (current.recorder.stagedGoalOperation(operationId)) return;
        const receipt = current.recorder.submissionReceipt(
          turnInput,
          externalInputDigest(turnInput, current.submissionConfiguration, expectedGoal),
        );
        if (receipt?.ok) {
          try {
            hooks.accepted(receipt.receipt);
          } catch {
            /* A read receipt outlives its observer. */
          }
        }
        return receipt;
      };
      const active = this.sessions.get(sessionId);
      if (
        active?.submissionTarget === submissionTarget &&
        active.recorder.hasSubmission(operationId) &&
        !active.recorder.stagedGoalOperation(operationId)
      ) {
        const receipt = await read();
        if (receipt) return receipt;
      }
      replay = {
        operationId,
        read: async (assertCurrent) => {
          const receipt = await read(assertCurrent);
          if (!receipt) throw externalTargetChanged();
          return receipt;
        },
      };
    }
    return this.submit(
      sessionId,
      () => turnInput,
      callerWebContentsId,
      expectedGoal,
      hooks,
      undefined,
      undefined,
      submissionTarget,
      replay,
      goalWrite,
    );
  }

  /**
   * Queue one turn whose input is resolved inside its serialized slot. A
   * resolver returning undefined skips the slot without touching the provider,
   * the recorder or the Goal (an unneeded or refused background wake).
   */
  private async submit(
    sessionId: string,
    resolveInput: () => DesktopExternalRuntimeTurnInput | undefined,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    hooks?: ExternalRuntimeSubmissionHooks,
    initialBackground?: () => BackgroundResultDelivery | undefined,
    onQueued?: () => void,
    expectedTarget?: string,
    replay?: QueuedSubmissionReplay,
    goalWrite?: ReturnType<ExternalRuntimeGoals["captureWrite"]>,
  ): Promise<ExternalRuntimeTurnOutcome> {
    if (expectedTarget !== undefined && !this.sessions.has(sessionId))
      await this.lifecycleTails.get(sessionId);
    this.workspaceMutations.assertAvailable(sessionId);
    this.deps.captureHistoryWrite(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (expectedTarget !== undefined && entry?.submissionTarget !== expectedTarget)
      throw externalTargetChanged();
    if (!entry) throw new Error(`no external runtime session for ${sessionId}`);
    const acceptedGeneration = entry.lifecycle.interruptGeneration;
    let accountingRejected = false;
    let replayedReceipt = false;
    const acknowledgeInput: ExternalRuntimeSubmissionHooks["accepted"] = (receipt) => {
      if (receipt && !replayedReceipt) {
        for (const queued of entry.queuedTurns) queued.observeAcceptance?.(receipt.operationId);
      }
      try {
        hooks?.accepted(receipt);
      } catch {
        /* The committed input outlives a disconnected observer. */
      }
    };
    let releaseAdmission: (() => void) | undefined;
    const resumeQueued = async () => {
      releaseAdmission?.();
      await this.lifecycleTails.get(sessionId);
      entry.admission?.signal?.throwIfAborted();
      const replacement = this.sessions.get(sessionId);
      if (replacement && replacement.submissionTarget !== entry.submissionTarget)
        throw externalTargetChanged();
      const moved = !initialBackground && entry.lifecycle.carryOver === acceptedGeneration;
      if (moved && replacement)
        return this.submit(
          sessionId,
          resolveInput,
          callerWebContentsId,
          expectedGoal,
          hooks,
          undefined,
          undefined,
          expectedTarget,
          replay,
          goalWrite,
        );
      throw Object.assign(
        new Error(`external runtime session was replaced before its queued turn: ${sessionId}`),
        { code: EXTERNAL_RUNTIME_SUBMISSION_STOPPED },
      );
    };
    const runTurn = async (): Promise<ExternalRuntimeTurnOutcome> => {
      this.deps.memory?.cancel(sessionId);
      const admission = this.acquireSubmission(sessionId);
      releaseAdmission = typeof admission === "function" ? admission : await admission;
      let outcome: ExternalRuntimeTurnOutcome;
      try {
        outcome = await runTurnExclusive({
          sessionId,
          entry,
          callerWebContentsId,
          expectedGoal,
          goalWrite,
          hooks,
          initialBackground,
          acceptedGeneration,
          resolveInput,
          resumeQueued,
          acknowledgeInput,
          deps: this.deps,
          goals: this.goals,
          toolPresets: this.toolPresets,
          isCurrent: () => this.sessions.get(sessionId) === entry,
          assertWorkspaceAvailable: () => this.workspaceMutations.assertAvailable(sessionId),
          assertOwner: this.assertOwner.bind(this),
          runtimeAdmissionCurrent: this.runtimeAdmissionCurrent.bind(this),
          authorityStillCurrent: this.authorityStillCurrent.bind(this),
          stopRuntime: () => this.stop(sessionId),
          refreshGoal: () => this.views.refreshGoal(sessionId, () => this.goals.get(sessionId)),
          restoreBackgroundWake: () => this.backgroundWakePaused.delete(sessionId),
          onReplay: () => {
            replayedReceipt = true;
          },
          onAccountingRejected: () => {
            accountingRejected = true;
          },
          releaseAdmission,
          withGoalOutput: this.withGoalOutput.bind(this),
          emitSafely: this.emitSafely.bind(this),
          interruptGoalTurn: this.interruptGoalTurn.bind(this),
          abortRecordedRun: this.abortRecordedRun.bind(this),
          backgroundContinuation: this.backgroundContinuation.bind(this),
          awaitsBackground: this.awaitsBackground.bind(this),
        });
      } finally {
        releaseAdmission();
        releaseAdmission = undefined;
      }
      if (
        this.deps.memory &&
        !replayedReceipt &&
        !entry.admission &&
        !this.toolPresets.profile(sessionId, entry.continuationConfiguration.toolProfile)
          ?.disableMemory &&
        outcome.reason === "completed" &&
        !entry.recorder.outputFailed &&
        this.sessions.get(sessionId) === entry &&
        entry.lifecycle.active &&
        entry.authority.projectTrusted
      ) {
        try {
          const snapshot = entry.recorder.memorySnapshot();
          const source = createExternalRuntimeSourceContext({
            sessionId,
            cwd: entry.authority.mainRoot,
            settingsScope: "full",
          });
          if (snapshot)
            this.deps.memory?.schedule({
              ...snapshot,
              kind: entry.kind,
              model: entry.session.resolvedModel ?? entry.model,
              assertCurrent: () => {
                snapshot.assertCurrent();
                if (
                  this.sessions.get(sessionId) !== entry ||
                  !entry.lifecycle.active ||
                  !this.authorityStillCurrent(entry.cwd, entry.authority) ||
                  !source.isSourceProfileCurrent()
                )
                  throw new Error("External memory source was replaced or revoked");
              },
            });
        } catch (error) {
          dlog("external-runtime", "memory.snapshot_failed", { sessionId, error: String(error) });
        }
      }
      // The renderer drops its start binding on a provider error and expects the
      // next start to replace the runtime. Record that here so ensure() cannot
      // hand the broken provider back as "already compatible".
      if (
        (outcome.reason === "model_error" || outcome.reason === "replay_incomplete") &&
        !accountingRejected &&
        !replayedReceipt &&
        this.sessions.get(sessionId) === entry
      ) {
        entry.lifecycle.faulted = true;
      }
      return outcome;
    };
    const afterSubmission = () => {
      // A preserved old runtime can still own a claim while its replacement is
      // starting. Once that submission settles, its accepted/returned claim no
      // longer blocks the current owner from delivering newer queued results.
      if (this.deps.backgroundWork?.hasPending(sessionId))
        this.maybeWakeForBackgroundWork(sessionId);
    };
    const outcome = queueExternalRuntimeTurn(
      entry,
      acceptedGeneration,
      !initialBackground,
      runTurn,
      afterSubmission,
      replay,
    );
    onQueued?.();
    return outcome;
  }

  /** Queued turns an interrupt has not already cancelled. */
  private queuedTurns(entry: {
    queuedTurns: Set<{ generation: number; countAsUserTurn: boolean }>;
    lifecycle: { interruptGeneration: number };
  }): number {
    let count = 0;
    for (const { generation, countAsUserTurn } of entry.queuedTurns)
      if (countAsUserTurn && generation === entry.lifecycle.interruptGeneration) count += 1;
    return count;
  }

  /** The Session has an open provider run (including Goal turns). */
  private isRunActive(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return Boolean(entry?.lifecycle.active && entry.recorder.hasOpenRun);
  }

  async answerAdmittedRunningGoal(
    sessionId: string,
    key: string,
    answer: string,
    ownerId: number,
    clientMessageId: string | undefined,
    admission?: { submission: string; runtimeEpoch: number; deviceId?: string },
  ): Promise<boolean> {
    const hooks = submissionHooks(this.deps.mainCallbacks, admission?.submission);
    if (admission) {
      const entry = this.sessions.get(sessionId);
      const generation = entry?.lifecycle.interruptGeneration;
      const stopGeneration = entry?.lifecycle.delegatedStopGeneration;
      await hooks!.beforeInput();
      if (
        !entry ||
        this.sessions.get(sessionId) !== entry ||
        entry.runtimeEpoch !== admission.runtimeEpoch ||
        entry.lifecycle.interruptGeneration !== generation ||
        entry.lifecycle.delegatedStopGeneration !== stopGeneration
      )
        throw new Error("The runtime no longer owns this Goal.");
    }
    const answered = this.answerRunningGoal(
      sessionId,
      key,
      answer,
      ownerId,
      clientMessageId,
      admission?.deviceId,
    );
    if (answered && hooks) {
      const reply = this.sessions
        .get(sessionId)
        ?.recorder.recordedGoalReply(goalReplyQuestionDigest(key));
      if (reply) hooks.accepted({ operationId: reply.operationId, sessionId, turnId: reply.runId });
    }
    return answered;
  }

  answerRunningGoal(
    sessionId: string,
    key: string,
    answer: string,
    ownerId: number,
    clientMessageId?: string,
    deviceId?: string,
    reservation?: { token: string; handedOff(): void },
  ): boolean {
    this.assertOwner(sessionId, ownerId);
    this.workspaceMutations.assertAvailable(sessionId);
    this.deps.captureHistoryWrite(sessionId);
    const entry = this.sessions.get(sessionId);
    const run = this.goals.running(sessionId);
    if (!entry || !run || !entry.recorder.hasOpenRun || this.goals.isWaitingForUser(sessionId))
      return false;
    if (
      !entry.lifecycle.active ||
      entry.lifecycle.faulted ||
      !entry.goalToolsAvailable ||
      !this.runtimeAdmissionCurrent(entry) ||
      persistedExternalRuntimeProfile(sessionId) !== entry.profileKey ||
      entry.recorder.outputFailed ||
      !this.authorityStillCurrent(entry.cwd, entry.authority)
    )
      throw new Error("The runtime no longer owns this Goal.");
    if (!answer.trim() || answer.length > 64 * 1024) throw new Error("Invalid Goal answer.");
    const questionDigest = goalReplyQuestionDigest(key);
    const existing = entry.recorder.recordedGoalReply(questionDigest);
    const operationId =
      clientMessageId ??
      (existing?.deviceId === undefined ? existing?.operationId : undefined) ??
      randomUUID();
    const inputDigest = runningGoalReplyDigest(
      key,
      answer,
      operationId,
      deviceId,
      entry.submissionConfiguration,
    );
    if (
      existing &&
      (existing.operationId !== operationId ||
        existing.inputDigest !== inputDigest ||
        existing.deviceId !== deviceId)
    )
      throw new Error("A different response is already recorded for this Goal question.");
    const question = this.goals.pendingQuestion(sessionId);
    if (!question || goalReplyKey(run.goal, question) !== key) {
      if (existing?.phase === "accepted" || existing?.phase === "delivered") return true;
      throw new Error("This Goal question is no longer open.");
    }
    let claim = existing;
    if (claim) {
      entry.recorder.recordedRunningReplyRow(claim, answer);
    } else {
      reservation?.handedOff();
      const recorded = entry.recorder.recordGoalReply(answer, {
        operationId,
        questionDigest,
        inputDigest,
        deviceId,
        ...(deviceId && (answer === "Agree" || answer === "Disagree") ? { decision: answer } : {}),
      }, reservation?.token);
      claim = recorded.claim;
      this.emitSafely(sessionId, recorded.event);
    }
    const replyTurnId = claim.runId;
    this.withGoalOutput(
      sessionId,
      (event) => this.emitSafely(sessionId, entry.recorder.recordControlOutput(event)),
      () => this.goals.answerOpenQuestion(run, key, answer, replyTurnId),
    );
    if (reservation) entry.recorder.admitGoalInput(replyTurnId);
    deliverRunningGoalReply(this.goals, entry, run, sessionId, replyTurnId, operationId);
    return true;
  }

  async append(sessionId: string, owner: number, input: Parameters<NonNullable<ExternalRuntimeSession["append"]>>[0]) {
    this.assertOwner(sessionId, owner);
    this.workspaceMutations.assertAvailable(sessionId);
    this.deps.captureHistoryWrite(sessionId);
    const entry = this.sessions.get(sessionId);
    if (!entry?.lifecycle.active || entry.lifecycle.faulted || !entry.recorder.hasOpenRun ||
        entry.recorder.outputRunId !== input.expectedRunId || entry.recorder.outputFailed ||
        !this.runtimeAdmissionCurrent(entry) || !this.authorityStillCurrent(entry.cwd, entry.authority) ||
        persistedExternalRuntimeProfile(sessionId) !== entry.profileKey) return "stale" as const;
    if (!entry.session.append) return "unsupported" as const;
    try {
      return await entry.session.append(input);
    } catch (error) {
      return error instanceof ExternalRuntimeSteerRejected ? "unsupported" as const : "unknown" as const;
    }
  }

  /** Let queued user input in after the current provider turn; see `yieldAfterTurn`. */
  yieldGoal(sessionId: string, callerWebContentsId?: number): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.yieldGoalToUser(sessionId);
  }

  /** End a running Goal at its next turn boundary and ask the turn to get there now
   *  (one turn can run for minutes); unsteerable, the next turn's input carries it. */
  private yieldGoalToUser(sessionId: string): boolean {
    void this.releaseIdle(sessionId, true).catch(() => false);
    if (!this.goals.yieldAfterTurn(sessionId)) return false;
    const entry = this.sessions.get(sessionId);
    const run = this.goals.running(sessionId);
    const steer = entry?.session.steer;
    if (!entry?.providerTurn || !steer || !run) return true;
    const notice = this.goals.takeYieldNotice(run);
    if (notice)
      void steer.call(entry.session, notice).catch((error) => {
        if (this.goals.running(sessionId) === run) this.goals.returnYieldNotice(run);
        dlog("external-runtime", "goal.yield_notice_failed", { sessionId, error: String(error) });
      });
    return true;
  }

  /** End a provider that finished its reply and only lingers; see `releaseIdle` on the session. */
  async releaseIdle(sessionId: string, sticky = false): Promise<boolean> {
    return (await this.sessions.get(sessionId)?.session.releaseIdle?.(sticky)) ?? false;
  }

  /**
   * Stop the running provider turn. `keepGoal` is the interrupt-and-send path:
   * the user is redirecting the Goal, not stopping it, so it stays active and
   * the message that follows starts its next run. A plain Stop pauses it.
   */
  async interrupt(
    sessionId: string,
    callerWebContentsId?: number,
    expected?: { runtimeEpoch: number; runId: string },
    options: { keepGoal?: boolean } = {},
  ): Promise<void> {
    return this.interruptCurrent(
      sessionId,
      callerWebContentsId,
      expected,
      options.keepGoal === true,
    );
  }

  private async interruptCurrent(
    sessionId: string,
    callerWebContentsId: number | undefined,
    expected: { runtimeEpoch: number; runId: string } | undefined,
    keepGoal: boolean,
    delegated = false,
  ): Promise<void> {
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (
      expected &&
      (entry?.runtimeEpoch !== expected.runtimeEpoch ||
        entry.recorder.outputRunId !== expected.runId ||
        !entry.recorder.hasOpenRun)
    )
      throw new Error("External run changed before cancellation");
    // A plain Stop pauses Host-held follow-ups before the provider is interrupted;
    // interrupt-and-send is the user's own next turn, not a stop, but the run it
    // cuts short must still stop driving the computer.
    const interrupted = this.deps.beforeInterrupt(sessionId, keepGoal);
    if (interrupted) {
      const runId = entry?.recorder.outputRunId;
      const providerTurn = entry?.providerTurn;
      await interrupted;
      this.assertOwner(sessionId, callerWebContentsId);
      if (
        this.sessions.get(sessionId) !== entry ||
        entry?.recorder.outputRunId !== runId ||
        entry?.providerTurn !== providerTurn ||
        (expected && !entry?.recorder.hasOpenRun)
      )
        throw Error("External run changed before cancellation");
    }
    this.deps.memory?.cancel(sessionId);
    if (entry) {
      try {
        entry.finalizeOperations("aborted_streaming");
      } catch (error) {
        entry.outputFailure("interrupt", error);
      }
      entry.toolTurnAbort?.abort("External submission interrupted");
      if (delegated) entry.lifecycle.delegatedStopGeneration++;
      else {
        const generation = ++entry.lifecycle.interruptGeneration;
        for (const queued of entry.queuedTurns) {
          if (queued.generation !== generation) queued.cancel?.();
        }
      }
    }
    const run = this.goals.running(sessionId);
    // Interrupt-and-send (keepGoal) redirects the Goal instead of stopping it.
    if (!keepGoal) {
      if (entry || this.retainedBackgroundOwners.has(sessionId)) {
        this.backgroundWakePaused.add(sessionId);
      }
      if (run && this.goals.isCurrent(run)) {
        this.goals.pause(run, "user_stop", true);
      } else {
        // A background wait has released its live run. Stop must still pause
        // the persisted Goal, or the next completion would silently wake it.
        const goal = this.goals.read(sessionId);
        if (goal && !goal.paused) {
          this.goals.update(sessionId, {
            paused: true,
            expectedGoalId: goal.goalId!,
            expectedRevision: goal.revision!,
          });
        }
      }
    }
    this.goals.stop(sessionId);
    // A CLI result can settle its provider turn before process exit resolves
    // done. User Stop still aborts the open logical Goal in that narrow gap.
    if (
      entry?.lifecycle.goalRunActive &&
      entry.recorder.isTurnFinished &&
      entry.recorder.hasOpenRun
    ) {
      try {
        const terminal = entry.recorder.completeRun("aborted_streaming");
        if (terminal) this.emitSafely(sessionId, terminal);
      } catch (error) {
        entry.outputFailure("goal_stop_terminal", error);
      }
    }
    await this.interruptGoalTurn(sessionId, run);
  }

  private async interruptGoalTurn(
    sessionId: string,
    run = this.goals.running(sessionId),
  ): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || (run && this.goals.running(sessionId) !== run)) return;
    try {
      entry.finalizeOperations("aborted_streaming");
      entry.toolTurnAbort?.abort("External submission interrupted");
      this.deps.cancelApprovals?.(sessionId);
      await entry.session.interrupt();
    } catch (error) {
      // A stopped-but-unreachable provider must be rebuilt on Resume, never
      // reused with a new Goal turn queued behind its stranded turnTail.
      if (this.sessions.get(sessionId) === entry) entry.lifecycle.faulted = true;
      throw error;
    }
  }

  /** Close one session. Safe when there is none. */
  assertOutputRecoveryIdle(
    sessionId: string,
    callerWebContentsId?: number,
    inLifecycle = false,
  ): void {
    this.assertOwner(sessionId, callerWebContentsId);
    if (
      this.isSessionRunning(sessionId) ||
      (!inLifecycle && this.lifecycleTails.has(sessionId)) ||
      this.backgroundWakeups.has(sessionId) ||
      this.deps.backgroundWork?.hasPending(sessionId) ||
      this.deps.backgroundWork?.hasRunning(sessionId)
    )
      throw new Error("Session still has active work");
  }

  /** Close only an idle CLI; preserve its provider resume key and actual Host owner. */
  async quiesceForOutputRecovery(sessionId: string, callerWebContentsId?: number): Promise<void> {
    return this.enqueueLifecycle(sessionId, async () => {
      this.assertOutputRecoveryIdle(sessionId, callerWebContentsId, true);
      const entry = this.sessions.get(sessionId);
      if (!entry) return;
      this.recoveryContinuations.set(sessionId, {
        identity: externalRecoverySessionIdentity(sessionId),
        configuration: entry.continuationConfiguration,
      });
      entry.lifecycle.active = false;
      entry.lifecycle.interruptGeneration++;
      entry.queuedTurns.clear();
      this.sessions.delete(sessionId);
      this.retainedBackgroundOwners.set(sessionId, {
        ownerWebContentsId: entry.ownerWebContentsId,
        cwd: entry.cwd,
        authority: entry.authority,
      });
      this.views.publish(sessionId);
      this.deps.memory?.cancel(sessionId);
      this.goals.stop(sessionId);
      await entry.session.close();
      this.notifySessionStateSafely(sessionId, false, entry.ownerWebContentsId);
      this.assertOutputRecoveryIdle(sessionId, callerWebContentsId, true);
    });
  }

  async stop(sessionId: string, callerWebContentsId?: number): Promise<void> {
    await this.enqueueLifecycle(sessionId, () => {
      // Ownership must be checked after earlier lifecycle work has settled. A
      // renderer can enqueue stop() while start() is awaiting provider startup,
      // before the new entry is visible in `sessions`; checking only at call
      // time would let that queued request close another window's fresh runtime.
      this.assertOwner(sessionId, callerWebContentsId);
      const entry = this.sessions.get(sessionId);
      if (entry) this.cancelQueuedTurns(sessionId, entry);
      return this.stopExclusive(sessionId);
    });
  }

  /** Fence workspace persistence against provider starts and retire the old cwd before it changes. */
  async withWorkspaceMutation<T>(
    sessionId: string,
    operation: (beforePersist?: () => Promise<void>) => Promise<T>,
    callerWebContentsId?: number,
  ): Promise<T> {
    return this.workspaceMutations.mutate(sessionId, () =>
      this.enqueueLifecycle(sessionId, async () => {
        this.assertOwner(sessionId, callerWebContentsId);
        const entry = this.sessions.get(sessionId);
        if (!entry && !this.retainedBackgroundOwners.has(sessionId)) return operation();
        const assertIdle = () => {
          const current = this.sessions.get(sessionId);
          if (
            this.isSessionRunning(sessionId) ||
            this.isRunActive(sessionId) ||
            (current && current.pendingSubmissions > 0) ||
            this.backgroundWakeups.has(sessionId) ||
            this.deps.backgroundWork?.hasPending(sessionId) ||
            this.deps.backgroundWork?.hasRunning(sessionId)
          ) {
            throw new Error("请先停止当前任务并处理排队或后台工作，再切换工作区。");
          }
        };
        assertIdle();
        return operation(async () => {
          this.assertOwner(sessionId, callerWebContentsId);
          assertIdle();
          // The provider and tool closures capture cwd/authority at startup. Keep
          // the old resume binding unchanged: a new cwd must not resume that grant.
          await this.stopExclusive(sessionId);
        });
      }),
    );
  }

  /** Persisted project-trust revocation, including starts still in preflight. */
  async revokeProjectTrust(cwd: string): Promise<void> {
    const cwdKey = this.authorities.revoke(cwd);
    const ids = [
      ...new Map<string, { authority: ExternalRuntimeAuthority }>([
        ...this.retainedBackgroundOwners,
        ...this.sessions,
      ]),
    ]
      .filter(
        ([, entry]) => entry.authority.cwdKey === cwdKey || entry.authority.mainRootKey === cwdKey,
      )
      .map(([sessionId]) => sessionId);
    const failures: unknown[] = [];
    const interrupts: Promise<void>[] = [];
    for (const sessionId of ids) {
      this.deps.memory?.cancel(sessionId);
      const entry = this.sessions.get(sessionId);
      entry?.toolTurnAbort?.abort("Project trust revoked");
      if (entry) {
        entry.lifecycle.interruptGeneration++;
        this.cancelQueuedTurns(sessionId, entry);
        try {
          entry.finalizeOperations("aborted_streaming");
        } catch (error) {
          entry.outputFailure("trust_revoked", error);
        }
        this.abortRecordedRun(sessionId, true);
        // Refuse new Host calls, provider output and approvals before the
        // serialized close can run behind a slow replacement preflight.
        entry.lifecycle.active = false;
        try {
          this.deps.cancelApprovals?.(sessionId);
        } catch (error) {
          failures.push(error);
        }
        try {
          interrupts.push(entry.session.interrupt());
        } catch (error) {
          failures.push(error);
        }
      }
      this.goals.stop(sessionId);
      // Cancel the external CLI immediately, even if stop() is queued behind a
      // slow preflight. The epoch fence prevents that start from recreating it.
      try {
        this.deps.backgroundWork?.dropSession(sessionId);
      } catch (error) {
        failures.push(error);
      }
    }
    const stopped = await Promise.allSettled([
      ...interrupts,
      ...ids.map((sessionId) => this.stop(sessionId)),
    ]);
    failures.push(
      ...stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
    if (failures.length)
      throw new AggregateError(failures, "Could not fully revoke external runtime trust");
  }

  private cancelQueuedTurns(sessionId: string, entry: ExternalRuntimeLiveSession): void {
    if (!entry.queuedTurns.size) return;
    const stopped = Object.assign(
      new Error(`external runtime session was replaced before its queued turn: ${sessionId}`),
      { code: EXTERNAL_RUNTIME_SUBMISSION_STOPPED },
    );
    for (const queued of entry.queuedTurns) queued.cancel?.(stopped);
  }

  /** Close the output boundary before interrupt/close can flush late events. */
  private abortRecordedRun(sessionId: string, closingProvider = false): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.flushOutput();
    if (
      entry.lifecycle.turnActive ||
      (entry.lifecycle.goalRunActive && entry.recorder.hasOpenRun)
    ) {
      const terminalEvent: Extract<StreamEvent, { type: "turn_complete" }> = {
        type: "turn_complete",
        // ACP needs the matched prompt reply to confirm an interruption.
        // Forced teardown cuts off that reply if the physical turn is open.
        reason:
          closingProvider && entry.kind === "acp" && entry.providerTurn
            ? "replay_incomplete"
            : "aborted_streaming",
      };
      try {
        const terminal =
          entry.recorder.onEvent(terminalEvent) ?? entry.recorder.completeRun(terminalEvent.reason);
        if (terminal) this.emitSafely(sessionId, terminal);
      } catch (error) {
        entry.outputFailure("abort_recorded_run", error);
      }
      entry.lifecycle.turnActive = false;
    }
  }

  private async stopExclusive(sessionId: string, preserveBackgroundWork = false): Promise<void> {
    this.deps.memory?.cancel(sessionId);
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      // A failed replacement can leave background work without a live provider.
      // Explicit close must still cancel that work and release its owner fence.
      if (!preserveBackgroundWork && this.retainedBackgroundOwners.has(sessionId)) {
        const cleanupError = await this.releaseHostSession(sessionId);
        if (cleanupError) throw cleanupError;
      }
      return;
    }
    try {
      entry.finalizeOperations("aborted_streaming");
    } catch (error) {
      entry.outputFailure("stop", error);
    }
    entry.toolTurnAbort?.abort("External submission stopped");
    entry.unsubscribeAdmission?.();
    entry.lifecycle.interruptGeneration++;
    entry.queuedTurns.clear();
    this.goals.stop(sessionId);
    // Otherwise app shutdown/deletion can restore a phantom busy turn.
    this.abortRecordedRun(sessionId, true);
    // Invalidate callbacks before awaiting close(): close may itself trigger a
    // final provider event, and a restart can claim the same business id as soon
    // as this method returns.
    entry.lifecycle.active = false;
    if (preserveBackgroundWork) {
      this.retainedBackgroundOwners.set(sessionId, {
        ownerWebContentsId: entry.ownerWebContentsId,
        cwd: entry.cwd,
        authority: entry.authority,
      });
    }
    this.sessions.delete(sessionId);
    this.notifySessionStateSafely(sessionId, false, entry.ownerWebContentsId);
    let closeError: unknown;
    try {
      await entry.session.close();
    } catch (error) {
      closeError = error;
    }
    // A close failure must not skip host cleanup, and a registry cleanup failure
    // must not skip approval cancellation.
    const cleanupError = await this.releaseHostSession(sessionId, preserveBackgroundWork);
    if (closeError) throw closeError;
    if (cleanupError) throw cleanupError;
    dlog("external-runtime", "session.stopped", { sessionId });
  }

  /**
   * Close every session. Must run on app quit: each session holds a child process
   * and a listening port, and neither dies with the parent on Windows.
   */
  async stopAll(): Promise<void> {
    const ids = [
      ...new Set([
        ...this.sessions.keys(),
        ...this.lifecycleTails.keys(),
        ...this.retainedBackgroundOwners.keys(),
      ]),
    ];
    const results = await Promise.allSettled(ids.map((id) => this.stop(id)));
    await this.deps.memory?.dispose();
    this.backgroundWorkUnsubscribe?.();
    this.backgroundWorkUnsubscribe = undefined;
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "failed to stop external runtimes");
  }

  /** Reap every runtime whose renderer disappeared (notably on macOS, where the app stays alive). */
  async stopOwnedBy(ownerWebContentsId: number): Promise<void> {
    const ids = [
      ...new Map<string, { ownerWebContentsId?: number }>([
        ...this.retainedBackgroundOwners,
        ...this.sessions,
      ]),
    ]
      .filter(([, entry]) => entry.ownerWebContentsId === ownerWebContentsId)
      .map(([sessionId]) => sessionId);
    await Promise.allSettled(ids.map((sessionId) => this.stop(sessionId)));
  }
}
