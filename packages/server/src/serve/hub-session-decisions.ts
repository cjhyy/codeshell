import { randomUUID } from "node:crypto";
import type { WorkerBridgeCore } from "../worker-bridge-core.js";
import type { ApprovalLeases, HubApproval, HubSubmission } from "../hub/approval-lease.js";

/** Workspace-wide approval leases cannot represent a private view. Until a
 * scoped approver is available, explicitly refuse instead of leaking or hanging. */
export function declinePrivateApproval(
  bridge: Pick<WorkerBridgeCore, "request">,
  approval: HubApproval,
) {
  const { sessionId, requestId, connectionId, generation } = approval;
  void bridge
    .request(
      "agent/approve",
      {
        sessionId,
        requestId,
        connectionId,
        generation,
        decision: { approved: false, reason: "Hub 快聊暂不支持交互审批。" },
      },
      {
        id: "quick-chat-decline-" + randomUUID(),
        consume: true,
        settleOnExit: true,
        failFast: true,
        timeoutMs: 5000,
        meta: { origin: "host", producer: "hub-quick-chat" },
      },
    )
    .catch(() => {});
}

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
  if (method === "agent/approvalKeepWaiting")
    return { params: route, submission: leases.submit(requestId, holderId, true) };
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

/** A successful ACK may be the only ending from a legacy worker. A worker
 * that no longer has the prompt cannot accept another answer either. */
export function finishHubDecision(
  leases: ApprovalLeases,
  submission: HubSubmission,
  error: unknown,
  notify: (method: string, params: Record<string, unknown>) => void,
) {
  if (submission.waiting) {
    if (leases.finishSubmission(submission, false))
      notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
    return;
  }
  const data = (error as { data?: { failure?: string; delivery?: string } } | null)?.data;
  const terminal = !error || data?.failure === "not_pending";
  if (!terminal && data?.delivery === "unknown") return;
  if (!leases.finishSubmission(submission, terminal)) return;
  if (!terminal) return notify("serve/approvalSnapshot", { approvals: leases.snapshot() });
  const { sessionId, requestId, connectionId, generation } = submission;
  notify("agent/approvalResolved", { sessionId, requestId, connectionId, generation });
}
