import type { NativePanelCapability } from "../plugins/native/panel-capabilities.js";
import { safePanelToolDescriptors } from "../tool-system/builtin/panel.js";
import { nativePluginPanelDeclarationDigest } from "../tool-system/panel-bridge.js";
import { validateToolArgsStrict } from "../tool-system/validation.js";
import type { PluginInvocationHostContext } from "./external-host-action.js";

const INVOCATION_START_WINDOW_MS = 15_000;
const MAX_ARGUMENT_BYTES = 64 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export async function callPluginPanelHost(
  installKey: string,
  digest: string,
  capability: NativePanelCapability,
  method: string,
  input: unknown,
  context: PluginInvocationHostContext,
  signal: AbortSignal,
): Promise<unknown> {
  const { session, boundTool } = context;
  const bridge = session.panels;
  if (!boundTool || !session.sessionId) throw new Error("SESSION_REQUIRED");
  if (!bridge) throw new Error("PANEL_UNAVAILABLE");
  const check = () => {
    if (signal.aborted) throw new Error("CANCELLED");
    context.assertCurrent();
  };
  check();
  if (capability === "panels") {
    if (method !== "list" && method !== "open") throw new Error("NOT_SUPPORTED");
    const listed = await bridge.list();
    check();
    if (listed.failed) throw new Error("PANEL_UNAVAILABLE");
    const panels = listed.items.map(({ id, title, source }) => ({ id, title, source }));
    if (method === "list") return panels;
    const panelId = record(input)?.panelId;
    if (typeof panelId !== "string" || !panels.some((panel) => panel.id === panelId))
      throw new Error("PANEL_UNAVAILABLE");
    if (boundTool.concurrencySafe) throw new Error("PERMISSION_DENIED");
    const opened = await bridge.open(panelId);
    check();
    if (!opened.ok || opened.panelId !== panelId) throw new Error("PANEL_UNAVAILABLE");
    return;
  }

  if (method !== "tools" && method !== "invoke") throw new Error("NOT_SUPPORTED");
  if (!bridge.tools) throw new Error("PANEL_UNAVAILABLE");
  const panelId = `panel-app:${capability.slice("panel:".length)}`;
  const queried = await bridge.tools(panelId);
  check();
  if (queried.failed) throw new Error("PANEL_UNAVAILABLE");
  const tools = safePanelToolDescriptors(queried.items);
  if (!tools) throw new Error("OPERATION_FAILED");
  if (method === "tools") return tools;
  if (!bridge.invoke) throw new Error("PANEL_UNAVAILABLE");

  const invocation = record(input);
  const toolName = invocation?.toolName;
  const args = record(invocation?.args);
  if (
    !args ||
    typeof toolName !== "string" ||
    Buffer.byteLength(JSON.stringify(args)) > MAX_ARGUMENT_BYTES
  )
    throw new Error("INVALID_ARGUMENT");
  const tool = tools.find((candidate) => candidate.name === toolName);
  if (!tool) throw new Error("TOOL_UNAVAILABLE");
  if (boundTool.concurrencySafe || (boundTool.readOnly && !tool.readOnly))
    throw new Error("PERMISSION_DENIED");
  if (validateToolArgsStrict(toolName, args, tool.inputSchema)) throw new Error("INVALID_ARGUMENT");
  const declarationDigest = nativePluginPanelDeclarationDigest(tool);
  if (!tool.readOnly) {
    if (!session.requestDelegatedToolApproval) throw new Error("SESSION_REQUIRED");
    const decision = await session.requestDelegatedToolApproval({
      toolName: "Panel",
      args: { action: "invoke", panel_id: panelId, tool_name: toolName, arguments: args },
      reason: `Native plugin ${installKey} requested a Panel App action for this Session.`,
      signal,
    });
    check();
    if (!decision.approved) throw new Error("APPROVAL_DENIED");
  }
  const result = await bridge.invoke(panelId, toolName, args, {
    installKey,
    digest,
    declarationDigest,
    expiresAtMs: Date.now() + INVOCATION_START_WINDOW_MS,
  });
  check();
  if (!result.ok || result.panelId !== panelId || result.toolName !== toolName)
    throw new Error("OPERATION_FAILED");
  return result.result ?? null;
}
