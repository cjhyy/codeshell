import type { SessionManager } from "../session/session-manager.js";
import {
  MAX_RECORDED_TOOLS,
  RUN_PROFILE_TOOL_NAME,
  type RunPermissionProfile,
  type RunSandboxProfile,
} from "../session/run-permission-profile.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SandboxBackend } from "../tool-system/sandbox/index.js";
import type { SessionState } from "../types.js";
import type { RunEnvironmentResolver } from "./run-environment.js";
import { isPermissionMode } from "../permission-mode.js";

export function describeSandbox(
  {
    config,
    requestedMode,
    requestedNetwork,
    managedOfflineShell,
  }: ReturnType<RunEnvironmentResolver["resolveSandboxPolicy"]>,
  backend: SandboxBackend["name"],
): RunSandboxProfile {
  return {
    name: config.profile ?? "configured",
    managedOfflineShell,
    requestedMode,
    effectiveMode: config.mode,
    backend,
    requestedNetwork,
    effectiveNetwork: backend === "off" ? "unrestricted" : config.network,
  };
}

export function publishRunPermissionProfile(
  manager: SessionManager,
  state: SessionState,
  toolContext: ToolContext,
): void {
  const { runSandboxProfile, searchableToolDefinitions } = toolContext;
  const permissionMode = toolContext.permissionMode ?? "default";
  if (
    !state.runId ||
    !runSandboxProfile ||
    !searchableToolDefinitions ||
    !isPermissionMode(permissionMode)
  )
    return;
  const names = [...new Set(searchableToolDefinitions.map(({ name }) => name))].sort();
  const profile: RunPermissionProfile = {
    version: 1,
    runId: state.runId,
    permissionMode,
    planMode: toolContext.planMode === true,
    sandbox: runSandboxProfile,
    eligibleTools: names
      .filter((name) => RUN_PROFILE_TOOL_NAME.test(name))
      .slice(0, MAX_RECORDED_TOOLS),
    eligibleToolCount: names.length,
  };
  state.stateRevision = manager.updateSessionState(
    state.sessionId,
    { runPermissionProfile: profile },
    state.runId,
  );
  state.runPermissionProfile = profile;
}
