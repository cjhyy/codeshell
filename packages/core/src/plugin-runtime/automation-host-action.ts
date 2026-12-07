import { parsePluginAutomationInput } from "../automation/plugin-input.js";
import type { PluginInvocationHostContext } from "./external-host-action.js";
import type { PluginHostCall } from "./host-authority.js";

export async function preparePluginAutomationCall(
  installKey: string,
  digest: string,
  method: string,
  input: unknown,
  context: PluginInvocationHostContext,
  signal: AbortSignal,
): Promise<Extract<PluginHostCall, { capability: "automations" }>> {
  const {
    rootSessionId,
    sessionId: activeSessionId,
    requestDelegatedToolApproval,
  } = context.session;
  const sessionId = rootSessionId ?? activeSessionId;
  if (!sessionId) throw new Error("SESSION_REQUIRED");
  const check = () => {
    if (signal.aborted) throw new Error("CANCELLED");
    context.assertCurrent();
  };
  const base = { installKey, digest, sessionId, capability: "automations" as const };
  check();
  if (method === "list") {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length)
      throw new Error("INVALID_ARGUMENT");
    return { ...base, method, input: {} };
  }
  if (method !== "create") throw new Error("NOT_SUPPORTED");
  if (!requestDelegatedToolApproval) throw new Error("SESSION_REQUIRED");
  const job = parsePluginAutomationInput(input);
  if (!job) throw new Error("INVALID_ARGUMENT");
  const decision = await requestDelegatedToolApproval({
    toolName: "PluginCreateAutomation",
    args: { ...job },
    reason:
      `Native plugin ${installKey} requested a scheduled automation for this Session. ` +
      `It runs unattended with "${job.permissionLevel}" permission.`,
    // Full-access mode approves this turn's calls, not a standing job created by a plugin.
    requireExplicitApproval: true,
    signal,
  });
  check();
  if (!decision.approved) throw new Error("APPROVAL_DENIED");
  return { ...base, method, input: job };
}
