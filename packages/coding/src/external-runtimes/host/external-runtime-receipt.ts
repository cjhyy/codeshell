import { textWithAttachmentReferences, type ExternalRuntimeTurnInput } from "../index.js";
import type { TranscriptEvent } from "@cjhyy/code-shell-core/extension/host";
import type {
  StreamEvent,
  TerminalReason,
  TurnCompletionKind,
} from "@cjhyy/code-shell-core/extension";
import { createHash } from "node:crypto";
import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-lifecycle.js";
import { normalizeExternalGoalInput } from "./external-runtime-goals.js";

export function externalInputDigest(
  input: DesktopExternalRuntimeTurnInput,
  configuration: string,
  expectedGoal?: { goalId: string; revision: number; resumePaused?: true },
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
          // The path names the stored bytes. A name or size only labels it, and
          // counting them would make a retry of an older record a conflict.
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
        resumePaused: expectedGoal?.resumePaused,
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

/** A legacy or incomplete submission still owns its ID without a replayable receipt. */
export function findExternalSubmissionReceipt(
  sessionId: string,
  accepted: TranscriptEvent | undefined,
  input: ExternalRuntimeTurnInput & { transcriptContent?: string },
  inputDigest: string | undefined,
  findReceipt: (turnId: string) => Record<string, unknown> | undefined,
  orphaned?: OrphanedExternalReceipt,
): ExternalRuntimeTurnOutcome | undefined {
  const operationId = input.clientMessageId;
  if (!operationId || (!accepted && !orphaned)) return undefined;

  const turnId = accepted?.id ?? orphaned?.turnId;
  const record = accepted ? findReceipt(accepted.id) : orphaned?.record;
  const terminal =
    record && record.operationId === operationId && record.turnId === turnId
      ? externalRunTerminal(record)
      : undefined;
  const saved = accepted?.data.externalRuntimeSubmission as { inputDigest?: unknown } | undefined;
  const savedDigest = accepted ? saved?.inputDigest : terminal && record?.inputDigest;
  if (
    (typeof savedDigest === "string" && savedDigest !== inputDigest) ||
    (!saved &&
      accepted?.data.role === "user" &&
      (input.transcriptContent ?? textWithAttachmentReferences(input)) !== accepted.data.content)
  ) {
    throw Object.assign(
      new Error("External operation ID was already recorded with different input or target"),
      {
        code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT",
      },
    );
  }
  const receipt = turnId ? { operationId, sessionId, turnId } : undefined;
  if (
    !receipt ||
    !record ||
    !terminal ||
    !inputDigest ||
    savedDigest !== inputDigest ||
    (typeof record.inputDigest === "string" && record.inputDigest !== inputDigest)
  ) {
    return { ok: false, reason: "replay_incomplete", streamed: true, ...(receipt && { receipt }) };
  }
  return {
    ok: terminal.reason === "completed",
    reason: terminal.reason,
    streamed: true,
    ...(terminal.completionKind ? { completionKind: terminal.completionKind } : {}),
    ...(typeof record.text === "string" ? { text: record.text } : {}),
    ...(record.profileResult &&
    typeof record.profileResult === "object" &&
    !Array.isArray(record.profileResult)
      ? { profileResult: structuredClone(record.profileResult) as Record<string, unknown> }
      : {}),
    receipt: {
      ...receipt,
      ...(record.outputReferenced === true ? { outputReferenced: true } : {}),
    },
  };
}
