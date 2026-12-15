import type { PanelHostBridge } from "@cjhyy/code-shell-core/extension";
import type {
  AgentPanelHostRequest,
  AgentPanelHostResult,
  AgentPanelToolDescriptorWire,
} from "../shared/agent-panels.js";
import type { PanelHostDispatchOutcome } from "./panel-host-routing.js";

type PanelHostCall = (
  action: AgentPanelHostRequest["action"],
  extra?: Partial<Omit<AgentPanelHostRequest, "requestId" | "routing" | "sessionId" | "action">>,
) => Promise<AgentPanelHostResult>;

/**
 * Turn a failed panel-host result into a sentence the model can act on.
 *
 * Always prefers the host's own `detail`, which distinguishes the cases that
 * need opposite fixes ("no owning window" vs "the tool threw"). The fallback
 * exists only for a malformed reply and says so rather than inventing a cause.
 */
export function describePanelFailure(result: AgentPanelHostResult): string {
  if (result.ok === false && typeof result.detail === "string" && result.detail) {
    return result.detail;
  }
  return "panel host returned an unexpected result";
}

/**
 * The `panels` tool-context seam over one session's Panel host requests.
 * A failed discovery must surface as `failed`, never as an empty list —
 * "(no panels available)" would read to the model as a definitive answer.
 */
/** Invoke a Panel tool only if the loaded panel still declares `approved` exactly. */
export type ApprovedPanelInvoke = (
  panelId: string,
  toolName: string,
  args: Record<string, unknown>,
  approved: AgentPanelToolDescriptorWire,
) => ReturnType<NonNullable<PanelHostBridge["invoke"]>>;

export function createPanelHostBridge(
  call: PanelHostCall,
): PanelHostBridge & { invokeApproved: ApprovedPanelInvoke } {
  const invoke = async (
    panelId: string,
    toolName: string,
    args: Record<string, unknown>,
    approved?: AgentPanelToolDescriptorWire,
  ) => {
    const result = await call("invoke", {
      panelId,
      toolName,
      arguments: args,
      ...(approved ? { approvedDeclaration: approved } : {}),
    });
    return result.ok === true && "result" in result
      ? { ok: true as const, panelId, toolName, result: result.result }
      : {
          ok: false as const,
          panelId,
          toolName,
          detail: describePanelFailure(result),
        };
  };
  return {
    list: async () => {
      const result = await call("list");
      return result.ok === true && "panels" in result
        ? { items: result.panels as never[] }
        : { items: [], failed: describePanelFailure(result) };
    },
    open: async (panelId: string) => {
      const result = await call("open", { panelId });
      return result.ok === true
        ? { ok: true as const, panelId }
        : { ok: false as const, panelId, detail: describePanelFailure(result) };
    },
    tools: async (panelId: string) => {
      const result = await call("tools", { panelId });
      return result.ok === true && "tools" in result
        ? { items: result.tools as never[] }
        : { items: [], failed: describePanelFailure(result) };
    },
    invoke: (panelId: string, toolName: string, args: Record<string, unknown>) =>
      invoke(panelId, toolName, args),
    invokeApproved: invoke,
  };
}

/**
 * What the owning renderer currently declares for one Panel tool. Only a
 * `declared` answer from the owner describes a tool an invocation could reach;
 * every other status is a reason not to ask the user about it.
 */
export type PanelToolDeclarationRead =
  | { status: "declared"; tool: AgentPanelToolDescriptorWire }
  | { status: "undeclared"; detail: string }
  | {
      status: "unavailable";
      outcome: Exclude<PanelHostDispatchOutcome, "answered"> | "failed";
      detail: string;
    };

export function readPanelToolDeclaration(
  { result, outcome }: { result: AgentPanelHostResult; outcome: PanelHostDispatchOutcome },
  panelId: string,
  toolName: string,
): PanelToolDeclarationRead {
  if (outcome !== "answered") {
    return { status: "unavailable", outcome, detail: describePanelFailure(result) };
  }
  if (result.ok !== true || !("tools" in result) || !Array.isArray(result.tools)) {
    return { status: "unavailable", outcome: "failed", detail: describePanelFailure(result) };
  }
  const tool = result.tools.find((candidate) => candidate?.name === toolName);
  return tool
    ? { status: "declared", tool: structuredClone(tool) }
    : {
        status: "undeclared",
        detail: `Panel App tool '${toolName}' is not declared by the loaded ${panelId}`,
      };
}
