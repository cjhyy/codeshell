import {
  isPetExecutionTarget,
  samePetTarget,
  type PetExecutionTarget,
  type PetExecutionOption,
} from "./execution-target.js";
export * from "./execution-target.js";

export const DELEGATE_WORK_TOOL_NAME = "DelegateWork";

/** Legacy wire values only. A historical codex placeholder is never an execution grant. */
export const PET_WORK_EXECUTION_BACKENDS = ["codeshell", "codex"] as const;

/** Execution backend selected explicitly by Mimi from the user's request. */
export type PetWorkExecutionBackend = (typeof PET_WORK_EXECUTION_BACKENDS)[number];

export function isPetWorkExecutionBackend(value: unknown): value is PetWorkExecutionBackend {
  return (PET_WORK_EXECUTION_BACKENDS as readonly unknown[]).includes(value);
}

/** Host-provided closed set visible to Mimi for one manager turn. */
export interface PetWorkspaceOption {
  id: string;
  name: string;
  description?: string;
  executionTargets?: readonly PetExecutionOption[];
}

/** Host-provided closed set of existing Work Sessions Mimi may continue. */
export interface PetReusableSessionOption {
  /** Host preview for the model. Actual permissions are decided at launch. */
  permission?: import("@cjhyy/code-shell-core/browser/session").PermissionMode;
  /** Opaque turn-scoped selector; never an unvalidated model-authored Session id. */
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  /**
   * Last activity time (epoch ms), when the host knows it. Sessions inactive
   * beyond the staleness threshold are trimmed from the per-turn snapshot;
   * entries without a timestamp are always kept.
   */
  lastActiveAt?: number;
}

export function isPetEstimateMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 43_200;
}

/** Structured decision produced only by a successful DelegateWork tool call. */
export interface PetWorkDelegation {
  /** Estimate supplied with the task, independent of a deadline or execution budget. */
  estimatedMinutes?: number;
  workspaceId: string;
  objective: string;
  /** Omitted/CodeShell keeps the normal Work Session executor. */
  executionBackend?: PetWorkExecutionBackend;
  executionTarget?: PetExecutionTarget;
  /** Opaque id from the host-provided reusable Session set; absent means create. */
  reusableSessionId?: string;
  /** Mimi's explicit continuity judgment, grounded in the selected host candidate. */
  continuationEvidence?: PetSessionContinuationEvidence;
}

export interface PetSessionContinuationEvidence {
  /** Exact displayed name of the prior concrete work thread. */
  priorThread: string;
  /** Why this objective continues that thread and needs its existing context or state. */
  reason: string;
}

export interface PetWorkSessionDecision {
  mode: "new" | "reuse";
  reason: "new_work" | "grounded_continuation";
  requestedSessionId?: string;
  reusableSessionId?: string;
}

export interface PetWorkDelegationDecision {
  ok: boolean;
  error?: string;
  sessionDecision?: PetWorkSessionDecision;
}

export type PetWorkDelegationNormalization =
  | { ok: true; delegation: PetWorkDelegation; sessionDecision: PetWorkSessionDecision }
  | { ok: false; error: string };

/** Keep evidence grounding identical to the bounded candidate labels shown to Mimi. */
export function petDelegationDisplay(value: string, maximum: number): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, maximum);
}

/**
 * Reuse is an affirmative, grounded model judgment, never an inference from a
 * valid selector. This gate verifies the evidence contract, not topic similarity;
 * independent tool, profile, and host callers must all use the same decision.
 */
