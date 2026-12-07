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
    (r.runId !== undefined && typeof r.runId !== "string")
  )
    return undefined;
  return r as ImmediateDelegationReceipt;
}
