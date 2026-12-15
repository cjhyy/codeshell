import type { TranscriptEvent } from "../types.js";

export function isPendingRunInput(value: unknown): boolean {
  const event = value as Partial<TranscriptEvent> | null;
  return (
    event?.type === "message" && event.data?.role === "user" && event.data.pendingRunInput === true
  );
}

/** A marker only admits an earlier pending input in this transcript. */
export function unadmittedRunInputIds(events: readonly unknown[]): Set<string> {
  const pending = new Set<string>();
  for (const value of events) {
    const event = value as Partial<TranscriptEvent> | null;
    if (typeof event?.id === "string" && isPendingRunInput(event)) pending.add(event.id);
    if (event?.type === "run_input_admitted" && typeof event.data?.inputEventId === "string") {
      pending.delete(event.data.inputEventId);
    }
  }
  return pending;
}

/** A bounded reverse scan sees a later commit before reaching its input. */
export function skipUnadmittedPreview(value: unknown, admitted: Set<string>): boolean {
  const event = value as Partial<TranscriptEvent> | null;
  if (event?.type === "run_input_admitted" && typeof event.data?.inputEventId === "string")
    admitted.add(event.data.inputEventId);
  return isPendingRunInput(event) && (!event?.id || !admitted.delete(event.id));
}

/** The queue echo, session preview and durable transcript share one decision. */
export function needsInputAdmission(options?: {
  mobileGoalBase?: unknown;
  sessionInputToken?: string;
  goalContinuation?: unknown;
  injected?: boolean;
  nativePluginId?: string;
  disableGoal?: boolean;
}) {
  return (
    options?.mobileGoalBase !== undefined ||
    (!!options?.sessionInputToken && !!options.goalContinuation) ||
    ((options?.injected === true || !!options?.nativePluginId) && options?.disableGoal !== true)
  );
}
