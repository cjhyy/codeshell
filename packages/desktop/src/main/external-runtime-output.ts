import type { StreamEvent, TerminalReason } from "@cjhyy/code-shell-core";
import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import type {
  ExternalRuntimeSessionRecorder,
  ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";

function failureLog(sessionId: string, site: string, error: unknown) {
  return {
    sessionId,
    site,
    error: String(error),
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
  };
}

export function bindExternalRuntimeOutput({
  sessionId,
  recorder,
  lifecycle,
  currentEntry,
  emit,
  finishOperations,
  needsOperationFinalization,
  finalizeOperations,
  observeUsage,
  runtimeLabel,
}: {
  sessionId: string;
  recorder: ExternalRuntimeSessionRecorder;
  lifecycle: ExternalRuntimeLiveSession["lifecycle"];
  currentEntry: () => ExternalRuntimeLiveSession | undefined;
  emit(event: StreamEvent): void;
  finishOperations(): void;
  needsOperationFinalization(): boolean;
  finalizeOperations(reason: TerminalReason): TerminalReason;
  observeUsage(): void;
  runtimeLabel?: string;
}) {
  let outputFailureReported = false;
  const questions = new Map<string, AbortController>();
  const withdrawQuestion = () => {
    for (const controller of questions.values()) controller.abort();
    questions.clear();
  };
  /**
   * `site` names the caller for the log. `afterTerminal: "ignore"` marks a site
   * whose output may legitimately arrive after the run already committed its
   * terminal (late provider events, delta timers, independent/background
   * output): when the journal past that terminal still verifies, the failed
   * event is dropped and logged instead of fencing a completed run. A damaged
   * journal, every other site, and any failure while a run is open keep the
   * fence.
   */
  const outputFailure = (
    site = "unknown",
    error?: unknown,
    options?: { afterTerminal?: "ignore" },
  ): ExternalRuntimeTurnOutcome => {
    const settled = options?.afterTerminal === "ignore" ? recorder.settledOutcome : undefined;
    if (settled && recorder.outputIntactAfterTerminal()) {
      dlog("external-runtime", "output.late_failure_dropped", failureLog(sessionId, site, error));
      return settled;
    }
    dlog("external-runtime", "output.failed", failureLog(sessionId, site, error));
    try {
      finishOperations();
    } catch {
      /* The output barrier remains sticky. */
    }
    lifecycle.faulted = true;
    lifecycle.turnActive = false;
    withdrawQuestion();
    const owned = recorder.isCurrentOutputOwner;
    const outcome = recorder.failOutput(error);
    if (owned && lifecycle.active && !outputFailureReported) {
      outputFailureReported = true;
      emit({
        type: "error",
        error: outcome.text!,
        outputRecovery: "incomplete",
      });
      emit({
        type: "turn_complete",
        reason: "model_error",
        outputRecovery: "incomplete",
      });
    }
    return outcome;
  };
  const forwardEvent = (event: StreamEvent): AbortSignal | true | undefined => {
    if (event.type === "runtime_thread_status" && runtimeLabel) event = { ...event, runtimeLabel };
    // A provider process may flush buffered output while close() is in flight.
    // Once this concrete runtime has been stopped/replaced, its events belong
    // to the old generation and must not enter the new business-session stream.
    if (!lifecycle.active || !lifecycle.turnActive) return;
    // Once a turn has reached its terminal boundary, buffered provider output
    // belongs to that closed generation and must not bleed into the next turn.
    // Provider thread/session ids are resume keys, not CodeShell identities.
    // Normalize at the Desktop boundary as defense-in-depth even though each
    // translator should already honor this contract.
    let normalized: StreamEvent =
      event.type === "session_started" && event.sessionId !== sessionId
        ? { ...event, sessionId: sessionId }
        : event;
    try {
      const profileControl = currentEntry()?.profileControl;
      if (
        profileControl?.replyCommitted &&
        (normalized.type === "text_delta" || normalized.type === "assistant_message")
      )
        return;
      if (normalized.type === "turn_complete" && profileControl)
        normalized = { ...normalized, reason: profileControl.terminalReason(normalized.reason) };
      if (normalized.type === "turn_complete") {
        withdrawQuestion();
        currentEntry()?.toolTurnAbort?.abort("Provider turn ended");
        if (!lifecycle.goalRunActive || needsOperationFinalization())
          normalized = { ...normalized, reason: finalizeOperations(normalized.reason) };
      }
      // Intermediate Goal terminals close provider turns, not the logical run.
      const published = recorder.onEvent(normalized, lifecycle.goalRunActive);
      if (
        published &&
        normalized.type === "tool_use_start" &&
        normalized.toolCall.presentation === "question"
      ) {
        const controller = new AbortController();
        questions.set(normalized.toolCall.id, controller);
        const turnSignal = currentEntry()?.toolTurnAbort?.signal;
        const signal = controller.signal;
        emit(published);
        return turnSignal ? AbortSignal.any([signal, turnSignal]) : signal;
      }
      if (published) emit(published);
      if (
        published &&
        normalized.type === "tool_result" &&
        questions.delete(normalized.result.id)
      ) {
        return true;
      }
      if (normalized.type === "turn_complete") lifecycle.turnActive = false;
      if (normalized.type === "usage_update") observeUsage();
    } catch (error) {
      outputFailure("forward_event", error, { afterTerminal: "ignore" });
    }
  };
  // Live deltas reach windows at once; the recorder journals merged runs.
  recorder.setLiveOutput({
    publish: (event) => {
      if (lifecycle.active) emit(event);
    },
    failed: (error) => outputFailure("delta_journal", error, { afterTerminal: "ignore" }),
  });
  return { forwardEvent, outputFailure };
}
