import { protectedApp } from "../../shared/protected-apps.js";
import type { ExternalRuntimeApprovals } from "../external-runtime-approvals.js";
import type { ProtectedAppAuthority, ProtectedAppRequest } from "./app-grants.js";

/** The question as the shared approval card, and every other reader, gets it. */
export function protectedAppApprovalRequest({ app, action }: ProtectedAppRequest) {
  const { name } = protectedApp(app);
  return {
    toolName: `Computer use: ${name}`,
    description: `AI 想操控受保护的应用 ${name}${action ? `（${action}）` : ""}，请在这台电脑的 CodeShell 窗口里确认。`,
    args: {},
    riskLevel: "high" as const,
    // Only a click in a CodeShell window on this computer may allow it.
    windowOnly: true as const,
    protectedApp: { app, ...(action ? { action } : {}) },
  };
}

/** Asks through the approval router every other Main prompt uses, which also
 * lists it with the pending items, restores it after a reload and denies it
 * at its deadline. */
export function confirmProtectedApp(
  approvals: () => Pick<ExternalRuntimeApprovals, "request"> | null,
): ProtectedAppAuthority["confirm"] {
  return async (request, signal) => {
    const decision = await approvals()?.request(
      request.session,
      { ...protectedAppApprovalRequest(request), reportFailure: true },
      { signal },
    );
    if (!decision) return "unanswered";
    if (decision.approved) return decision.scope === "session" ? "session" : "once";
    if (decision.failure === "timed_out") return "timed-out";
    return decision.failure ? "unanswered" : "denied";
  };
}
