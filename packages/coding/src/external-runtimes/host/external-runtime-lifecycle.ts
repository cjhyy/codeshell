import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
import { randomUUID } from "node:crypto";
import {
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
  externalTargetChanged,
} from "./external-runtime-rpc.js";
import { goalReplyQuestionDigest } from "./external-runtime-goal-attention.js";
import { type ExternalRuntimeAuthority } from "./external-runtime-authority.js";
import { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
import { persistedExternalRuntimeProfile } from "./external-runtime-profile.js";
import { dlog } from "./log.js";
import { deliverRunningGoalReply, runTurnExclusive } from "./external-runtime-turn.js";
import {
  queueExternalRuntimeTurn,
  type QueuedSubmissionReplay,
} from "./external-runtime-turn-queue.js";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import {
  submissionHooks,
  type ExternalRuntimeSubmissionHooks,
} from "./external-runtime-main-callbacks.js";
import { ExternalRuntimeSteerRejected, type ExternalRuntimeSession } from "../index.js";
import { type BackgroundResultDelivery } from "@cjhyy/code-shell-core/extension/host";
import {
  externalRecoverySessionIdentity,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import { normalizeExternalSubmission } from "./external-runtime-submission.js";
import { externalInputDigest, runningGoalReplyDigest } from "./external-runtime-receipt.js";
import { ExternalRuntimeGoals } from "./external-runtime-goals.js";
import {
  EXTERNAL_RUNTIME_CONFIGURATION_LOCKED,
  ExternalRuntimeStartup,
} from "./external-runtime-startup.js";

/**
 * Host wiring for external Agent Runtimes (Codex / Claude Code).
 *
 * The loading Host is the composition root the design calls for (§7.4): it is the only
 * layer that knows the window that owns a session, whether the project is trusted,
 * and which feature flags are on. It passes everything security-relevant in through
 * `ExternalRuntimeLifecycleDeps`; the layers below deliberately refuse to default it.
 *
 * Two host-side obligations that only the Host can meet:
 *
 *  1. **Owner claim.** `Panel.invoke` refuses to broadcast, so a session with no
 *     owning renderer window cannot invoke a Panel App tool at all. An external
 *     runtime's turns never pass through `agent/run`, so nothing claims an owner
 *     implicitly — this service claims it explicitly (§9.3.2).
 *  2. **Trust.** `permissions` is the first `DANGEROUS_PROJECT_FIELD`; an
 *     untrusted project's rules must be stripped. The Host owns the trust store,
 *     so it resolves the real value rather than letting a default decide.
 */

export type {
  ExternalRuntimeBackgroundWorkDelivery,
  ExternalRuntimeServiceDeps,
} from "./external-runtime-service-deps.js";

export {
  EXTERNAL_RUNTIME_CONFIGURATION_LOCKED,
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
};

export type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
export type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";

/**
 * Owns the live external-runtime sessions of this Host process.
 *
 * One session per business session id; starting a second for the same id closes
 * the first, because two runtimes writing the same session would interleave turns.
 */
export class ExternalRuntimeLifecycle extends ExternalRuntimeStartup {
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
  protected async submit(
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
      const recorded = entry.recorder.recordGoalReply(
        answer,
        {
          operationId,
          questionDigest,
          inputDigest,
          deviceId,
          ...(deviceId && (answer === "Agree" || answer === "Disagree")
            ? { decision: answer }
            : {}),
        },
        reservation?.token,
      );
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

  async append(
    sessionId: string,
    owner: number,
    input: Parameters<NonNullable<ExternalRuntimeSession["append"]>>[0],
  ) {
    this.assertOwner(sessionId, owner);
    this.workspaceMutations.assertAvailable(sessionId);
    this.deps.captureHistoryWrite(sessionId);
    const entry = this.sessions.get(sessionId);
    if (
      !entry?.lifecycle.active ||
      entry.lifecycle.faulted ||
      !entry.recorder.hasOpenRun ||
      entry.recorder.outputRunId !== input.expectedRunId ||
      entry.recorder.outputFailed ||
      !this.runtimeAdmissionCurrent(entry) ||
      !this.authorityStillCurrent(entry.cwd, entry.authority) ||
      persistedExternalRuntimeProfile(sessionId) !== entry.profileKey
    )
      return "stale" as const;
    if (!entry.session.append) return "unsupported" as const;
    try {
      return await entry.session.append(input);
    } catch (error) {
      return error instanceof ExternalRuntimeSteerRejected
        ? ("unsupported" as const)
        : ("unknown" as const);
    }
  }

  /** Let queued user input in after the current provider turn; see `yieldAfterTurn`. */
  yieldGoal(sessionId: string, callerWebContentsId?: number): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.yieldGoalToUser(sessionId);
  }

  /** End a running Goal at its next turn boundary and ask the turn to get there now
   *  (one turn can run for minutes); unsteerable, the next turn's input carries it. */
  protected yieldGoalToUser(sessionId: string): boolean {
    void this.releaseIdle(sessionId, true).catch(() => false);
    if (!this.goals.yieldAfterTurn(sessionId)) return false;
    const entry = this.sessions.get(sessionId);
    if (entry?.providerTurn) this.goals.steerYieldNotice(sessionId, entry.session);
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

  protected async interruptCurrent(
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

  protected async interruptGoalTurn(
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

  protected async stopExclusive(sessionId: string, preserveBackgroundWork = false): Promise<void> {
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
