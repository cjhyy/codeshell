import type { PanelHostBridge } from "@cjhyy/code-shell-core/extension";

/** The Panel tool declaration a person approved. */
export interface ApprovedPanelTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

/** A panel bridge that can refuse a declaration changed since approval. */
type ApprovedPanelInvoke = (
  panelId: string,
  toolName: string,
  args: Record<string, unknown>,
  approved: ApprovedPanelTool,
) => ReturnType<NonNullable<PanelHostBridge["invoke"]>>;

/** What one approved Panel invocation was approved for. */
export interface ApprovedPanelToolBinding {
  kind: "panel-tool";
  panelId: string;
  tool: ApprovedPanelTool;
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
