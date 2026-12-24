export function askUserApprovalRequest(question: string, options?: Record<string, unknown>) {
  // External approvals share the native ApprovalRequest wire contract. The
  // renderer reads presentation fields from args, not the request's top level.
  // Runtime-only controls (cancellation, deadlines) never cross the wire.
  const {
    signal: _signal,
    throwOnFailure: _throwOnFailure,
    autoResolveMs: _autoResolveMs,
    onOutcome: _onOutcome,
    ...presentation
  } = options ?? {};
  return {
    toolName: "__ask_user__",
    args: { ...presentation, question },
    description: question,
    riskLevel: "low" as const,
  };
}

export interface ExternalApprovalDecision {
  approved: boolean;
  failure?: "cancelled" | "timed_out" | "unavailable";
  reason?: string;
  /**
   * Main's own wording for the model when the person gave no reason (Mimi's IM
   * refusal). The runtime receives it as the reason; the log never keeps it.
   */
  explanation?: string;
  answer?: string;
  /** Remember the approval for `scope`; set only by the Host when it parses the answer. */
  always?: boolean;
  scope?: "once" | "session" | "project";
  pathScope?: "file" | "dir" | "tool";
}
