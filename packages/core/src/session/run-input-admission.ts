import type { TranscriptEvent } from "../types.js";

export function isPendingRunInput(event: TranscriptEvent): boolean {
  return (
    event.type === "message" && event.data.role === "user" && event.data.pendingRunInput === true
  );
}

/** A marker only admits an earlier pending input in this transcript. */
export function unadmittedRunInputIds(events: readonly TranscriptEvent[]): Set<string> {
  const pending = new Set<string>();
  for (const event of events) {
    if (isPendingRunInput(event)) pending.add(event.id);
    if (event.type === "run_input_admitted" && typeof event.data.inputEventId === "string") {
      pending.delete(event.data.inputEventId);
    }
  }
  return pending;
}
