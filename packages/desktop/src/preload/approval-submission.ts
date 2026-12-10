/**
 * How a window's approval decision travels. A person's own click sends one
 * object marked `manual`; only that marker lets the Host and Main log the
 * decision as theirs. Automatic answers (full access, a closed Quick Chat)
 * keep the positional forms, which can carry no marker, so a new automatic
 * caller is never logged as a person by mistake.
 */

/** One decision, as `window.codeshell.approve` receives it in object form. */
export interface ApprovalSubmission {
  /** Absent for the legacy single-session form. */
  sessionId?: string;
  requestId: string;
  decision: "approve" | "deny";
  reason?: string;
  /** The answer to a model question. */
  answer?: string;
  scope?: "once" | "session" | "project";
  pathScope?: "file" | "dir" | "tool";
  /** A person made this decision by hand; it is logged. */
  manual?: true;
}

type Scope = NonNullable<ApprovalSubmission["scope"]>;
type PathScope = NonNullable<ApprovalSubmission["pathScope"]>;
const isScope = (value: unknown): value is Scope =>
  value === "once" || value === "session" || value === "project";
const isPathScope = (value: unknown): value is PathScope =>
  value === "file" || value === "dir" || value === "tool";
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function submission(fields: {
  sessionId?: unknown;
  requestId: unknown;
  decision: unknown;
  reason?: unknown;
  answer?: unknown;
  scope?: unknown;
  pathScope?: unknown;
  manual?: unknown;
}): ApprovalSubmission {
  const sessionId = text(fields.sessionId);
  const reason = text(fields.reason);
  const answer = text(fields.answer);
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    requestId: text(fields.requestId) ?? "",
    // Anything but an explicit approval is a denial.
    decision: fields.decision === "approve" ? "approve" : "deny",
    ...(reason !== undefined ? { reason } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(isScope(fields.scope) ? { scope: fields.scope } : {}),
    ...(isPathScope(fields.pathScope) ? { pathScope: fields.pathScope } : {}),
    ...(fields.manual === true ? { manual: true as const } : {}),
  };
}

/**
 * Reads any of `approve`'s call forms:
 * - `approve({ sessionId?, requestId, decision, reason?, answer?, scope?, pathScope?, manual? })`
 * - `approve(sessionId, requestId, decision, reason?, answer?, scope?, pathScope?)`
 * - `approve(requestId, decision, reason?, answer?, scope?, pathScope?)` (legacy)
 */
export function readApprovalSubmission(args: readonly unknown[]): ApprovalSubmission {
  const [first, second, third, fourth, fifth, sixth, seventh] = args;
  if (first && typeof first === "object")
    return submission(first as { requestId: unknown; decision: unknown });
  if (typeof second === "string" && second !== "approve" && second !== "deny")
    return submission({
      sessionId: first,
      requestId: second,
      decision: third,
      reason: fourth,
      answer: fifth,
      scope: sixth,
      pathScope: seventh,
    });
  // Legacy: scope and pathScope ride in the slots after the answer, which
  // callers leave undefined, so each may sit one slot early.
  return submission({
    requestId: first,
    decision: second,
    reason: third,
    answer: fourth,
    scope: fifth ?? sixth,
    pathScope: sixth ?? seventh,
  });
}

/**
 * `agent/approve` params. The approve branch matches Core's ApprovalResult: a
 * one-off approval carries no range; a session or project one is remembered.
 */
export function kernelApproveParams(s: ApprovalSubmission): Record<string, unknown> {
  let decision: Record<string, unknown>;
  if (s.decision === "approve") {
    decision = { approved: true };
    if (s.answer !== undefined) decision.answer = s.answer;
    if (s.scope && s.scope !== "once") {
      decision.always = true;
      decision.scope = s.scope;
      if (s.pathScope && s.pathScope !== "tool") decision.pathScope = s.pathScope;
    }
  } else {
    decision = { approved: false, ...(s.reason !== undefined ? { reason: s.reason } : {}) };
  }
  return {
    ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
    requestId: s.requestId,
    decision,
    // The Host logs a marked decision and removes the marker before Core.
    ...(s.manual ? { manual: true } : {}),
  };
}

/** The `externalRuntime:approvalDecision` payload; Main logs it only when marked. */
export function externalDecisionPayload(s: ApprovalSubmission): Record<string, unknown> {
  return {
    requestId: s.requestId,
    approved: s.decision === "approve",
    ...(s.reason !== undefined ? { reason: s.reason } : {}),
    ...(s.answer !== undefined ? { answer: s.answer } : {}),
    ...(s.scope ? { scope: s.scope } : {}),
    ...(s.pathScope ? { pathScope: s.pathScope } : {}),
    ...(s.manual ? { manual: true } : {}),
  };
}
