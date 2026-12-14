import type { StreamEvent, TerminalReason } from "@cjhyy/code-shell-core";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import type {
  ExternalRuntimeSessionRecorder,
  ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";

export function isAcpQuestionCall(
  call: Extract<StreamEvent, { type: "tool_use_start" }>["toolCall"],
) {
  return call.toolName === "AskUserQuestion" && call.args.structuredQuestion === "acp";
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
  let questionOutput: { id: string; controller: AbortController } | undefined;
  const withdrawQuestion = () => {
    questionOutput?.controller.abort();
    questionOutput = undefined;
  };
  const outputFailure = (): ExternalRuntimeTurnOutcome => {
    try {
      finishOperations();
    } catch {
      /* The output barrier remains sticky. */
    }
    lifecycle.faulted = true;
    lifecycle.turnActive = false;
    withdrawQuestion();
    const owned = recorder.isCurrentOutputOwner;
    const outcome = recorder.failOutput();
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
        isAcpQuestionCall(normalized.toolCall)
      ) {
        questionOutput = { id: normalized.toolCall.id, controller: new AbortController() };
        const turnSignal = currentEntry()?.toolTurnAbort?.signal;
        const signal = questionOutput.controller.signal;
        emit(published);
        return turnSignal ? AbortSignal.any([signal, turnSignal]) : signal;
      }
      if (published) emit(published);
      if (
        published &&
        normalized.type === "tool_result" &&
        questionOutput?.id === normalized.result.id
      ) {
        questionOutput = undefined;
        return true;
      }
      if (normalized.type === "turn_complete") lifecycle.turnActive = false;
      if (normalized.type === "usage_update") observeUsage();
    } catch {
      outputFailure();
    }
  };
  // Live deltas reach windows at once; the recorder journals merged runs.
  recorder.setLiveOutput({
    publish: (event) => {
      if (lifecycle.active) emit(event);
    },
    failed: outputFailure,
  });
  return { forwardEvent, outputFailure };
}
