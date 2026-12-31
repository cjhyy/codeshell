import { withExternalProviderTurn } from "./external-runtime-approval-turn.js";
import { randomUUID } from "node:crypto";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core/extension";
import type {
  GoalConfig,
  BackgroundResultDelivery,
  HistoryAttachmentInput,
} from "@cjhyy/code-shell-core/extension/host";
import {
  ExternalRuntimeSteerRejected,
  UnknownExternalRuntimeDelivery,
  type ExternalRuntimeTurnInput,
} from "../index.js";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import {
  EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN,
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  externalTargetChanged,
  EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
} from "./external-runtime-rpc.js";
import { type ExternalRuntimeAuthority } from "./external-runtime-authority.js";
import { goalReplyQuestionDigest } from "./external-runtime-goal-attention.js";
import {
  ExternalAccountingOwnershipError,
  ExternalRuntimeOperationRun,
} from "./external-runtime-operations.js";
import { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";
import {
  announcesUserMessage,
  externalRunTrigger,
  type SessionRunTrigger,
} from "./external-runtime-run-envelope.js";
import { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
import { startExternalRuntimeTrace } from "./external-runtime-tracing.js";
import { persistedExternalRuntimeProfile } from "./external-runtime-profile.js";
import { dlog } from "./log.js";
import type { ExternalGoalRun, ExternalRuntimeGoals } from "./external-runtime-goals.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import {
  externalInputDigest,
  runningGoalReplyDigest,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-receipt.js";
import type { ExternalRuntimeLifecycleDeps } from "./external-runtime-service-deps.js";
import { readExternalRuntimeBinding } from "./external-runtime-binding.js";
import {
  assertCurrentAcpBinding,
  conversationConfirmed,
  persistConfirmedRuntimeBinding,
} from "./external-runtime-binding-commit.js";
import { bindingTarget } from "./external-runtime-binding-identity.js";
import { missedConversation } from "./external-runtime-catch-up.js";
import type { ExternalRuntimeSubmissionHooks } from "./external-runtime-main-callbacks.js";
import type { GoalReplyIntent, RecordedRunningGoalReply } from "./external-runtime-state.js";
import type { ExternalRuntimeToolPresets } from "./external-runtime-tool-presets.js";

/** A running Goal may take its reply now or on the next provider turn.
 * Only a definite refusal can restore the reply for that same Goal. */
export function deliverRunningGoalReply(
  goals: ExternalRuntimeGoals,
  entry: ExternalRuntimeLiveSession,
  run: ExternalGoalRun,
  sessionId: string,
  replyTurnId: string,
  operationId: string,
) {
  const confirm = () => {
    try {
      entry.recorder.markGoalReplyDelivered(replyTurnId);
    } catch (error) {
      dlog("external-runtime", "goal.delivery_receipt_failed", {
        sessionId,
        error: String(error),
      });
    }
  };
  run.confirmUserReplyDelivery = confirm;
  const reply = run.unreadUserReply;
  const steer = entry.session.steer;
  if (steer && reply) {
    // Dispatch or its result may outlive the provider round. Remove this
    // operation from the continuation input before invoking the provider.
    run.unreadUserReply = undefined;
    void steer
      .call(
        entry.session,
        "The user answered your Goal question: " + JSON.stringify(reply),
        operationId,
      )
      .then(confirm, (error) => {
        if (
          error instanceof ExternalRuntimeSteerRejected &&
          goals.running(sessionId) === run &&
          run.confirmUserReplyDelivery === confirm
        )
          run.unreadUserReply = reply;
      });
  }
}

export type DesktopExternalRuntimeTurnInput = ExternalRuntimeTurnInput & {
  /** Logical target returned by ensure; unchanged by compatible process replacements. */
  submissionTarget?: string;
  /** Private ingress alias for the existing host-supplied client message ID. */
  operationId?: string;
  sessionInputToken?: string;
  goal?: string | GoalConfig;
  /** Reserved mobile creation (null) or replacement. Never provider input. */
  mobileGoalBase?: { goalId: string; revision: number } | null;
  disableGoal?: boolean;
  goalReplyKey?: string;
  /** Authenticated mobile device supplied by Main for parked consent. */
  goalConsentDeviceId?: string;
  /** Trusted host projection of materialized attachments; never vendor input. */
  transcriptContent?: string;
  /** Host observation label; never forwarded into vendor CLI input. */
  modelTraceSource?: string;
  /**
   * Why it runs (`session_started.trigger`); defaults to "user" unless
   * `injected`. A "host_message" (Mimi, another Session) needs `displayText`.
   */
  trigger?: SessionRunTrigger;
};

/** Main's staging proof only travels to the first durable user record. */
export type ExternalRuntimeInputWithHistory = DesktopExternalRuntimeTurnInput & {
  historyAttachments?: HistoryAttachmentInput;
  /** Supplied by Host when provider input contains transient context. */
  omitTraceContent?: true;
};

interface ExternalRuntimeTurnAdmission {
  sessionId: string;
  entry: ExternalRuntimeLiveSession;
  callerWebContentsId?: number;
  expectedGoal?: { goalId: string; revision: number; resumePaused?: true };
  goalWrite?: ReturnType<ExternalRuntimeGoals["captureWrite"]>;
  hooks?: ExternalRuntimeSubmissionHooks;
  initialBackground?: () => BackgroundResultDelivery | undefined;
  acceptedGeneration: number;
  deps: Pick<
    ExternalRuntimeLifecycleDeps,
    | "admitRun"
    | "operationLedger"
    | "assertRunAdmissible"
    | "captureHistoryWrite"
    | "userTurnStarted"
    | "openProviderTurn"
    | "backgroundWork"
    | "titles"
    | "creation"
    | "writeBinding"
  >;
  goals: ExternalRuntimeGoals;
  toolPresets: ExternalRuntimeToolPresets;
  isCurrent(): boolean;
  assertWorkspaceAvailable(): void;
  assertWindow(id?: number): void;
  runtimeAdmissionCurrent(entry: ExternalRuntimeLiveSession): boolean;
  authorityStillCurrent(cwd: string, authority: ExternalRuntimeAuthority): boolean;
  stopRuntime(): Promise<void>;
  refreshGoal(): void;
  restoreBackgroundWake(): void;
  resolveInput(): ExternalRuntimeInputWithHistory | undefined;
  resumeQueued(): Promise<ExternalRuntimeTurnOutcome>;
  acknowledgeInput: ExternalRuntimeSubmissionHooks["accepted"];
  onReplay(): void;
  onAccountingRejected(): void;
  releaseAdmission(): void;
  withGoalOutput<T>(id: string, publish: (event: StreamEvent) => void, operation: () => T): T;
  emitSafely(id: string, event: StreamEvent): void;
  interruptGoalTurn(id: string, goal: ExternalGoalRun): Promise<void>;
  abortRecordedRun(id: string): void;
  backgroundContinuation(
    id: string,
    automatic: boolean,
  ): { claim(): BackgroundResultDelivery | undefined } | undefined;
  awaitsBackground(id: string): boolean;
}

/** One admission slot and the provider rounds driven by the accepted input. */
export async function runTurnExclusive({
  sessionId,
  entry,
  callerWebContentsId,
  expectedGoal,
  goalWrite,
  hooks,
  initialBackground,
  acceptedGeneration,
  deps,
  goals,
  toolPresets,
  isCurrent,
  assertWorkspaceAvailable,
  assertWindow,
  runtimeAdmissionCurrent,
  authorityStillCurrent,
  stopRuntime,
  refreshGoal,
  restoreBackgroundWake,
  resolveInput,
  resumeQueued,
  acknowledgeInput,
  onReplay,
  onAccountingRejected,
  releaseAdmission,
  withGoalOutput,
  emitSafely,
  interruptGoalTurn,
  abortRecordedRun,
  backgroundContinuation,
  awaitsBackground,
}: ExternalRuntimeTurnAdmission): Promise<ExternalRuntimeTurnOutcome> {
  let turnInput: ExternalRuntimeInputWithHistory;
  // Re-confirming after a completed turn must keep the persona evidence the
  // thread was started with; described runtimes record none (see start).
  const target = {
    ...bindingTarget(entry.kind, entry.cwd, entry.model, entry.admission),
    ...(entry.admission || entry.profileBasis === undefined
      ? {}
      : { profileBasis: entry.profileBasis }),
  };
  // A delegated stop only targets the preceding captured run.
  const stopGeneration = entry.lifecycle.delegatedStopGeneration;
  const interrupted = () =>
    acceptedGeneration !== entry.lifecycle.interruptGeneration ||
    stopGeneration !== entry.lifecycle.delegatedStopGeneration;
  const assertBindingHistoryCurrent = deps.captureHistoryWrite(sessionId);
  // One live run per Session: Main refuses while the native worker still runs it.
  entry.admission?.signal?.throwIfAborted();
  if (!isCurrent()) return resumeQueued();
  try {
    if (deps.assertRunAdmissible) await deps.assertRunAdmissible(sessionId);
  } catch (error) {
    entry.admission?.signal?.throwIfAborted();
    if (isCurrent()) throw error;
  }
  entry.admission?.signal?.throwIfAborted();
  if (!isCurrent()) return resumeQueued();
  if (interrupted()) return { ok: false, reason: "aborted_streaming", streamed: true };
  const admittedOver = entry.recorder.persistedRunId;
  const config = entry.continuationConfiguration;
  // An idle executor may still have the previous window's permissions. Host
  // submissions without a window own a separate per-task mode and beforeInput check.
  const mode = config.permissionMode ?? "default";
  // A foreground send rechecks the actual executor as this turn's choice.
  const settings =
    initialBackground || callerWebContentsId !== undefined
      ? await deps.admitRun?.({
          sessionId,
          version: 3,
          requested: {
            planMode: config.planMode,
          },
          ...(initialBackground ? { hostMode: mode } : { identityOnly: true }),
        })
      : undefined;
  if (settings) {
    const { model, modelExplicit, storedPermission } = settings.admission;
    const expected = storedPermission === "auto" ? "default" : storedPermission;
    if (
      ((modelExplicit || settings.admission.modelCleared) && model !== entry.modelKey) ||
      (expected === "plan"
        ? !config.planMode
        : expected && mode !== expected && !config.planMode && mode !== "dontAsk") ||
      !isCurrent() ||
      interrupted()
    )
      throw externalTargetChanged();
  }
  const resolved = resolveInput();
  if (!resolved) return { ok: true, reason: "completed", streamed: true };
  turnInput = resolved;
  if (hooks) {
    await hooks.beforeInput();
    entry.admission?.signal?.throwIfAborted();
    assertWindow(callerWebContentsId);
    if (!isCurrent()) return resumeQueued();
    if (!entry.lifecycle.active || interrupted())
      throw Object.assign(new Error("External submission owner changed before input"), {
        code: EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
      });
  }
  if (!runtimeAdmissionCurrent(entry) || !authorityStillCurrent(entry.cwd, entry.authority)) {
    entry.admission?.signal?.throwIfAborted();
    await stopRuntime();
    throw new Error("External runtime authority changed; start a newly authorized runtime");
  }
  const assertCurrentProfile = () => {
    if (persistedExternalRuntimeProfile(sessionId) !== entry.profileKey)
      throw externalTargetChanged();
  };
  assertCurrentProfile();
  const digest = (input: DesktopExternalRuntimeTurnInput) =>
    externalInputDigest(input, entry.submissionConfiguration, expectedGoal);
  const registerAcceptedTask = (operationId: string) =>
    entry.recorder
      .registerReady(deps.creation, operationId)
      .catch((error) => deps.creation?.failed(error));
  const replaySubmission = () => {
    if (entry.recorder.stagedGoalOperation(turnInput.clientMessageId)?.sourceRunId) return;
    const receipt = entry.recorder.submissionReceipt(turnInput, digest(turnInput));
    if (receipt) {
      onReplay();
      if (receipt.ok) acknowledgeInput(receipt.receipt);
    }
    return receipt;
  };
  const existing = replaySubmission();
  if (existing && !entry.recorder.stagedGoalOperation(turnInput.clientMessageId)) {
    if (
      existing.receipt &&
      existing.reason !== "replay_incomplete" &&
      entry.recorder.creation?.occurrence === existing.receipt.operationId
    )
      await registerAcceptedTask(existing.receipt.operationId);
    return existing;
  }
  if (entry.kind === "acp") {
    try {
      assertCurrentAcpBinding(sessionId, target, entry.session.runtimeSessionId);
    } catch (error) {
      await stopRuntime().catch((cause) =>
        dlog("external-runtime", "binding.cleanup_failed", { error: String(cause), sessionId }),
      );
      throw error;
    }
  }
  const expectedGoalMatches = () => {
    if (!expectedGoal) return true;
    const current = goals.read(sessionId);
    const resume = expectedGoal.resumePaused === true;
    const matches =
      (current?.paused === true) === resume &&
      current?.goalId === expectedGoal.goalId &&
      current?.revision === expectedGoal.revision;
    // A stale internal wake can quietly retire. A delegated submission must
    // tell its caller that no input was accepted, even before the first event.
    const delegated = hooks && turnInput.clientMessageId && !turnInput.injected && !goalWrite;
    if (
      (!matches && (resume || delegated)) ||
      (resume && (turnInput.injected || turnInput.disableGoal || turnInput.goal || goalWrite))
    )
      throw Object.assign(new Error("Goal changed. Refresh the session."), {
        code: EXTERNAL_RUNTIME_TARGET_CHANGED,
      });
    if (!matches && goalWrite) throw Error("Goal changed. Refresh the session.");
    return matches;
  };
  if (!expectedGoalMatches()) return { ok: true, reason: "completed", streamed: true };
  if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
  // A failed physical start may still produce delayed notifications. It
  // cannot be reused by a previously queued logical submission; ensure()
  // must replace the failed process before another request is accepted.
  if (entry.lifecycle.faulted)
    return {
      ok: false,
      reason: "model_error",
      streamed: true,
      text: "External runtime failed; start a replacement before sending again.",
    };
  const inputGoal = () => {
    const inheritedGoal = goals.read(sessionId);
    if (
      !turnInput.disableGoal &&
      (turnInput.goal !== undefined || (inheritedGoal && !inheritedGoal.paused)) &&
      !entry.goalToolsAvailable
    ) {
      throw new Error("External goals require host tools and execution mode, not plan mode");
    }
    const openReplyKey = goalReplyKey(inheritedGoal, goals.pendingQuestion(sessionId));
    const replyKey = !turnInput.injected ? openReplyKey : undefined;
    if (turnInput.sessionInputToken && replyKey && !turnInput.goalReplyKey)
      throw Object.assign(new Error("Answer the current Goal question explicitly."), {
        code: EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN,
      });
    if (turnInput.goalReplyKey !== undefined && turnInput.goalReplyKey !== replyKey)
      throw new Error("This Goal question is no longer open.");
    return { inheritedGoal, openReplyKey, replyKey };
  };
  // Reject duplicate or stale input before the Main-side user turn setup.
  const originalGoal = inputGoal();
  let { inheritedGoal } = originalGoal;
  const { replyKey } = originalGoal;
  if (goalWrite && originalGoal.openReplyKey) throw Error("Goal changed. Refresh the session.");
  const questionDigest = originalGoal.openReplyKey
    ? goalReplyQuestionDigest(originalGoal.openReplyKey)
    : undefined;
  const stagedReply = questionDigest ? entry.recorder.stagedGoalReply(questionDigest) : undefined;
  if (
    (stagedReply && !replyKey) ||
    (!stagedReply && questionDigest && entry.recorder.hasRecordedGoalQuestion(questionDigest))
  )
    throw new Error("A response is already recorded for this Goal question.");
  let replyIntent: GoalReplyIntent | undefined;
  if (replyKey && questionDigest) {
    const operationId =
      turnInput.clientMessageId ??
      (stagedReply?.deviceId === undefined ? stagedReply?.operationId : undefined) ??
      randomUUID();
    // Fence the input and provider configuration as well as the question.
    // A new process can have the same configuration under a new epoch.
    const inputDigest = stagedReply?.sourceRunId
      ? runningGoalReplyDigest(
          replyKey,
          turnInput.text,
          operationId,
          turnInput.goalConsentDeviceId,
          entry.submissionConfiguration,
        )
      : digest({ ...turnInput, clientMessageId: operationId })!;
    replyIntent = {
      operationId,
      questionDigest,
      inputDigest,
      deviceId: turnInput.goalConsentDeviceId,
      decision:
        turnInput.goalConsentDeviceId &&
        (turnInput.text === "Agree" || turnInput.text === "Disagree")
          ? turnInput.text
          : undefined,
    };
    if (
      stagedReply &&
      (stagedReply.operationId !== operationId ||
        stagedReply.inputDigest !== inputDigest ||
        stagedReply.deviceId !== replyIntent.deviceId ||
        (stagedReply.sourceRunId &&
          (turnInput.attachments?.length ||
            turnInput.goal !== undefined ||
            turnInput.disableGoal ||
            turnInput.transcriptContent !== undefined ||
            (turnInput.displayText !== undefined && turnInput.displayText !== turnInput.text))))
    )
      throw new Error("A different response is already recorded for this Goal question.");
    turnInput = { ...turnInput, clientMessageId: operationId };
  }
  const assertAdmissionCurrent = () => {
    assertWindow(callerWebContentsId);
    assertWorkspaceAvailable();
    deps.captureHistoryWrite(sessionId);
    entry.admission?.signal?.throwIfAborted();
    if (
      !isCurrent() ||
      !entry.lifecycle.active ||
      interrupted() ||
      !runtimeAdmissionCurrent(entry) ||
      !authorityStillCurrent(entry.cwd, entry.authority)
    )
      throw new Error("External submission authority changed during input setup");
    assertCurrentProfile();
  };
  const recheckReply = () => {
    assertAdmissionCurrent();
    const current = inputGoal();
    if (current.replyKey !== replyKey) throw new Error("This Goal question is no longer open.");
    inheritedGoal = current.inheritedGoal;
  };
  if (!turnInput.injected) {
    const setup = deps.userTurnStarted?.(sessionId);
    if (setup) {
      await setup;
      if (!isCurrent()) return resumeQueued();
      if (interrupted()) return { ok: false, reason: "aborted_streaming", streamed: true };
      if (hooks) await hooks.beforeInput();
    }
    assertAdmissionCurrent();
    const receipt = replaySubmission();
    if (receipt && !stagedReply) return receipt;
    if (!expectedGoalMatches()) return { ok: true, reason: "completed", streamed: true };
    recheckReply();
  }
  if (!stagedReply) entry.recorder.assertNewSubmission(turnInput);

  const resumes = !turnInput.injected && entry.goalToolsAvailable;
  const initialGoalEvents: StreamEvent[] = [];
  const startGoal = (publish: (event: StreamEvent) => void) =>
    withGoalOutput(sessionId, publish, () =>
      goals.start(
        sessionId,
        turnInput.goal,
        turnInput.disableGoal,
        resumes,
        goalWrite,
        expectedGoal?.resumePaused ? expectedGoal : undefined,
      ),
    );
  // A reply must first be journaled, then close the question, then resume
  // the Goal. Other turns retain their ordinary Goal initialization.
  let goalRun = replyKey ? undefined : startGoal((event) => initialGoalEvents.push(event));
  // Only a fresh user submission can settle the paused version it saw.
  // A provider interrupted by Pause has no authority over that revision.
  const pausedGoal =
    !goalRun && resumes && !turnInput.disableGoal && inheritedGoal?.paused
      ? inheritedGoal
      : undefined;
  let logicalRunId: string | undefined;
  const publishGoalOutput = (event: StreamEvent) => {
    if (
      !logicalRunId ||
      entry.recorder.outputRunId !== logicalRunId ||
      !entry.recorder.isCurrentOutputOwner
    )
      return;
    try {
      entry.flushOutput();
      emitSafely(sessionId, entry.recorder.recordControlOutput(event));
    } catch (error) {
      entry.outputFailure("goal_output", error, { afterTerminal: "ignore" });
    }
  };
  entry.lifecycle.goalRunActive = goalRun !== undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = () => {
    const currentGoal = goalRun;
    if (!currentGoal || !goals.isCurrent(currentGoal)) return;
    deadlineTimer = setTimeout(
      () => {
        if (!goals.isCurrent(currentGoal)) return;
        if (goals.remainingTime(currentGoal) > 0) return armDeadline();
        withGoalOutput(sessionId, publishGoalOutput, () => goals.pause(currentGoal, "time_budget"));
        void interruptGoalTurn(sessionId, currentGoal).catch((error) => {
          entry.lifecycle.faulted = true;
          dlog("external-runtime", "goal.interrupt_failed", {
            sessionId,
            error: String(error),
          });
        });
      },
      Math.min(2_147_483_647, goals.remainingTime(currentGoal)),
    );
    deadlineTimer.unref?.();
  };
  armDeadline();
  const {
    operationId: _operationId,
    sessionInputToken: _sessionInputToken,
    historyAttachments,
    goal: _goal,
    mobileGoalBase: _mobileGoalBase,
    disableGoal: _disableGoal,
    goalReplyKey: _goalReplyKey,
    goalConsentDeviceId: _goalConsentDeviceId,
    modelTraceSource: _modelTraceSource,
    omitTraceContent,
    trigger: _trigger,
    ...providerInput
  } = turnInput;
  const withBackground = (text: string, background?: string) =>
    background ? `${text}\n\n<system-reminder>\n${background}\n</system-reminder>` : text;
  const firstProviderInput = (): ExternalRuntimeTurnInput => {
    const goalInstruction = goalRun
      ? goals.instruction(goalRun)
      : pausedGoal && goals.pausedInstruction(pausedGoal);
    return goalInstruction
      ? { ...providerInput, text: `${providerInput.text}\n\n${goalInstruction}` }
      : providerInput;
  };
  let bindingSaved = false;
  const saveBinding = () => {
    if (bindingSaved) return;
    bindingSaved = persistConfirmedRuntimeBinding(
      sessionId,
      { ...target, seenRunId: entry.seenRunId },
      entry.session,
      deps.writeBinding,
      () => {
        assertBindingHistoryCurrent();
        entry.admission?.assertCurrent();
        entry.recorder.assertBindingOwner();
        if (
          !isCurrent() ||
          !entry.lifecycle.active ||
          !authorityStillCurrent(entry.cwd, entry.authority)
        ) {
          throw new Error("External runtime authority changed before binding confirmation");
        }
      },
    );
  };
  /** The provider has this run, however it ends: no later turn may tell it again. */
  const markDelivered = () => {
    if (entry.seenRunId === logicalRunId) return;
    entry.seenRunId = logicalRunId;
    // An existing binding follows at once. A new one waits for an accepted or finished message.
    if (readExternalRuntimeBinding(sessionId)?.runtimeSessionId === entry.session.runtimeSessionId)
      saveBinding();
  };
  let nextInput = firstProviderInput();
  let confirmContinuationReply: (() => void) | undefined;
  let finalOutcome: ExternalRuntimeTurnOutcome | undefined;
  let providerRound = 0;
  const runProviderRounds = async (): Promise<ExternalRuntimeTurnOutcome> => {
    try {
      while (true) {
        const acceptingReply = providerRound === 0 && replyIntent !== undefined;
        entry.lifecycle.turnActive = !acceptingReply;
        let prepared = false;
        // A round refused before it touches the journal lost no output: the sender
        // hears why, and what the Session already recorded stays usable.
        let writingOutput = false;
        let endProviderTurn: (() => Promise<void>) | undefined;
        let trace: ReturnType<typeof startExternalRuntimeTrace>;
        let background = providerRound === 0 ? initialBackground?.() : undefined;
        try {
          const physicalTurn = Symbol("provider-turn");
          const toolProfile = toolPresets.profile(
            sessionId,
            entry.continuationConfiguration.toolProfile,
          );
          entry.profileControl = toolProfile
            ? new ExternalRuntimeProfileControl(
                toolProfile,
                () =>
                  isCurrent() &&
                  entry.lifecycle.active &&
                  entry.lifecycle.turnActive &&
                  entry.providerTurn === physicalTurn &&
                  !interrupted(),
                () =>
                  entry.session.interrupt().catch(async () => {
                    entry.lifecycle.faulted = true;
                    await entry.session.close();
                  }),
              )
            : undefined;
          if (providerRound > 0) {
            background = backgroundContinuation(sessionId, false)?.claim();
            nextInput = {
              ...nextInput,
              text: withBackground(nextInput.text, background?.message),
            };
            if (!isCurrent() || !entry.lifecycle.active || interrupted())
              return entry.recorder.finishIfMissing();
          }
          entry.toolTurnAbort = new AbortController();
          // The live recorder already committed this user projection in the
          // preceding run. Close the still-open question before adopting that
          // same transcript identity as the resumed provider run.
          let resumedReply: RecordedRunningGoalReply | undefined;
          if (acceptingReply && stagedReply?.sourceRunId) {
            const user = entry.recorder.recordedRunningReplyRow(stagedReply, turnInput.text);
            if (deps.openProviderTurn)
              endProviderTurn = await deps.openProviderTurn(sessionId, entry.toolTurnAbort.signal);
            if (hooks) await hooks.beforeInput();
            recheckReply();
            if (!goals.userReplied(sessionId, replyKey, stagedReply.runId))
              throw new Error("Could not close this Goal question.");
            resumedReply = { claim: stagedReply, user };
          }
          if (settings && providerRound === 0) {
            await settings.assertCurrent();
            assertAdmissionCurrent();
          }
          // Setup awaited after the admission above. A worker run that began
          // meanwhile owns the output journal; claiming runId would orphan it.
          let missed: string | undefined;
          if (providerRound === 0) {
            if (deps.assertRunAdmissible) await deps.assertRunAdmissible(sessionId);
            assertAdmissionCurrent();
            if (entry.recorder.persistedRunId !== admittedOver)
              throw new Error("该会话正在执行另一轮任务，请等待本轮结束或先停止后再发送。");
            if (entry.addsHistory && entry.seenRunId !== admittedOver) {
              // From disk: this recorder has not seen what another engine wrote.
              const { transcript } = new SessionManager().resume(sessionId);
              // A staged Goal reply is recorded already, but it is what this run delivers.
              const events = transcript.getEvents().filter(({ id }) => id !== stagedReply?.runId);
              missed = missedConversation(events, entry.seenRunId, admittedOver);
            }
          }
          writingOutput = true;
          const recovered =
            acceptingReply && stagedReply && !resumedReply
              ? entry.recorder.recoverGoalReply(
                  stagedReply,
                  providerInput,
                  toolPresets.captureResult(sessionId),
                )
              : undefined;
          const user =
            recovered?.user ??
            entry.recorder.beginTurn(
              providerRound === 0
                ? {
                    ...providerInput,
                    sessionInputToken: turnInput.sessionInputToken,
                    historyAttachments,
                  }
                : nextInput,
              providerRound > 0,
              externalRunTrigger(turnInput, initialBackground !== undefined),
              providerRound === 0 ? digest(turnInput) : undefined,
              providerRound === 0 ? toolPresets.captureResult(sessionId) : undefined,
              acceptingReply && !resumedReply ? replyIntent : undefined,
              resumedReply,
            );
          const runId = entry.recorder.outputRunId;
          const start =
            recovered?.start ?? (providerRound === 0 ? entry.recorder.startEvent() : undefined);
          writingOutput = false;
          if (acceptingReply && !resumedReply) {
            if (deps.openProviderTurn) {
              endProviderTurn = await deps.openProviderTurn(sessionId, entry.toolTurnAbort.signal);
            }
            if (hooks) await hooks.beforeInput();
            recheckReply();
            entry.recorder.submissionReceipt(turnInput, digest(turnInput));
            // This CAS is the dispatch fence. An open question with a
            // verified staged run is proof no send has been attempted.
            if (!runId || !goals.userReplied(sessionId, replyKey, runId))
              throw new Error("Could not close this Goal question.");
            if (turnInput.sessionInputToken) entry.recorder.admitGoalInput(runId);
            entry.recorder.markGoalReplyAccepted();
          }
          if (acceptingReply) refreshGoal();
          prepared = true;
          entry.lifecycle.turnActive = true;
          entry.pausedGoalForTurn = pausedGoal;
          if (providerRound === 0) {
            // A failed new lease must never finalize the preceding submission.
            entry.operations.current = undefined;
            if (!runId) throw new Error("External submission has no durable owner");
            entry.operations.current = new ExternalRuntimeOperationRun({
              sessionId,
              runId,
              // Reminders reuse the latest real user intent, never another write slot.
              // Only a Session with no real user message has an empty origin (reads only).
              originClientMessageId: entry.recorder.operationIntentId ?? "",
              sourceContext: createExternalRuntimeSourceContext({
                sessionId,
                cwd: entry.authority.mainRoot,
                settingsScope: "full",
              }),
              ledger: deps.operationLedger,
              isCurrent: () =>
                isCurrent() &&
                entry.lifecycle.active &&
                !interrupted() &&
                entry.recorder.outputRunId === runId &&
                entry.recorder.isCurrentOutputOwner,
            });
          }
          // Match the journal order. A Panel input already has cursor N;
          // publishing start N+1 first would invalidate shared coverage.
          if (user && announcesUserMessage(nextInput)) emitSafely(sessionId, user);
          if (start) {
            logicalRunId = runId;
            emitSafely(sessionId, start);
            for (const event of initialGoalEvents) publishGoalOutput(event);
            if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
            // Ack observes durable acceptance, never provider completion. Observer
            // errors cannot relabel a committed journal as a storage failure.
            const operationId = turnInput.clientMessageId;
            acknowledgeInput(
              operationId && runId ? { operationId, sessionId, turnId: runId } : undefined,
            );
            if (operationId && turnInput.sessionInputToken && deps.creation?.externalDraft)
              await deps.creation
                .externalDraft(sessionId, operationId, turnInput.sessionInputToken)
                .catch(deps.creation.failed);
            if (operationId && entry.recorder.creation?.occurrence === operationId) {
              // onAccepted: an accepted task must never be sent again because its
              // directory commit failed or Main lost the announcement.
              await registerAcceptedTask(operationId);
            }
            releaseAdmission();
            // Acceptance observers can Stop or replace the runtime. Do not
            // consume queued results or undo that newer Stop in either case.
            if (!isCurrent() || !entry.lifecycle.active) return entry.recorder.finishIfMissing();
            if (interrupted()) {
              abortRecordedRun(sessionId);
              return entry.recorder.finishIfMissing();
            }
            // Real input and an explicitly validated Goal Resume restore
            // continuation; an arbitrary injected reminder does not.
            if (!turnInput.injected || expectedGoal) {
              restoreBackgroundWake();
            }
            if (replyKey) {
              goalRun = startGoal(publishGoalOutput);
              entry.lifecycle.goalRunActive = goalRun !== undefined;
              armDeadline();
              nextInput = firstProviderInput();
            }
          }
          // Reserve after durable host acceptance, keeping real user text
          // intact. Commit the reservation only on provider acceptance.
          if (providerRound === 0 && !background && (goalRun || !turnInput.injected)) {
            background = backgroundContinuation(sessionId, false)?.claim();
            nextInput = {
              ...nextInput,
              text: withBackground(nextInput.text, background?.message),
            };
          }
          const earlierWrites =
            providerRound === 0 ? entry.operations.current?.checkEarlierWrites() : undefined;
          if (earlierWrites) await earlierWrites;
          if (!acceptingReply && deps.openProviderTurn) {
            endProviderTurn = await deps.openProviderTurn(sessionId, entry.toolTurnAbort.signal);
          }
          // Reserving notifies mailbox observers synchronously. Recheck the
          // original run before handing any input to a provider after that.
          if (!isCurrent() || !entry.lifecycle.active) return entry.recorder.finishIfMissing();
          if (interrupted()) {
            abortRecordedRun(sessionId);
            return entry.recorder.finishIfMissing();
          }
          assertAdmissionCurrent();
          const onEvent = (event: StreamEvent) => {
            if (
              !isCurrent() ||
              !entry.lifecycle.active ||
              stopGeneration !== entry.lifecycle.delegatedStopGeneration ||
              entry.providerTurn !== physicalTurn ||
              entry.recorder.outputRunId !== runId
            )
              return;
            // Claude Code sends no receipt: once it names its conversation, it has this message.
            if (entry.kind === "claude-code" && conversationConfirmed(entry.session))
              markDelivered();
            background?.observe(event);
            trace?.observe(event);
            if (goalRun) goals.observeTurnEvent(goalRun, event);
            return entry.forwardEvent(event);
          };
          if (missed)
            nextInput = {
              ...nextInput,
              text: `${missed}\n\n<current_user_request>\n${nextInput.text}\n</current_user_request>`,
            };
          if (runId) {
            trace = startExternalRuntimeTrace({
              sessionId,
              runId,
              workspacePath: entry.cwd,
              kind: entry.kind,
              runtimeId: entry.admission?.descriptor.id,
              model: entry.model,
              input: historyAttachments ? { ...nextInput, attachments: undefined } : nextInput,
              developerInstructions: entry.developerInstructions,
              initialContext: entry.initialContext,
              source: turnInput.modelTraceSource,
              omitContent: omitTraceContent,
            });
          }
          entry.modelTrace = trace;
          entry.recorder.beginUsageSubmission();
          if (entry.kind === "acp") {
            assertCurrentAcpBinding(sessionId, target, entry.session.runtimeSessionId);
          }
          // A yield requested while no provider turn could be steered.
          const yieldNotice = goalRun && goals.takeYieldNotice(goalRun);
          if (yieldNotice)
            nextInput = { ...nextInput, text: nextInput.text + "\n\n" + yieldNotice };
          entry.providerTurn = physicalTurn;
          if (entry.notice) entry.forwardEvent({ type: "text_delta", text: entry.notice });
          entry.notice = undefined;
          const turn = await withExternalProviderTurn(physicalTurn, () =>
            entry.session.send(nextInput, onEvent),
          );
          if (turn.accepted) {
            markDelivered();
            saveBinding();
            background?.accept();
            confirmContinuationReply?.();
            if (acceptingReply && runId) {
              try {
                entry.recorder.markGoalReplyDelivered(runId);
              } catch (error) {
                // The existing dispatch fence remains authoritative. The
                // provider is running even if receipt enrichment failed.
                dlog("external-runtime", "goal.delivery_receipt_failed", {
                  sessionId,
                  error: String(error),
                });
              }
            }
          }
          await turn.done;
        } catch (error) {
          if (error instanceof ExternalAccountingOwnershipError) onAccountingRejected();
          if (writingOutput) return entry.outputFailure("turn_setup", error);
          if (!prepared && providerRound === 0) throw error;
          if (!entry.lifecycle.active || !isCurrent()) {
            return entry.recorder.finishIfMissing();
          }
          if (interrupted()) {
            abortRecordedRun(sessionId);
            return entry.recorder.finishIfMissing();
          }
          const detail = error instanceof Error ? error.message : String(error);
          if (!prepared) {
            // The recorder is still at the previous round's closed boundary. The
            // submission ends there, as a failure, through `completeRun` below.
            publishGoalOutput({ type: "error", error: detail });
            finalOutcome = { ...finalOutcome!, ok: false, reason: "model_error", text: detail };
            return finalOutcome;
          }
          trace?.observe({ type: "error", error: detail });
          const reason =
            error instanceof UnknownExternalRuntimeDelivery ? "replay_incomplete" : "model_error";
          trace?.observe({ type: "turn_complete", reason });
          entry.forwardEvent({ type: "error", error: detail });
          entry.forwardEvent({ type: "turn_complete", reason });
          if (
            entry.kind === "acp" &&
            (error as { code?: string })?.code === "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE"
          ) {
            entry.lifecycle.faulted = true;
            void stopRuntime().catch((cause) =>
              dlog("external-runtime", "binding.cleanup_failed", {
                error: String(cause),
                sessionId,
              }),
            );
          }
        } finally {
          entry.providerTurn = undefined;
          entry.toolTurnAbort?.abort("External provider turn ended");
          background?.finish();
          entry.flushOutput();
          trace?.finish(
            !entry.lifecycle.active || !isCurrent() || interrupted()
              ? "aborted_streaming"
              : entry.recorder.outputFailed
                ? "replay_incomplete"
                : undefined,
          );
          if (entry.modelTrace === trace) entry.modelTrace = undefined;
          if (endProviderTurn) await endProviderTurn();
        }
        if (!entry.lifecycle.active || !isCurrent()) {
          return entry.recorder.finishIfMissing();
        }
        if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
        if (!entry.recorder.isTurnFinished) {
          entry.forwardEvent({
            type: "turn_complete",
            reason: interrupted() ? "aborted_streaming" : "replay_incomplete",
          });
        }
        finalOutcome = entry.recorder.finishIfMissing();
        if (finalOutcome.reason === "completed" && !interrupted()) saveBinding();
        // The Goal parks only when the model asked to (or idled): on running
        // background work, else on its open question.
        const currentGoal = goalRun;
        const wait = goals.turnEndWait(currentGoal, awaitsBackground(sessionId));
        if (
          !currentGoal ||
          finalOutcome.reason !== "completed" ||
          interrupted() ||
          !withGoalOutput(sessionId, publishGoalOutput, () =>
            goals.afterTurn(
              currentGoal,
              entry.recorder.turnTokensUsed,
              finalOutcome!.text ?? "",
              wait === "background",
              wait === "user",
            ),
          ) ||
          entry.recorder.outputFailed
        ) {
          return finalOutcome;
        }
        if (wait) {
          // A final reply can hand work to DriveAgent. Keep the Goal alive,
          // but release this submission until its completion notification
          // (or the user's reply) arrives; prompting again would poll the job.
          const parked = withGoalOutput(sessionId, publishGoalOutput, () =>
            wait === "user"
              ? goals.waitForUserAnswer(currentGoal)
              : goals.waitForBackgroundWork(
                  currentGoal,
                  deps.backgroundWork?.listRunning?.(sessionId),
                ),
          );
          if (parked && wait === "background") {
            finalOutcome = { ...finalOutcome, completionKind: "background_wait" };
          } else if (!parked && goals.isCurrent(currentGoal)) {
            const error = `Could not persist the Goal ${wait === "user" ? "wait for the user's reply; send a message to continue" : "background wait; retry the submission"}.`;
            publishGoalOutput({ type: "error", error });
            finalOutcome = { ...finalOutcome, ok: false, reason: "model_error", text: error };
          }
          return finalOutcome;
        }
        providerRound++;
        confirmContinuationReply = currentGoal.unreadUserReply
          ? currentGoal.confirmUserReplyDelivery
          : undefined;
        nextInput = {
          text: goals.continuation(currentGoal, deps.backgroundWork?.listRunning?.(sessionId)),
          displayText: "继续处理尚未完成的目标。",
          injected: true,
        };
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      const finishedGoal = goalRun;
      if (finishedGoal) {
        withGoalOutput(sessionId, publishGoalOutput, () => goals.end(finishedGoal));
        if (entry.lifecycle.active && finalOutcome && !entry.recorder.outputFailed) {
          try {
            // A limit pause interrupts the provider: the run stopped on its limit,
            // and a reply it was writing is no final answer.
            const limited = finishedGoal.limited && !interrupted();
            const cutOff = limited && finalOutcome.reason === "aborted_streaming";
            const terminal = entry.recorder.completeRun(
              entry.finalizeOperations(cutOff ? "completed" : finalOutcome.reason),
              finalOutcome.completionKind ??
                (finishedGoal.settled ? "goal_control_stop" : limited ? "limit_stop" : undefined),
              cutOff,
            );
            if (terminal) emitSafely(sessionId, terminal);
          } catch (error) {
            entry.outputFailure("goal_complete_run", error);
          }
        }
      }
      entry.lifecycle.goalRunActive = false;
      entry.lifecycle.turnActive = false;
      entry.toolTurnAbort?.abort("External submission ended");
      entry.providerTurn = undefined;
      entry.pausedGoalForTurn = undefined;
    }
  };
  const outcome = await runProviderRounds();
  const result =
    entry.recorder.outputFailed || entry.recorder.isTurnFinished
      ? entry.recorder.finishIfMissing()
      : outcome;
  const runId = logicalRunId;
  if (
    deps.titles &&
    runId &&
    result.ok &&
    result.reason === "completed" &&
    !result.completionKind &&
    !turnInput.injected &&
    !initialBackground &&
    !interrupted()
  ) {
    const answer = entry.recorder.firstAnswer(runId);
    const displayText =
      historyAttachments?.text ??
      turnInput.displayText ??
      (omitTraceContent || turnInput.transcriptContent !== undefined ? "" : turnInput.text);
    if (answer && displayText)
      void deps.titles.generate({
        sessionId,
        runId,
        displayText,
        answer,
        assertCurrent() {
          assertBindingHistoryCurrent();
          if (
            !isCurrent() ||
            !entry.lifecycle.active ||
            interrupted() ||
            entry.recorder.outputRunId !== runId ||
            !entry.recorder.isCurrentOutputOwner ||
            !authorityStillCurrent(entry.cwd, entry.authority)
          )
            throw Error("External title source changed");
        },
        publish: (title) => emitSafely(sessionId, { type: "session_title", sessionId, title }),
      });
  }
  return result;
}
