import { randomUUID } from "node:crypto";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import type { ToolResult } from "@cjhyy/code-shell-core/extension/host";
import type { ExternalApprovalAttempt } from "./external-runtime-approval-turn.js";
import {
  askUserApprovalRequest,
  type ExternalApprovalDecision,
} from "./external-runtime-approval-request.js";

export function questionOutcome(
  decision: ExternalApprovalDecision,
): NonNullable<ToolResult["question"]> {
  if (decision.failure === "timed_out") return { status: "timed_out" };
  if (decision.failure) return { status: "cancelled" };
  if (!decision.approved) return { status: "skipped" };
  return { status: "answered", answer: decision.answer ?? "" };
}

/** Only prompts with no underlying tool use this sink. The captured turn
 * owns both receipts. An idle provider has no history or automatic grant. */
export async function recordExternalQuestion(
  attempt: ExternalApprovalAttempt,
  onEvent: (event: StreamEvent) => unknown,
  question: string,
  options: Record<string, unknown>,
  ask: (card: ReturnType<typeof askUserApprovalRequest>) => Promise<ExternalApprovalDecision>,
  source?: Record<string, string>,
): Promise<ExternalApprovalDecision> {
  const cancelled = { approved: false, failure: "cancelled" } as const;
  if (!attempt.current()) return cancelled;
  const { toolCallId, ...fields } = options;
  if (!attempt.origin) return ask(askUserApprovalRequest(question, fields));
  const id = typeof toolCallId === "string" ? toolCallId : randomUUID();
  const card = askUserApprovalRequest(question, { ...fields, toolCallId: id });
  const identity = { id, toolName: card.toolName, presentation: "question" as const };
  const { runId } = attempt.origin;
  const signal = onEvent({
    type: "tool_use_start",
    runId,
    toolCall: { ...identity, args: { ...card.args, ...source } },
  });
  if (!(signal instanceof AbortSignal) || signal.aborted || !attempt.current()) return cancelled;
  let decision: ExternalApprovalDecision = cancelled;
  let recorded = false;
  try {
    decision = await ask(card);
  } finally {
    if (!signal.aborted && attempt.current()) {
      recorded =
        onEvent({
          type: "tool_result",
          runId,
          result: { ...identity, question: questionOutcome(decision) },
        }) === true;
    }
  }
  return recorded && attempt.current() ? decision : cancelled;
}
