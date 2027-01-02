import { TeamWithdrawal } from "../session/team-coordination.js";
import type { EngineResult } from "../engine/types.js";
import { logger } from "../logging/logger.js";
import type {
  RouteSessionMessageInput,
  SessionMessageReceipt,
} from "../session/session-message.js";
import type { WorkOrderOutcome } from "../session/work-order.js";
import type { ResultEnvelopeDraft } from "../tool-system/builtin/agent-notifications.js";
import type { StreamEvent } from "../types.js";

export interface SessionMessageOutcome {
  status: "completed" | "failed" | "cancelled";
  text: string;
  error?: string;
}

/** Assignment-local observations. No action, command, answer or reusable grant. */
export interface TeamDecisions {
  /** The team whose lead gave the assignment. */
  readonly teamId: string;
  answered: number;
  unanswered: number;
  approved: number;
  denied: number;
}

export function sessionMessageFailure(error: unknown): SessionMessageOutcome {
  return {
    status: error instanceof Error && error.name === "AbortError" ? "cancelled" : "failed",
    text: "",
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * A resolved Engine promise can still represent a refusal or failed run. Its
 * text is then what the target had written; `shownError` says what went wrong.
 */
export function sessionMessageOutcome(
  result: EngineResult,
  shownError?: string,
): SessionMessageOutcome {
  if (result.reason === "aborted_streaming" || result.reason === "aborted_tools") {
    return {
      status: "cancelled",
      text: result.text,
      error: result.text || "Target turn was cancelled.",
    };
  }
  if (result.reason === "completed" && result.turnCount > 0) {
    return { status: "completed", text: result.text };
  }
  const detail =
    shownError ||
    result.text ||
    (result.turnCount === 0 ? "Target turn did not start." : "Target turn did not complete.");
  return { status: "failed", text: result.text, error: `${detail} (reason: ${result.reason})` };
}

function workOrderOutcome(
  { status }: SessionMessageOutcome,
  started: boolean,
  result?: EngineResult,
): WorkOrderOutcome {
  if (status === "completed") return { status };
  if (status === "cancelled") return { status, reason: "stopped" };
  if (result?.reason === "completed") return { status, reason: "no_reply" };
  return { status, reason: started ? "run_failed" : "start_failed" };
}

export function sessionMessageResultNotification(
  input: RouteSessionMessageInput,
  messageId: string,
  outcome: SessionMessageOutcome,
  decisions?: TeamDecisions,
): ResultEnvelopeDraft {
  let note = "";
  if (input.teamId && decisions) {
    const { answered, unanswered, approved, denied } = decisions;
    if (answered || unanswered)
      note += `[Host: User questions answered: ${answered}, unanswered: ${unanswered}. Answers go directly to the member.] `;
    if (approved || denied)
      note += `[Host: User tool approvals: ${approved}, denials: ${denied}. These apply only to the original requests. Verify execution separately.] `;
  }
  return {
    kind: "result",
    from: { sessionId: input.target.sessionId, authority: "agent" },
    to: { sessionId: input.sourceSessionId, authority: "system" },
    correlationId: messageId,
    delivery: "idle-drain",
    payload: {
      workId: messageId,
      name: input.target.title,
      description: `Reply to message ${messageId} from Session ${input.target.sessionId}: ${note}${input.message.slice(0, 240)}`,
      workKind: "agent",
      status: outcome.status,
      finalText: outcome.text,
      ...(outcome.error ? { error: outcome.error } : {}),
      finishedAt: Date.now(),
    },
  };
}

/** Join an immediate dispatch result or hand a delayed result to its mailbox owner. */
export function trackSessionMessage(
  input: RouteSessionMessageInput,
  messageId: string,
  observer: {
    start(): void;
    end(): void;
    notify(event: StreamEvent): void;
    enqueueResult(result: ResultEnvelopeDraft): void;
    wake(): void;
  },
) {
  let started = false;
  let acknowledged = false;
  const decisions =
    input.teamId && !input.nativePlugin
      ? { teamId: input.teamId, answered: 0, unanswered: 0, approved: 0, denied: 0 }
      : undefined;
  let shownError: string | undefined;
  let outcome: SessionMessageOutcome | undefined;
  let reason: EngineResult["reason"] | undefined;
  const finish = (value: SessionMessageOutcome, result?: EngineResult) => {
    outcome = value;
    reason = result?.reason;
    if (started) observer.end();
    if (value.status !== "completed") {
      logger.warn("session_message.turn_failed", {
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.target.sessionId,
        messageId,
        error: value.error,
      });
      try {
        if (shownError === undefined)
          observer.notify({ type: "error", error: value.error ?? "cross-Session message failed" });
      } catch (error) {
        logger.warn("session_message.error_observation_failed", {
          messageId,
          error: String(error),
        });
      }
    }
    if (acknowledged && !input.nativePlugin) {
      observer.enqueueResult(sessionMessageResultNotification(input, messageId, value, decisions));
    }
    // After the envelope: a record of an end never promises a reply that was lost.
    input.workOrder?.finished(workOrderOutcome(value, started, result), !acknowledged);
    if (result && result.turnCount > 0) observer.wake();
  };
  return {
    decisions,
    observe(event: StreamEvent) {
      if (event.type === "session_started" && !started) {
        started = true;
        observer.start();
        input.workOrder?.started(event.runId);
      }
      if (event.type === "error" && event.agentId === undefined) shownError = event.error;
      if (
        decisions &&
        event.type === "tool_result" &&
        event.agentId === undefined &&
        event.result.toolName === "AskUserQuestion"
      ) {
        const status = event.result.question?.status;
        if (status === "answered") decisions.answered++;
        else if (status === "skipped" || status === "timed_out" || status === "cancelled")
          decisions.unanswered++;
      }
    },
    async acknowledge(run: Promise<EngineResult>): Promise<SessionMessageReceipt> {
      const tracked = run.then(
        (result) => finish(sessionMessageOutcome(result, shownError), result),
        (error) => {
          if (!started && error instanceof TeamWithdrawal && input.workOrder) {
            outcome = sessionMessageFailure(error);
            input.workOrder.finished({ status: "cancelled", reason: "withdrawn" }, true);
            return;
          }
          finish(sessionMessageFailure(error));
        },
      );
      // Acknowledge promptly. Elapsed time alone does not prove the turn started.
      await Promise.race([tracked, new Promise((resolve) => setTimeout(resolve, 0))]);
      if (outcome) {
        if (outcome.status !== "completed") throw new Error(outcome.error);
        return {
          messageId,
          status: "completed",
          result: { text: outcome.text, reason: reason! },
        };
      }
      acknowledged = true;
      void tracked.catch((error) => {
        logger.warn("session_message.result_delivery_failed", { messageId, error: String(error) });
      });
      return { messageId, status: started ? "started" : "queued" };
    },
  };
}
