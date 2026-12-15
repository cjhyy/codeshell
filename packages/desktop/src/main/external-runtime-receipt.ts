import type { StreamEvent, TerminalReason, TurnCompletionKind } from "@cjhyy/code-shell-core";
import { createHash } from "node:crypto";
import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-lifecycle.js";
import { normalizeExternalGoalInput } from "./external-runtime-goals.js";

export function externalInputDigest(
  input: DesktopExternalRuntimeTurnInput,
  configuration: string,
  expectedGoal?: { goalId: string; revision: number },
): string | undefined {
  if (!input.clientMessageId) return;
  return createHash("sha256")
    .update(
      JSON.stringify({
        configuration,
        text: input.text,
        displayText: input.displayText || undefined,
        transcriptContent: input.transcriptContent,
        attachments: (input.attachments ?? [])
          .filter((item) => item.path.trim())
          .map((item) => ({
            path: item.path,
            kind: item.kind ?? "file",
            mime: item.mime?.toLowerCase(),
            detail: item.detail === "standard" ? undefined : item.detail,
            imageContentOnly: item.imageContentOnly === true,
          })),
        injected: input.injected === true,
        trigger: input.trigger ?? (input.injected ? undefined : "user"),
        disableGoal: input.disableGoal === true,
        goal:
          !input.disableGoal && input.goal !== undefined
            ? normalizeExternalGoalInput(input.goal)
            : undefined,
        mobileGoalBase: input.mobileGoalBase && [
          input.mobileGoalBase.goalId,
          input.mobileGoalBase.revision,
        ],
        goalReplyKey: input.goalReplyKey,
        goalConsentDeviceId: input.goalConsentDeviceId,
        expectedGoal: expectedGoal && [expectedGoal.goalId, expectedGoal.revision],
      }),
    )
    .digest("hex");
}

/** Running replies keep the original input fingerprint when their provider parks. */
export function runningGoalReplyDigest(
  key: string,
  text: string,
  operationId: string,
  deviceId: string | undefined,
  configuration: string,
): string {
  return externalInputDigest(
    { text, clientMessageId: operationId, goalReplyKey: key, goalConsentDeviceId: deviceId },
    configuration,
  )!;
}

export interface ExternalRuntimeReceipt {
  operationId: string;
  sessionId: string;
  /** The canonical accepted input event and the output journal's logical run ID. */
  turnId: string;
  outputReferenced?: true;
}

/** A terminal owns its operation even if its acceptance is missing or its proof is ambiguous. */
export interface OrphanedExternalReceipt {
  turnId?: string;
  record?: Record<string, unknown>;
}

export interface ExternalRuntimeTurnOutcome {
  ok: boolean;
  reason: TerminalReason;
  completionKind?: TurnCompletionKind;
  text?: string;
  /** The terminal/error events were already delivered to the shared stream. */
  streamed: true;
  profileResult?: Record<string, unknown>;
  receipt?: ExternalRuntimeReceipt;
}

const reasons = new Set<string>([
  "completed",
  "stop_hook_prevented",
  "hook_stopped",
  "prompt_too_long",
  "model_error",
  "replay_incomplete",
  "unverified_write",
  "batch_incomplete",
  "aborted_streaming",
  "aborted_tools",
  "max_turns",
  "goal_budget_exhausted",
  "image_error",
] satisfies TerminalReason[]);

export function externalRunTerminal(
  data: Record<string, unknown>,
): Extract<StreamEvent, { type: "turn_complete" }> | undefined {
  if (typeof data.reason !== "string" || !reasons.has(data.reason)) return;
  const { completionKind } = data;
  return {
    type: "turn_complete",
    reason: data.reason as TerminalReason,
    ...(completionKind === "background_wait" ||
    completionKind === "goal_control_stop" ||
    completionKind === "limit_stop"
      ? { completionKind }
      : {}),
  };
}
