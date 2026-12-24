import { isDeepStrictEqual } from "node:util";
import type { PanelHostBridge } from "@cjhyy/code-shell-core/extension";
import type { AgentPanelToolDescriptorWire } from "../shared/agent-panels.js";
import type { ApprovedPanelInvoke, PanelToolDeclarationRead } from "./panel-host-bridge.js";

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

/** What one approved Panel invocation was approved for. */
export interface ApprovedPanelToolBinding {
  kind: "panel-tool";
  panelId: string;
  tool: AgentPanelToolDescriptorWire;
}

function isApprovedPanelToolBinding(value: unknown): value is ApprovedPanelToolBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { kind, panelId, tool } = value as Record<string, unknown>;
  if (kind !== "panel-tool" || typeof panelId !== "string" || !panelId) return false;
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  const { name, description, inputSchema, readOnly } = tool as Record<string, unknown>;
  return (
    typeof name === "string" &&
    typeof description === "string" &&
    typeof readOnly === "boolean" &&
    !!inputSchema &&
    typeof inputSchema === "object" &&
    !Array.isArray(inputSchema)
  );
}

/**
 * The `panels` seam for one external call that carries an approval binding:
 * only the approved panel and tool can be invoked, and only through the
 * bridge's declaration-checked invoke. A binding this host cannot honour
 * refuses the call instead of running it unchecked.
 */
export function bindApprovedPanelTool(
  toolName: string,
  binding: unknown,
  panels: PanelHostBridge | undefined,
): PanelHostBridge {
  const invokeApproved = (panels as { invokeApproved?: ApprovedPanelInvoke } | undefined)
    ?.invokeApproved;
  if (toolName !== "Panel" || !isApprovedPanelToolBinding(binding) || !panels || !invokeApproved)
    throw new Error("This call's approval cannot be checked by this host; it was not run.");
  const approved = binding;
  return {
    ...panels,
    invoke: async (panelId, name, args) =>
      panelId === approved.panelId && name === approved.tool.name
        ? invokeApproved(panelId, name, args, approved.tool)
        : {
            ok: false as const,
            panelId,
            toolName: name,
            detail: `Panel call ${panelId}/${name} is not the one that was approved; it was not run.`,
          },
  };
}
