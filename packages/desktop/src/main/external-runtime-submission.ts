import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-lifecycle.js";
import { externalInputDigest } from "./external-runtime-receipt.js";
import { assertExternalSubmission } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  findExternalSubmissionReceipt,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import { readExternalSubmissionHistory } from "./external-submission-history.js";

export function normalizeExternalSubmission(input: DesktopExternalRuntimeTurnInput | string) {
  const { submissionTarget, ...turnInput } = typeof input === "string" ? { text: input } : input;
  if (turnInput.operationId !== undefined) {
    if (turnInput.clientMessageId && turnInput.clientMessageId !== turnInput.operationId)
      throw new Error("External operation ID must match clientMessageId");
    turnInput.clientMessageId = turnInput.operationId;
  }
  if (
    turnInput.clientMessageId !== undefined &&
    (typeof turnInput.clientMessageId !== "string" ||
      !turnInput.clientMessageId.trim() ||
      turnInput.clientMessageId.length > 512 ||
      turnInput.clientMessageId.includes("\0"))
  )
    throw new Error("Invalid external operation ID");
  assertExternalSubmission(turnInput);
  return { turnInput, submissionTarget };
}

/** Resolve a cold receipt without opening a CLI or a journal writer. */
export function readRuntimeSubmission(
  transcript: string,
  sessionId: string,
  turnInput: DesktopExternalRuntimeTurnInput,
  configuration: string,
  expectedGoal?: { goalId: string; revision: number },
): ExternalRuntimeTurnOutcome | undefined {
  if (!turnInput.clientMessageId) return undefined;
  const { accepted, receipt, orphaned, complete } = readExternalSubmissionHistory(
    transcript,
    turnInput.clientMessageId,
  );
  if (!accepted && !orphaned && !complete)
    return { ok: false, reason: "replay_incomplete", streamed: true };
  return findExternalSubmissionReceipt(
    sessionId,
    accepted,
    turnInput,
    externalInputDigest(turnInput, configuration, expectedGoal),
    () => receipt,
    orphaned,
  );
}
