import type { PetLongTaskContinuationDecision } from "./long-task.js";
import {
  isPetExecutionTarget,
  validPetExecutionBinding,
  isPetWorkExecutionBackend,
} from "./delegation.js";

/** Legacy backends and a new, verified selection are mutually exclusive. */
export function executionFields(input: {
  executionBackend?: unknown;
  executionTarget?: unknown;
  executionBinding?: unknown;
}) {
  const { executionBackend, executionTarget, executionBinding } = input;
  if (executionTarget === undefined && executionBinding === undefined) {
    if (executionBackend === undefined || executionBackend === "codeshell") return {};
    return isPetWorkExecutionBackend(executionBackend) ? { executionBackend } : null;
  }
  if (executionBackend !== undefined || !isPetExecutionTarget(executionTarget)) return null;
  // A queued claim is written before Host resolution. Without a binding it
  // may record a refusal but can never authorize a resume.
  if (executionBinding === undefined) return { executionTarget };
  if (!validPetExecutionBinding(executionTarget, executionBinding)) return null;
  return { executionTarget, executionBinding };
}

export function parseTaskContinuation(value: unknown): PetLongTaskContinuationDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.clientMessageId !== "string" ||
    !candidate.clientMessageId.trim() ||
    typeof candidate.objective !== "string" ||
    !candidate.objective.trim() ||
    (candidate.workspacePath !== null && typeof candidate.workspacePath !== "string") ||
    (candidate.targetSessionId !== undefined &&
      (typeof candidate.targetSessionId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(candidate.targetSessionId)))
  ) {
    return undefined;
  }
  const execution = executionFields(candidate);
  if (!execution) return undefined;
  return {
    clientMessageId: candidate.clientMessageId.slice(0, 256),
    objective: candidate.objective.trim().slice(0, 8_000),
    workspacePath:
      typeof candidate.workspacePath === "string" ? candidate.workspacePath.slice(0, 4_096) : null,
    ...(typeof candidate.targetSessionId === "string"
      ? { targetSessionId: candidate.targetSessionId }
      : {}),
    ...execution,
  };
}
