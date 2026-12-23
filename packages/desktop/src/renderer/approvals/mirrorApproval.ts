import type { ApprovalRequestEnvelope } from "../../preload/types";

function logFailure(error: unknown) {
  try {
    window.codeshell.log?.("approval.mirror.failed", { error: String(error) });
  } catch {
    // Diagnostics must not change an already accepted decision.
  }
}

/**
 * Tells phones about a decision an external runtime already accepted.
 * Best-effort: a disconnected peer must not turn a successful approval into a
 * retryable delivery failure. Core announces its own resolutions itself.
 */
export function mirrorApproval(env: ApprovalRequestEnvelope, approved: boolean) {
  if (env.source !== "external-runtime") return;
  try {
    const mirrored = window.codeshell.mobileRemote?.notifyApprovalResolved?.({
      requestId: env.requestId,
      sessionId: env.sessionId,
      approved,
    });
    void Promise.resolve(mirrored).catch(logFailure);
  } catch (error) {
    logFailure(error);
  }
}
