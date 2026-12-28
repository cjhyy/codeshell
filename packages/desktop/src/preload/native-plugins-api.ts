import type { PluginApprovalSummary } from "@cjhyy/code-shell-core";
import type { NativePluginCapabilityDecision, PluginApprovalArgs } from "../shared/plugin-library";
import type { NativePluginRuntimeAction, NativePluginRuntimeView } from "../shared/native-plugins";

export interface NativePluginsApi {
  /** Approve or revoke a whole plugin: its native entry, hooks and MCP servers at once. */
  approvePlugin(installKey: string, review: { hooks: string; mcp: string }): Promise<PluginApprovalSummary[]>;
  revokePlugin(installKey: string): Promise<PluginApprovalSummary[]>;
  setNativePluginCapability(decision: NativePluginCapabilityDecision): Promise<void>;
  /** Native plugins in the running agent worker; never starts a worker. */
  nativePluginRuntime(
    action: NativePluginRuntimeAction,
    installKey?: string,
  ): Promise<NativePluginRuntimeView>;
  /** The end of a plugin's log, or "" when there is none to show. */
  nativePluginLog(installKey: string): Promise<string>;
}

/** Plugin decisions and the runtime state Main reads from the worker. */
export function createNativePluginsApi(ipc: {
  invoke: (channel: string, ...args: unknown[]) => Promise<any>;
}): NativePluginsApi {
  const approval = (...args: PluginApprovalArgs) => ipc.invoke("plugins:approval", ...args);
  const native = (action: NativePluginRuntimeAction | "log", installKey?: string) =>
    ipc.invoke("plugins:native", action, installKey);
  return {
    approvePlugin: (installKey, review) => approval("approve", installKey, review),
    revokePlugin: (installKey) => approval("revoke", installKey),
    setNativePluginCapability: (decision) => approval("nativeCapability", decision),
    nativePluginRuntime: (action, installKey) => native(action, installKey),
    nativePluginLog: (installKey) => native("log", installKey),
  };
}
