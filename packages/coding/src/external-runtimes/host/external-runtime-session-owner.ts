import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
import { EXTERNAL_RUNTIME_SUBMISSION_STOPPED } from "./external-runtime-rpc.js";
import {
  ExternalRuntimeAuthorities,
  type ExternalRuntimeAuthority,
} from "./external-runtime-authority.js";
import { liveExternalRuntimeProfileCurrent } from "./external-runtime-profile.js";
import { type ExternalNativeRuntimePolicy } from "./external-runtime-native-policy.js";
import { ExternalRuntimeWorkspaceGate } from "./external-runtime-workspace-gate.js";
import { assertExternalSubmission } from "./external-runtime-run-envelope.js";
import { dlog } from "./log.js";
import { type QueuedSubmissionReplay } from "./external-runtime-turn-queue.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import { delegatedWorkGeneration, stopDelegatedWork } from "./external-runtime-delegated-work.js";
import type { ExternalRuntimeSessionView } from "./external-runtime-control.js";
import { ExternalRuntimeViews } from "./external-runtime-views.js";
import { ExternalRuntimeToolPresets } from "./external-runtime-tool-presets.js";
import { type ExternalRuntimeSubmissionHooks } from "./external-runtime-main-callbacks.js";
import { type ExternalRuntimeSession } from "../index.js";
import { type StreamEvent, isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import {
  needsIndependentOutput,
  BackgroundContinuationController,
  type BackgroundResultDelivery,
} from "@cjhyy/code-shell-core/extension/host";
import {
  scheduleBackgroundWake,
  type BackgroundWakeResult,
} from "./external-runtime-background-wake.js";
import { logBackgroundWakeSkip } from "./external-runtime-background-wake-reason.js";
import {
  createRuntimeLaunchResolver,
  needsRuntimeLaunchRenewal,
} from "./external-runtime-launch.js";
import { ColdSessionOutput, type ExternalRuntimeTurnOutcome } from "./external-runtime-state.js";
import { type RecoveredExternalRuntimeContinuation } from "./external-runtime-continuation.js";
import {
  ExternalRuntimeGoals,
  type ExternalGoalExtension,
  type ExternalGoalUpdate,
} from "./external-runtime-goals.js";
import {
  externalRuntimeConfigurationKey,
  externalRuntimeRoutingKey,
} from "./external-runtime-configuration-key.js";
import type { ExternalRuntimeLifecycleDeps } from "./external-runtime-service-deps.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";

/** The live Sessions, their Goals, views and background continuations. */
export abstract class ExternalRuntimeSessionOwner {
  protected readonly sessions = new Map<string, ExternalRuntimeLiveSession>();
  protected readonly submissionTargets = new WeakMap<ExternalRuntimeSession, string>();

  submissionTarget(session: ExternalRuntimeSession): string | undefined {
    return this.submissionTargets.get(session);
  }
  /** Serializes start/stop for one business id, including concurrent IPC calls. */
  protected readonly lifecycleTails = new Map<string, Promise<void>>();
  protected readonly admissionTails = new Map<string, Promise<void>>();
  /** Refuse starts carrying a cwd captured while a workspace mutation is pending. */
  protected readonly workspaceMutations = new ExternalRuntimeWorkspaceGate();
  /** At most one notification-drain continuation may be scheduled per Session. */
  protected readonly backgroundWakeups = new Set<string>();
  /** User Stop belongs to the business Session, including physical runtime replacements. */
  protected readonly backgroundWakePaused = new Set<string>();
  protected readonly recoveryContinuations = new Map<
    string,
    RecoveredExternalRuntimeContinuation
  >();
  /** Keep business-session custody while its physical runtime is being replaced. */
  protected readonly retainedBackgroundOwners = new Map<
    string,
    { ownerWebContentsId?: number; cwd: string; authority: ExternalRuntimeAuthority }
  >();
  /** Fences starts already awaiting executable/environment preparation at revocation. */
  protected readonly authorities: ExternalRuntimeAuthorities;
  protected backgroundWorkUnsubscribe?: () => void;
  protected readonly prepareRuntimeLaunch: ReturnType<typeof createRuntimeLaunchResolver>;
  protected readonly goals: ExternalRuntimeGoals;
  protected readonly toolPresets: ExternalRuntimeToolPresets;
  protected readonly goalEventScopes = new Map<string, (event: StreamEvent) => void>();
  protected readonly views = new ExternalRuntimeViews((sessionId) => ({
    entry: this.sessions.get(sessionId),
    retained: this.retainedBackgroundOwners.get(sessionId),
  }));
  protected runtimeEpochs = 0;

  constructor(
    protected readonly deps: ExternalRuntimeLifecycleDeps,
    protected readonly nativePolicy: ExternalNativeRuntimePolicy,
  ) {
    this.toolPresets = new ExternalRuntimeToolPresets(
      deps.immediateDelegation,
      deps.mimiSessionsRead,
      deps.mimi?.manager,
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
  protected withGoalOutput<T>(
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
  protected isSessionRunning(sessionId: string): boolean {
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
    this.assertWindow(callerWebContentsId);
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
    this.assertWindow(callerWebContentsId);
    return this.goals.get(sessionId);
  }

  async updateGoal(sessionId: string, patch: ExternalGoalUpdate, callerWebContentsId?: number) {
    this.deps.captureHistoryWrite(sessionId);
    this.assertWindow(callerWebContentsId);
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
        { text: this.goals.resumeTask(sessionId), injected: true },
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
    this.assertWindow(callerWebContentsId);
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
    this.assertWindow(callerWebContentsId);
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
    this.assertWindow(ownerId);
    const entry = this.sessions.get(request.sessionId);
    return (
      entry !== undefined &&
      !entry.lifecycle.faulted &&
      !entry.session.launchOutdated &&
      !needsRuntimeLaunchRenewal(entry.admission) &&
      this.runtimeAdmissionCurrent(entry) &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.routingKey === this.routingKey(request) &&
      liveExternalRuntimeProfileCurrent(entry, request)
    );
  }

  protected async authorizeStart(startAuthority: string | undefined): Promise<void> {
    if (startAuthority !== undefined) await this.deps.mainCallbacks!.authorizeStart(startAuthority);
  }

  protected hasLocalStartAuthority(request: ExternalRuntimeStartRequest): boolean {
    return this.deps.isLocalRuntimeOwner
      ? request.startAuthority !== undefined && this.deps.isLocalRuntimeOwner(request)
      : request.startAuthority === undefined;
  }

  protected ownerClosed(request: ExternalRuntimeStartRequest): boolean {
    const id = request.ownerWebContentsId;
    return id !== undefined && this.deps.ownerAlive?.(id) === false;
  }

  /** Any window may act on a Session it can see; the Host checks that. A closed one may not. */
  protected assertWindow(callerWebContentsId?: number): void {
    if (callerWebContentsId !== undefined && this.deps.ownerAlive?.(callerWebContentsId) === false)
      throw new Error("external runtime owner window is closed");
  }

  /** Moving its workspace or repairing its record stays with the window running it. */
  protected assertOwner(sessionId: string, callerWebContentsId?: number): void {
    if (callerWebContentsId === undefined) return; // trusted main-process caller
    const entry = this.sessions.get(sessionId) ?? this.retainedBackgroundOwners.get(sessionId);
    // An existing ownerless session was created by trusted main-process code;
    // renderer IPC must not claim it merely because its owner field is absent.
    if (entry && entry.ownerWebContentsId !== callerWebContentsId) {
      throw new Error(`external runtime session is owned by another window: ${sessionId}`);
    }
  }

  protected enqueueLifecycle<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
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
  protected acquireSubmission(sessionId: string): (() => void) | Promise<() => void> {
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

  protected async enqueueRuntimeStart(
    sessionId: string,
    operation: () => Promise<ExternalRuntimeSession>,
  ): Promise<ExternalRuntimeSession> {
    this.workspaceMutations.assertAvailable(sessionId);
    return this.enqueueLifecycle(sessionId, operation);
  }

  /** One long-lived producer for cold Session output (see ColdSessionOutput). */
  protected readonly coldOutput = new ColdSessionOutput();

  protected emitSafely(sessionId: string, event: StreamEvent): void {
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
  protected awaitsBackground(sessionId: string): boolean {
    const work = this.deps.backgroundWork;
    return work?.hasRunning(sessionId) === true && !work.hasPending(sessionId);
  }

  protected notifySessionStateSafely(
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

  protected readonly routingKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeRoutingKey(request, this.areHostToolsEnabled());
  protected readonly configurationKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeConfigurationKey(
      request,
      this.areHostToolsEnabled(),
      this.deps.mimi?.manager.catalog,
    );

  protected submissionConfiguration(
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

  protected runtimeAdmissionCurrent(entry: Pick<ExternalRuntimeLiveSession, "admission">): boolean {
    try {
      entry.admission?.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  protected authorityStillCurrent(cwd: string, authority: ExternalRuntimeAuthority): boolean {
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
  protected async releaseHostSession(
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
      this.goals.releaseWait(sessionId);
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
  protected maybeWakeForBackgroundWork(sessionId: string): void {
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

  protected backgroundContinuation(sessionId: string, automatic = true) {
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

  protected async wakeForBackgroundWork(sessionId: string): Promise<BackgroundWakeResult> {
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

  /** Queued turns an interrupt has not already cancelled. */
  protected queuedTurns(entry: {
    queuedTurns: Set<{ generation: number; countAsUserTurn: boolean }>;
    lifecycle: { interruptGeneration: number };
  }): number {
    let count = 0;
    for (const { generation, countAsUserTurn } of entry.queuedTurns)
      if (countAsUserTurn && generation === entry.lifecycle.interruptGeneration) count += 1;
    return count;
  }

  /** The Session has an open provider run (including Goal turns). */
  protected isRunActive(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return Boolean(entry?.lifecycle.active && entry.recorder.hasOpenRun);
  }

  protected cancelQueuedTurns(sessionId: string, entry: ExternalRuntimeLiveSession): void {
    if (!entry.queuedTurns.size) return;
    const stopped = Object.assign(
      new Error(`external runtime session was replaced before its queued turn: ${sessionId}`),
      { code: EXTERNAL_RUNTIME_SUBMISSION_STOPPED },
    );
    for (const queued of entry.queuedTurns) queued.cancel?.(stopped);
  }

  /** Close the output boundary before interrupt/close can flush late events. */
  protected abortRecordedRun(sessionId: string, closingProvider = false): void {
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

  // Implemented by the layers above.
  abstract send(
    sessionId: string,
    input: DesktopExternalRuntimeTurnInput | string,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    submission?: string,
  ): Promise<ExternalRuntimeTurnOutcome>;
  protected abstract submit(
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
  ): Promise<ExternalRuntimeTurnOutcome>;
  protected abstract interruptCurrent(
    sessionId: string,
    callerWebContentsId: number | undefined,
    expected: { runtimeEpoch: number; runId: string } | undefined,
    keepGoal: boolean,
    delegated?: boolean,
  ): Promise<void>;
  protected abstract interruptGoalTurn(
    sessionId: string,
    run?: ReturnType<ExternalRuntimeGoals["running"]>,
  ): Promise<void>;
}