export function normalizePetWorkDelegation(
  request: PetWorkDelegation,
  reusableSessions: readonly PetReusableSessionOption[],
  workspaces?: readonly PetWorkspaceOption[],
): PetWorkDelegationNormalization {
  if (
    Object.keys(request).some(
      (key) =>
        ![
          "workspaceId",
          "objective",
          "estimatedMinutes",
          "executionBackend",
          "executionTarget",
          "reusableSessionId",
          "continuationEvidence",
        ].includes(key),
    ) ||
    (request.executionBackend !== undefined && !isPetWorkExecutionBackend(request.executionBackend))
  )
    return { ok: false, error: "Unexpected delegation arguments." };
  if (request.executionTarget !== undefined) {
    const target = request.executionTarget;
    const options = workspaces?.find((w) => w.id === request.workspaceId)?.executionTargets;
    if (
      request.executionBackend !== undefined ||
      !isPetExecutionTarget(target) ||
      !options?.some((o) => !o.unavailable && samePetTarget(o, target))
    ) {
      return {
        ok: false,
        error: "Execution target unavailable in this Workspace. Do not substitute another target.",
      };
    }
  }
  if (request.estimatedMinutes !== undefined && !isPetEstimateMinutes(request.estimatedMinutes))
    return { ok: false, error: "estimated_minutes must be an integer between 1 and 43200." };
  const { reusableSessionId, continuationEvidence, ...newDelegation } = request;
  const newSession = (
    reason: PetWorkSessionDecision["reason"],
  ): PetWorkDelegationNormalization => ({
    ok: true,
    delegation: newDelegation,
    sessionDecision: {
      mode: "new",
      reason,
      ...(reusableSessionId ? { requestedSessionId: reusableSessionId } : {}),
    },
  });
  if (reusableSessionId === undefined) return newSession("new_work");
  if (
    typeof reusableSessionId !== "string" ||
    !reusableSessionId ||
    reusableSessionId !== reusableSessionId.trim()
  ) {
    return { ok: false, error: "session_id must be one exact non-blank reusable Session id." };
  }
  const candidate = reusableSessions.find((session) => session.id === reusableSessionId);
  if (!candidate) {
    return {
      ok: false,
      error: `unknown session_id ${JSON.stringify(reusableSessionId)}. Copy one exact id from the reusable Session list.`,
    };
  }
  if (candidate.workspaceId !== request.workspaceId) {
    return {
      ok: false,
      error:
        `session_id ${JSON.stringify(reusableSessionId)} belongs to Workspace ` +
        `${JSON.stringify(candidate.workspaceId)}, not ${JSON.stringify(request.workspaceId)}. ` +
        "Do not send this pair again. Inspect the intended Session and correct its Workspace or selector. A rejected continuation does not authorize creating a replacement Session.",
    };
  }
  if (continuationEvidence === undefined) {
    return {
      ok: false,
      error:
        "session_continuation is required for an explicit session_id. Inspect Sessions and supply grounded evidence; no replacement Session was created.",
    };
  }
  if (
    !continuationEvidence ||
    typeof continuationEvidence !== "object" ||
    Array.isArray(continuationEvidence) ||
    Object.keys(continuationEvidence).some((key) => key !== "priorThread" && key !== "reason") ||
    typeof continuationEvidence.priorThread !== "string" ||
    !continuationEvidence.priorThread.trim() ||
    continuationEvidence.priorThread.length > 4_096 ||
    typeof continuationEvidence.reason !== "string" ||
    !continuationEvidence.reason.trim() ||
    continuationEvidence.reason.length > 2_000
  ) {
    return {
      ok: false,
      error:
        "Invalid session_continuation. Supply the exact prior_thread and a non-empty reason; no replacement Session was created.",
    };
  }
  const priorThread = petDelegationDisplay(continuationEvidence.priorThread, 4_096);
  if (petDelegationDisplay(candidate.name, 256) !== priorThread) {
    return {
      ok: false,
      error:
        "session_continuation.prior_thread must quote the selected Session's entire displayed name. Inspect Sessions before retrying; no replacement Session was created.",
    };
  }
  return {
    ok: true,
    delegation: {
      ...newDelegation,
      reusableSessionId,
      continuationEvidence: { priorThread, reason: continuationEvidence.reason.trim() },
    },
    sessionDecision: {
      mode: "reuse",
      reason: "grounded_continuation",
      requestedSessionId: reusableSessionId,
      reusableSessionId,
    },
  };
}
