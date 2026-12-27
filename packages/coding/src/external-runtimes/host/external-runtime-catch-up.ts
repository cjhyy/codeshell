import type { TranscriptEvent } from "@cjhyy/code-shell-core/extension/host";
import { buildExternalRuntimeHandoffFromEvents } from "./external-runtime-handoff.js";

/** The transcript cannot show what a provider did after its last recorded event. */
const UNFINISHED_RUN =
  "The latest request above may already have reached an assistant that did not finish it. It may " +
  "have changed files or run commands, so check the current state before repeating any of it.";

/** Whether an external runtime completed this run; a native one leaves no such record. */
export function finishedExternally(events: readonly TranscriptEvent[], runId: string | undefined) {
  return events.some(
    ({ type, data }) =>
      type === "external_run_result" && data.turnId === runId && data.reason === "completed",
  );
}

/** A warning to end the history with, when an external runtime was left in the middle of a run. */
function unfinishedRun(events: readonly TranscriptEvent[], lastRunId: string | undefined) {
  const external = events.some(
    ({ id, data }) => id === lastRunId && data.externalRuntimeSubmission !== undefined,
  );
  return external && !finishedExternally(events, lastRunId) ? [UNFINISHED_RUN] : [];
}

/**
 * What a new provider conversation is told about the Session it joins: the history its caller
 * supplied, or the recorded one where it takes over from an unfinished run.
 */
export function newConversationContext(
  events: readonly TranscriptEvent[],
  lastRunId: string | undefined,
  supplied: string | undefined,
): string | undefined {
  const unfinished = unfinishedRun(events, lastRunId);
  const history =
    supplied ?? (unfinished.length ? buildExternalRuntimeHandoffFromEvents(events) : undefined);
  return history && [history, ...unfinished].join("\n\n");
}
