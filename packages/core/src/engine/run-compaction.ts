import type { ContextManager } from "../context/manager.js";
import type { AutoCompactProgress } from "../protocol/stream-event.js";
import type { StreamCallback } from "../types.js";

/** A fresh ContextManager is created for each run. Manual compaction has its own RPC. */
export function observeRunCompaction(
  manager: ContextManager,
  sessionId: string,
  runId: string | undefined,
  publish?: StreamCallback,
): void {
  if (!runId || !publish) return;
  let sequence = 0;
  manager.setOnSummaryAttempt((signal) => {
    const attempt = ++sequence;
    const send = (phase: AutoCompactProgress["phase"]) =>
      publish({ type: "output_checkpoint", runId, autoCompact: { sessionId, attempt, phase } });
    send("started");
    // Stop can arrive while a provider is ignoring its abort signal. Close
    // the UI immediately, then let the normal await account for late usage.
    let cancelled = false;
    let failure: unknown;
    const cancel = () => {
      cancelled = true;
      try {
        send("cancelled");
      } catch (error) {
        // Never throw into AbortSignal dispatch. Surface a journal error on unwind.
        failure = error;
      }
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    return (phase) => {
      signal?.removeEventListener("abort", cancel);
      if (failure) throw failure;
      if (!cancelled) send(phase);
    };
  });
}
