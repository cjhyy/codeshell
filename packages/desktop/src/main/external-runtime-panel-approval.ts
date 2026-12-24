import { isDeepStrictEqual } from "node:util";
import type { ApprovedPanelToolBinding } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { PanelToolDeclarationRead } from "./panel-host-bridge.js";

/** Owner-only, read-only lookup of the declaration an invocation would reach. */
export type PanelToolDeclarationLookup = (
  sessionId: string,
  panelId: string,
  toolName: string,
  signal?: AbortSignal,
) => Promise<PanelToolDeclarationRead>;

type ApprovalRequest = { toolName: string; args?: unknown };
type ApprovalOptions = { signal?: AbortSignal; detached?: boolean };
/** Failures Main's external approval decision already carries. */
type PanelRefusal = {
  approved: false;
  failure: "timed_out" | "cancelled" | "unavailable";
  reason: string;
};

const FAILURE: Record<
  Extract<PanelToolDeclarationRead, { status: "unavailable" }>["outcome"],
  PanelRefusal["failure"]
> = {
  no_owner: "unavailable",
  window_closed: "unavailable",
  dispatch_failed: "unavailable",
  failed: "unavailable",
  timed_out: "timed_out",
  cancelled: "cancelled",
};

function panelInvokeTarget(request: ApprovalRequest) {
  const args = request.args;
  if (request.toolName !== "Panel" || !args || typeof args !== "object") return undefined;
  const { action, panel_id, tool_name } = args as Record<string, unknown>;
  if (action !== "invoke") return undefined;
  // Same normalisation the Panel tool applies before it invokes.
  const panelId = typeof panel_id === "string" ? panel_id.trim() : "";
  const toolName = typeof tool_name === "string" ? tool_name.trim() : "";
  return panelId && toolName ? { panelId, toolName } : undefined;
}

function refusal(read: Exclude<PanelToolDeclarationRead, { status: "declared" }>): PanelRefusal {
  return read.status === "undeclared"
    ? { approved: false, failure: "unavailable", reason: read.detail }
    : {
        approved: false,
        failure: FAILURE[read.outcome],
        reason: `Could not read the Panel App's current tool declaration: ${read.detail}`,
      };
}

/**
 * Main's `approval/request` for an external runtime, asking about a Panel
 * invocation only when the session's owning window currently declares the
 * tool, and only approving the declaration that was current when it asked.
 *
 * The Host sends `approval/request` only after its exposure and permission
 * rules decided this call needs the user, so full access, denied and
 * unexposed calls never reach the lookup. The check can refuse a request but
 * never approves one the user did not. Each request keeps its own snapshot;
 * the match is a per-request consistency check, not a review of the tool —
 * the Panel bridge still re-validates the declaration and input when it runs.
 */
export function askWithCurrentPanelDeclaration<
  Q extends ApprovalRequest,
  R extends { approved: boolean },
>(
  requestApproval: (sessionId: string, request: Q, options?: ApprovalOptions) => Promise<R>,
  lookup: PanelToolDeclarationLookup | undefined,
  current: () => boolean,
): (sessionId: string, request: Q, options?: ApprovalOptions) => Promise<R | PanelRefusal> {
  return async (sessionId, request, options) => {
    const target = lookup && panelInvokeTarget(request);
    if (!target) return requestApproval(sessionId, request, options);
    const signal = options?.signal;
    const read = () => lookup(sessionId, target.panelId, target.toolName, signal);
    const settle = (): PanelRefusal | undefined => {
      if (signal?.aborted) {
        return { approved: false, failure: "cancelled", reason: "The request was withdrawn" };
      }
      if (!current()) {
        return {
          approved: false,
          failure: "unavailable",
          reason: "External runtime authority was revoked",
        };
      }
      return undefined;
    };

    const before = await read();
    const stale = settle();
    if (stale) return stale;
    if (before.status !== "declared") return refusal(before);

    const decision = await requestApproval(sessionId, request, options);
    if (!decision.approved) return decision;

    const after = await read();
    const late = settle();
    if (late) return late;
    if (after.status !== "declared") return refusal(after);
    if (!isDeepStrictEqual(after.tool, before.tool)) {
      return {
        approved: false,
        failure: "unavailable",
        reason: `Panel App tool '${target.toolName}' changed while waiting for approval; ask again`,
      };
    }
    // Rides back with this one call (Core ToolContext.approvalBinding) so the
    // Panel bridge can refuse a different declaration right before it runs.
    const { name, description, inputSchema, readOnly } = before.tool;
    const binding: ApprovedPanelToolBinding = {
      kind: "panel-tool",
      panelId: target.panelId,
      tool: structuredClone({ name, description, inputSchema, readOnly }),
    };
    return { ...decision, binding };
  };
}
