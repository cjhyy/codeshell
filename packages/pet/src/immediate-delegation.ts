import { isPetRuntimeId, isPetExecutionTarget } from "./execution-target.js";
import type { PetWorkDelegation } from "./delegation.js";

/** A private manager tool callback. The model cannot supply a turn token or invocation id. */
export const PET_IMMEDIATE_DELEGATION = "mimi.delegate";
export type ImmediateWorkAction = "inspect" | "append" | "correct" | "cancel";

export type ImmediateDelegationInput = {
  token: string;
  callId: string;
  /** Host-disclosed invocation identity for external bridges without a stable provider call id. */
  ticket?: string;
} & (
  | { delegation: PetWorkDelegation }
  | {
      control: { selector: string; action: ImmediateWorkAction; workspaceId: string; text: string };
    }
);

export interface ImmediateControlResult {
  status:
    | "unchanged"
    | "queued"
    | "revised"
    | "correction_queued"
    | "stopped"
    | "stale"
    | "unavailable"
    | "unknown";
  detail: string;
  allowedActions: ImmediateWorkAction[];
}

export interface ImmediateDelegationReceipt {
  executionTarget?: PetWorkDelegation["executionTarget"];
  runtimeId?: string;
  taskId: string;
  sessionId: string;
  attempt: number;
  clientMessageId: string;
  runId?: string;
  status: string;
  selector: string;
  allowedActions: ImmediateWorkAction[];
}

export type ImmediateDelegationRequest = (
  sessionId: string,
  args: ImmediateDelegationInput,
) => Promise<unknown>;

export function immediateReceipt(value: unknown): ImmediateDelegationReceipt | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Partial<ImmediateDelegationReceipt>;
  if (
    ![r.taskId, r.sessionId, r.clientMessageId, r.status, r.selector].every(
      (v) => typeof v === "string" && v.length > 0 && v.length <= 256,
    ) ||
    !Array.isArray(r.allowedActions) ||
    r.allowedActions.some(
      (action) => !["inspect", "append", "correct", "cancel"].includes(action),
    ) ||
    !Number.isSafeInteger(r.attempt) ||
    r.attempt! < 1 ||
    (r.runId !== undefined && (typeof r.runId !== "string" || !r.runId || r.runId.length > 256)) ||
    (r.executionTarget === undefined
      ? r.runtimeId !== undefined
      : !isPetExecutionTarget(r.executionTarget) ||
        !isPetRuntimeId(r.runtimeId) ||
        (r.executionTarget.kind === "runtime" && r.executionTarget.id !== r.runtimeId))
  )
    return undefined;
  return {
    taskId: r.taskId!,
    sessionId: r.sessionId!,
    clientMessageId: r.clientMessageId!,
    attempt: r.attempt!,
    status: r.status!,
    selector: r.selector!,
    allowedActions: r.allowedActions,
    ...(r.runId && { runId: r.runId }),
    ...(r.executionTarget && { executionTarget: r.executionTarget, runtimeId: r.runtimeId }),
  };
}
