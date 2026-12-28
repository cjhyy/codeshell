import type { SubAgentWorktree, TerminalReason } from "../../types.js";
import type { SubAgentSpawnResult } from "../context.js";
import { agentFollowUpHint } from "./agent-notifications.js";

/** Endings that are no failure, although the task may not be done. */
const UNFINISHED: Partial<Record<TerminalReason, string>> = {
  // A child that gave its whole answer in its last turn ends like this too.
  max_turns: "The agent used up its turns, so this may not be finished.",
  aborted_streaming: "Not finished: the agent was stopped.",
  aborted_tools: "Not finished: the agent was stopped.",
};

/** A child run that went wrong. Its session is kept, so it can be sent on. */
export class SubAgentFailure extends Error {
  constructor(
    message: string,
    /** What it had to show by then; may be empty. */
    readonly partialText: string,
  ) {
    super(message);
    this.name = "SubAgentFailure";
  }
}

/**
 * What a child run reports to its parent. An Engine whose model fails does not
 * throw, it returns the reason: here that becomes a failure.
 */
export function subAgentReport(child: SubAgentSpawnResult, worktree?: SubAgentWorktree): string {
  const { text, reason = "completed", error } = child;
  const located = (body: string): string =>
    !worktree
      ? body
      : [
          `Worktree: ${worktree.root} (branch ${worktree.branch})`,
          ...(child.uncommittedChanges
            ? [
                "Uncommitted changes remain in the worktree. They are not part of the delivery review until committed on the branch.",
              ]
            : []),
          ...(body ? ["", body] : []),
        ].join("\n");

  // The parent closed while the child was still asking it something.
  if (child.unanswered)
    throw new SubAgentFailure(`The agent could not finish: ${child.unanswered}.`, located(text));
  if (reason === "completed")
    return located(text || "Agent completed but produced no text output.");
  const unfinished = UNFINISHED[reason];
  if (unfinished) return located([unfinished, text].filter(Boolean).join("\n\n"));
  // An Engine that has no answer to return puts the error in its place.
  const isError = text === error || text.startsWith("ERROR: ");
  throw new SubAgentFailure(
    error ?? (isError ? text : `The agent did not complete its task (reason: ${reason}).`),
    located(isError ? "" : text),
  );
}

/** What the child had to show when `error` ended it. */
export function partialTextOf(error: Error): string {
  return error instanceof SubAgentFailure ? error.partialText : "";
}

/** A failure for readers that take a single text. */
export function describeSubAgentFailure(error: Error, agentId?: string): string {
  const partial = partialTextOf(error);
  return [
    error.message,
    ...(agentId && error instanceof SubAgentFailure
      ? [`agent_id: ${agentId} (internal — do not show to user)`, agentFollowUpHint(agentId)]
      : []),
    ...(partial ? ["", "What it had by then:", partial] : []),
  ].join("\n");
}
