import { CLAUDE_MCP_SERVER_NAME } from "../claude-code/mcp-config.js";
import {
  CLAUDE_PERMISSION_PROMPT_TOOL,
  claudeModeUsesPermissionPrompt,
  claudePermissionModeFor,
  rememberClaudePermissionGrants,
  withClaudePermissionPrompt,
} from "../claude-code/permissions.js";
import { ClaudeCodeRuntime } from "../claude-code/runtime.js";
import type { ProtocolAdapter } from "./types.js";

/** Claude Code's stream-json CLI: one process per turn, the first send is the start. */
export const claudeStreamJsonAdapter: ProtocolAdapter = {
  protocol: "claude-stream-json",
  usageAccounting: "turn",
  processPerTurn: true,
  capabilities: Object.freeze({
    toolResultImages: true,
    releaseIdle: typeof ClaudeCodeRuntime.prototype.releaseIdle === "function",
  }),
  // The adapter owns the child and releases it only after a root result with
  // observed shell-only background work (ClaudeCodeRuntime.canRelease).
  intrinsicCapabilities: Object.freeze({ releaseIdle: true }),
  prepare({ descriptor, options, host }) {
    // Claude's NATIVE tools: an explicit mode always, and — only where the mode
    // asks and the host can answer — a prompt tool on this session's bridge.
    const permissionMode =
      options.claudePermissionMode ??
      claudePermissionModeFor({
        permissionMode: options.nativePermissionMode ?? options.permissionMode,
        planMode: options.planMode,
      });
    // "Allow for this session" on a native Claude tool lives as long as this
    // runtime session, like the Host Tool grants the host itself remembers.
    const grants = options.hooks?.onClaudePermissionPrompt
      ? rememberClaudePermissionGrants(options.hooks.onClaudePermissionPrompt, {
          sessionId: options.businessSessionId,
          cwd: options.cwd,
        })
      : undefined;
    const promptTool =
      grants &&
      (claudeModeUsesPermissionPrompt(permissionMode) ||
        (options.claudePermissionPromptAlways === true && permissionMode === "bypassPermissions"))
        ? CLAUDE_PERMISSION_PROMPT_TOOL
        : undefined;
    const extraArgs = [
      ...descriptor.launch.args,
      ...(options.claudeExtraArgs ?? []),
      ...(options.disableNativeTools ? ["--tools", ""] : []),
    ];
    return {
      bridgeHost:
        grants && promptTool
          ? withClaudePermissionPrompt(host, grants.decide, CLAUDE_MCP_SERVER_NAME)
          : host,
      async connect({ bridge, exposedToolNames, hostMcpServers, disconnected, log }) {
        const create =
          options.providerFactories?.claude ??
          ((opts, hooks) => new ClaudeCodeRuntime(opts, hooks));
        const admission = options.admission;
        return create(
          {
            cwd: options.cwd,
            projectTrusted: options.projectTrusted,
            projectFolders: options.mainRoot ? [options.mainRoot] : undefined,
            businessSessionId: options.businessSessionId,
            bridge,
            exposedToolNames,
            ...(options.model ? { model: options.model } : {}),
            ...(options.resumeRuntimeSessionId
              ? { resumeRuntimeSessionId: options.resumeRuntimeSessionId }
              : {}),
            ...(options.initialContext ? { initialContext: options.initialContext } : {}),
            ...(options.developerInstructions
              ? { developerInstructions: options.developerInstructions }
              : {}),
            permissionMode,
            ...(promptTool ? { permissionPromptTool: promptTool } : {}),
            ...(hostMcpServers.length ? { hostMcpServers } : {}),
            ...(extraArgs.length ? { extraArgs } : {}),
            ...(options.claudeSpawn ? { spawnProcess: options.claudeSpawn } : {}),
            command:
              options.admission?.command ??
              options.claudeCommand ??
              options.providerLaunch?.command ??
              descriptor.launch.command,
            ...(admission
              ? {
                  environment: admission.environment,
                  assertLaunchCurrent() {
                    admission.assertCurrent();
                    admission.assertLaunchCurrent?.();
                  },
                }
              : {
                  // Built-in stream-json carries MCP image blocks without an extension
                  // handshake. Only explicit catalog rows attest to model support.
                  builtinVisionModels: descriptor.models
                    .filter((model) => model.supportsVision === true)
                    .map((model) => model.id),
                }),
            models: descriptor.models,
            log,
          },
          options.hooks ?? {},
          disconnected,
        );
      },
      dispose: () => grants?.clear(),
    };
  },
};
