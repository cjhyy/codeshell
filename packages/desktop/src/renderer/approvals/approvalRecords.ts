import type { ApprovalRequestEnvelope } from "../../preload/types";

/** Request IDs can be reused by separate worker sessions. */
export function approvalKey(envelope: ApprovalRequestEnvelope): string {
  return JSON.stringify([envelope.sessionId ?? null, envelope.requestId]);
}

/**
 * The requests this page can act on, in queue order: one per request
 * identity, and never a question — a question is answered on its own card in
 * the session, and is not an approval.
 */
export function actionableApprovals(
  queue: readonly ApprovalRequestEnvelope[],
): ApprovalRequestEnvelope[] {
  const seen = new Set<string>();
  return queue.filter((envelope) => {
    if (envelope.request.toolName === "__ask_user__") return false;
    const key = approvalKey(envelope);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Past the deadline its runtime supplied: a decision would no longer be heard. */
export function approvalExpired(envelope: ApprovalRequestEnvelope, now: number): boolean {
  return envelope.expiresAt !== undefined && envelope.expiresAt <= now;
}

export function approvalSummary(envelope: ApprovalRequestEnvelope): string {
  const args = (envelope.request.args ?? {}) as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "url", "pattern", "query"] as const) {
    const value = args[key];
    if (typeof value === "string" && value) return value;
  }
  return envelope.request.description || envelope.request.toolName;
}

export function approvalMatches(
  envelope: ApprovalRequestEnvelope,
  query: string,
  reason?: string,
): boolean {
  if (!query) return true;
  const values = [
    envelope.requestId,
    envelope.sessionId,
    envelope.request.toolName,
    envelope.request.description,
    JSON.stringify(envelope.request.args ?? {}),
    reason,
  ];
  return values.some((value) => value?.toLocaleLowerCase().includes(query));
}
