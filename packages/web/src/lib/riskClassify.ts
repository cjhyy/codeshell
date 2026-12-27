/** Display the shared operation details and normalize the Host risk for phone and Web. */
import {
  approvalDetails,
  approvalText,
  type ApprovalDetails,
} from "@cjhyy/code-shell-session-client";
import { t } from "../i18n/translate.js";

export type Risk = "low" | "medium" | "high";

/** An MCP tool goes by its own name and its server's: the registered one can hide both. */
export function approvalToolName(request: {
  toolName: string;
  mcp?: { server: string; tool: string };
}): string {
  const { mcp, toolName } = request;
  return approvalText(mcp ? `${mcp.server} · ${mcp.tool}` : toolName);
}

export function summarizeApproval(
  args: Record<string, unknown> | undefined,
  risk?: string,
  toolName?: string,
  description = "",
): ApprovalDetails & { risk: Risk } {
  const details = approvalDetails(args, description);
  // Match on the tool NAME, never on arg shape: a third-party/MCP tool whose
  // args happen to carry source/scope/resource must not masquerade as a
  // data-source read (nor shadow its real `command`/`file_path` summary).
  const source = args?.source;
  const scope = args?.scope;
  const resource = args?.resource;
  if (
    !details.tooLong &&
    toolName === "ReadSource" &&
    typeof source === "string" &&
    source.length > 0 &&
    typeof scope === "string" &&
    scope.length > 0 &&
    typeof resource === "string" &&
    resource.length > 0
  ) {
    details.summary = approvalText(
      t("mobile.approval.readSourceSummary", { source, scope, resource }),
    );
  }
  // Normalize the server-supplied risk. The three known levels pass through;
  // anything else (absent → fall through to medium default; but an UNKNOWN
  // non-empty value like "critical" from a corrupted/malicious server) must NOT
  // silently downgrade to medium — fail SAFE to "high" so the badge can't
  // under-state a dangerous op and nudge an approve. The core permission engine
  // is still authoritative; this only governs the user-visible badge.
  let r: Risk;
  if (risk === "low" || risk === "medium" || risk === "high") {
    r = risk;
  } else if (risk === undefined || risk === "") {
    r = "medium"; // unspecified → the historical neutral default
  } else {
    r = "high"; // unrecognized non-empty value → fail safe (don't under-state)
  }
  return { ...details, risk: r };
}
