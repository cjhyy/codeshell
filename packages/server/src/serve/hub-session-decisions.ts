import type { ApprovalLeases, HubSubmission } from "../hub/approval-lease.js";

/** Use only the worker's route, including when a second tab keeps waiting. */
export function routeHubDecision(
  leases: ApprovalLeases,
  holderId: string,
  method: "agent/approve" | "agent/approvalKeepWaiting",
  input?: Record<string, unknown>,
):
  | { params: Record<string, unknown>; submission?: HubSubmission }
  | { error: number; message: string } {
  const id = input?.requestId;
  const approval = typeof id === "string" ? leases.get(id) : undefined;
  if (!approval || approval.sessionId !== input?.sessionId)
    return { error: -32009, message: "approval is no longer pending" };
  const { sessionId, requestId, connectionId, generation } = approval;
  const route = {
    sessionId,
    requestId,
    ...(connectionId !== undefined && { connectionId }),
    ...(generation !== undefined && { generation }),
  };
  if (method === "agent/approvalKeepWaiting") return { params: route };
  const decision = input.decision;
  if (
    !decision ||
    typeof decision !== "object" ||
    !("approved" in decision) ||
    typeof decision.approved !== "boolean"
  )
    return { error: -32602, message: "approval decision required" };
  try {
    const submission = leases.submit(requestId, holderId);
    return { params: { ...route, decision, decidedOn: "hub" }, submission };
  } catch (error) {
    return { error: -32009, message: (error as Error).message };
  }
}
