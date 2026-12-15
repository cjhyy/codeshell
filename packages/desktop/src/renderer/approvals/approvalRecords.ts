import type { ApprovalRequestEnvelope } from "../../preload/types";

/** Request IDs can be reused by separate worker sessions. */
export function approvalKey(envelope: ApprovalRequestEnvelope): string {
  return approvalIdentity(envelope.sessionId, envelope.requestId);
}

/** The same identity from its parts, e.g. a resolution's optional session and its request id. */
export function approvalIdentity(sessionId: string | undefined, requestId: string): string {
  return JSON.stringify([sessionId ?? null, requestId]);
}

/** The parts of an identity made by `approvalIdentity`. */
export function approvalIdentityParts(key: string): { sessionId?: string; requestId: string } {
  const [sessionId, requestId] = JSON.parse(key) as [string | null, string];
  return sessionId === null ? { requestId } : { sessionId, requestId };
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

/**
 * How many requests wait for a person at `now`: each approval this page can
 * still act on, each live question and each other waiting request (a browser
 * handoff, a Panel confirmation), once per identity. Past its deadline a
 * request is no longer counted, even while it is still listed. The approvals
 * page, the navigation and the Dock badge show this one number.
 */
export function waitingForYouCount(
  queue: readonly ApprovalRequestEnvelope[],
  questions: readonly { key: string; expiresAt?: number }[],
  now: number,
  others: readonly string[] = [],
): number {
  const keys = new Set(
    actionableApprovals(queue)
      .filter((envelope) => !approvalExpired(envelope, now))
      .map(approvalKey),
  );
  for (const question of questions)
    if (question.expiresAt === undefined || question.expiresAt > now) keys.add(question.key);
  for (const key of others) keys.add(key);
  return keys.size;
}

/** The next deadline after `now` among these requests, if any. */
export function nextWaitingDeadline(
  queue: readonly ApprovalRequestEnvelope[],
  questions: readonly { expiresAt?: number }[],
  now: number,
): number | undefined {
  const next = Math.min(
    ...[
      ...queue.map((envelope) => envelope.expiresAt),
      ...questions.map((q) => q.expiresAt),
    ].filter((at): at is number => at !== undefined && at > now),
  );
  return Number.isFinite(next) ? next : undefined;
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
