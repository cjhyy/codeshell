import type { TranscriptEvent } from "@cjhyy/code-shell-core/extension/host";
import {
  buildExternalRuntimeHandoffFromEvents,
  conversationLines,
} from "./external-runtime-handoff.js";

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
 * supplied, or the recorded one where it takes over from an unfinished run or a lost thread.
 */
export function newConversationContext(
  events: readonly TranscriptEvent[],
  lastRunId: string | undefined,
  supplied: string | undefined,
  replacesThread: boolean,
): string | undefined {
  const unfinished = unfinishedRun(events, lastRunId);
  const takesOver = replacesThread || unfinished.length > 0;
  const history =
    supplied ?? (takesOver ? buildExternalRuntimeHandoffFromEvents(events) : undefined);
  return history && [history, ...unfinished].join("\n\n");
}

/**
 * What a resumed provider conversation missed after `seenRunId`: other engines' runs, or an input
 * it never accepted. Undefined when there is nothing to tell.
 */
export function missedConversation(
  events: readonly TranscriptEvent[],
  seenRunId: string | undefined,
  lastRunId: string | undefined,
): string | undefined {
  let seen = -1;
  let finished = -1;
  events.forEach(({ id, type, data }, index) => {
    if (type === "external_run_result") finished = index;
    if (id === seenRunId || (type === "external_run_result" && data.turnId === seenRunId))
      seen = index;
  });
  // An earlier version did not record this. It resumed the thread it last finished a run on.
  if (seen < 0) seen = finished;
  if (seen < 0) return undefined;
  const lines = conversationLines(events.slice(seen + 1));
  if (lines.length === 0) return undefined;
  return [
    "<codeshell_conversation_update>",
    "The CodeShell conversation went on after your last answer here. Take this part as context and answer only the current request.",
    ...lines,
    ...unfinishedRun(events, lastRunId),
    "</codeshell_conversation_update>",
  ].join("\n\n");
}

/** Shown to the user, because the provider's own memory of the conversation is gone. */
export function replacedThreadNotice(runtime: string): string {
  return `原来的 ${runtime} 线程已不存在，已新开一个线程，并附上这个会话的对话记录继续。\n\n`;
}
