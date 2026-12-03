/**
 * Computer Use for external runtimes (Claude Code / Codex CLIs).
 *
 * A native Session reaches the Host's Cua Driver as the `host:cua-driver` MCP
 * server of its worker. An external CLI gets the SAME gated proxy as one more
 * MCP server beside the tool bridge. Nothing here opens a second path to the
 * driver: the declaration is the Host's own `mcpDeclaration()`, plus the one
 * thing an external CLI cannot supply — the calling Session's identity.
 *
 * What carries over, and where it is enforced:
 *
 *  - Input gate, withheld browser tools, app notes, agent cursor / stage: in
 *    the proxy process itself (`computer-use/cua-activity-proxy.ts`). Without
 *    the proxy there is no declaration here.
 *  - Session attribution: the proxy is pinned to this Session by env
 *    (`PINNED_SESSION_ENV`), replacing the `_meta` lineage a native worker
 *    sends. Stop and run outcomes then apply as they do natively.
 *  - Approval: the host proxy validates application-scoped calls immediately before
 *    delivery. Discovery and legacy transports use the runtime approval backend.
 *
 * Whether a session gets it at all is decided by {@link externalComputerUseFor}.
 */
import { isFeatureEnabled, type FeatureFlagOverrides } from "@cjhyy/code-shell-core/extension";
import type { PermissionMode } from "@cjhyy/code-shell-core";
import type { ExternalHostMcpServer } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { CuaDriverHost } from "./computer-use/cua-driver-host.js";
import { PINNED_SESSION_ENV, pinnedSessionId } from "./computer-use/input-gate-policy.js";
import { getCuaDriverHost } from "./computer-use/service.js";
import {
  EXTERNAL_COMPUTER_USE_SERVER_NAME,
  computerUseApprovalPresentation,
  computerUseApprovalText,
  type ComputerUseApprovalRuntime,
} from "../shared/computer-use-approval.js";

/**
 * MCP server name external CLIs see. `host:cua-driver` cannot be used: both
 * CLIs name tools `mcp__<server>__<tool>`, and Claude Code accepts only
 * `[a-z0-9_]` in the server part.
 */
export { EXTERNAL_COMPUTER_USE_SERVER_NAME };

const ACTIVITY_SOCKET_ENV = "CODE_SHELL_CUA_ACTIVITY_SOCKET";
const ACTIVITY_TOKEN_ENV = "CODE_SHELL_CUA_ACTIVITY_TOKEN";

export type ExternalComputerUseUnavailable =
  | "setting_off"
  | "driver_not_running"
  | "gate_unavailable"
  | "host_tools_off"
  | "restricted_profile"
  | "plan_mode"
  | "no_approval_path"
  | "invalid_session";

export type ExternalComputerUseDecision =
  | { offered: false; reason: ExternalComputerUseUnavailable }
  | {
      offered: true;
      servers: ExternalHostMcpServer[];
      instructions: string;
      hostApprovalTools?: readonly string[];
    };

export interface ExternalComputerUseInputs {
  sessionId: string;
  flags: FeatureFlagOverrides;
  /** `external_host_tools`: the guidance below names the bridge's browser tools. */
  hostToolsEnabled: boolean;
  /** Any capability restriction (Mimi-hosted, read-only, manager profiles). */
  restricted: boolean;
  planMode: boolean;
  permissionMode: PermissionMode | undefined;
  /** The Host can put an approval prompt in front of the user. */
  canPrompt: boolean;
  host?: Pick<CuaDriverHost, "status" | "mcpDeclaration">;
}

const off = (reason: ExternalComputerUseUnavailable): ExternalComputerUseDecision => ({
  offered: false,
  reason,
});

/**
 * Decide whether one external session gets Computer Use. Every "no" is a plain
 * absence: the server is not declared, so the CLI never lists its tools.
 */
export function externalComputerUseFor(
  inputs: ExternalComputerUseInputs,
): ExternalComputerUseDecision {
  // Capability-restricted sessions keep the reviewed bridge as their only channel.
  if (inputs.restricted) return off("restricted_profile");
  if (inputs.planMode || inputs.permissionMode === "plan") return off("plan_mode");
  if (!inputs.hostToolsEnabled) return off("host_tools_off");
  if (!isFeatureEnabled(inputs.flags, "computer_use_cua_global")) return off("setting_off");
  // Natively every call is an `ask` unless the user chose full access; `dontAsk`
  // denies. A session that can neither prompt nor has full access gets nothing.
  const fullAccess = inputs.permissionMode === "bypassPermissions";
  if (!fullAccess && (inputs.permissionMode === "dontAsk" || !inputs.canPrompt))
    return off("no_approval_path");
  const host = inputs.host ?? getCuaDriverHost();
  if (!host || host.status().state !== "running") return off("driver_not_running");
  const declaration = host.mcpDeclaration();
  const { [ACTIVITY_TOKEN_ENV]: token, ...env } = declaration.env;
  // The bare driver has no input gate. Only the gated proxy is ever offered.
  if (!token || !env[ACTIVITY_SOCKET_ENV]) return off("gate_unavailable");
  try {
    if (!pinnedSessionId(inputs.sessionId)) return off("invalid_session");
  } catch {
    return off("invalid_session");
  }
  return {
    offered: true,
    ...(declaration.hostApprovalTools ? { hostApprovalTools: declaration.hostApprovalTools } : {}),
    servers: [
      {
        name: EXTERNAL_COMPUTER_USE_SERVER_NAME,
        command: declaration.command,
        args: [...declaration.args],
        env: { ...env, [PINNED_SESSION_ENV]: inputs.sessionId },
        secretEnv: { [ACTIVITY_TOKEN_ENV]: token },
      },
    ],
    instructions: EXTERNAL_COMPUTER_USE_INSTRUCTIONS,
  };
}

/** The start request's own answer: the servers and guidance, or nothing at all. */
export function externalComputerUse(
  request: {
    sessionId: string;
    toolProfile?: unknown;
    planMode?: boolean;
    permissionMode?: PermissionMode;
  },
  flags: FeatureFlagOverrides,
  canPrompt: boolean,
  host?: ExternalComputerUseInputs["host"],
): Extract<ExternalComputerUseDecision, { offered: true }> | undefined {
  const decision = externalComputerUseFor({
    sessionId: request.sessionId,
    flags,
    hostToolsEnabled: isFeatureEnabled(flags, "external_host_tools"),
    restricted: request.toolProfile !== undefined,
    planMode: request.planMode === true,
    permissionMode: request.permissionMode,
    canPrompt,
    ...(host ? { host } : {}),
  });
  return decision.offered ? decision : undefined;
}

const TOOLS = `mcp__${EXTERNAL_COMPUTER_USE_SERVER_NAME}__*`;

export const EXTERNAL_COMPUTER_USE_INSTRUCTIONS =
  `Computer use is available through the ${TOOLS} tools (CodeShell's own driver: ` +
  "list_windows, list_apps, launch_app, get_window_state, click, set_value, type_text, press_key, …). " +
  "For the user's Chrome, list_windows first and read the relevant existing window with " +
  "get_window_state(pid, window_id, browser_tab_search), using a title fragment or an empty string. " +
  "Follow selection_hint for an inactive match, verify the selected page, and open any needed new tab in that same regular window. " +
  "Read the window with get_window_state before acting and " +
  "confirm the result with a final observation. Use run_steps with observe:{} to combine " +
  "known actions and their window read. Prefer element-based background input, which " +
  "preserves focus and the user's pointer. Use set_value to replace a web field. For visible typing " +
  "or a search that reacts to each key, use one background type_text call on the observed field " +
  "with the whole string and a positive delay_ms. Verify the page response. The user enables " +
  "computer control in Settings. The host enforces application restrictions and the user can stop " +
  "input at any time. A tool result may carry notes for the app you are driving and " +
  "tool descriptions carry CodeShell's input policy: follow both. If a call returns " +
  "computer_input_refused, follow its guidance and do not retry the same action; when " +
  "the user stopped computer control, stop and report what is left.";

/** An approval request as the card, the phone and Mimi's IM prompt read it. */
interface NativeApprovalRequest {
  toolName: string;
  [key: string]: unknown;
}

/**
 * A computer-use call as its approval card presents it: what is about to be
 * controlled, not "a native tool". Undefined when `toolName` is not one of the
 * `codeshell_computer` tools.
 */
function computerUseApprovalRequest(
  runtime: ComputerUseApprovalRuntime,
  toolName: string,
  args: Record<string, unknown>,
): NativeApprovalRequest | undefined {
  const computerUse = computerUseApprovalPresentation(runtime, toolName, args);
  if (!computerUse) return undefined;
  return {
    ...computerUseApprovalText(computerUse),
    args,
    riskLevel: "high",
    // These calls bypass ToolExecutor and are approved one at a time.
    onceOnly: true,
    computerUse,
  };
}

/** The card for one Claude Code permission prompt (its own tools and Host MCP tools). */
export function claudeNativeApprovalRequest(prompt: {
  toolName: string;
  input: Record<string, unknown>;
}): NativeApprovalRequest {
  return (
    computerUseApprovalRequest("claude-code", prompt.toolName, prompt.input) ?? {
      // A distinct name, so the card is not mistaken for (or remembered as)
      // CodeShell's own governed tool of the same name.
      toolName: `Claude Code ${prompt.toolName}`,
      args: prompt.input,
      description: `Claude Code wants to use its native ${prompt.toolName} tool.`,
      riskLevel: "high",
    }
  );
}

/**
 * Codex asks about a Host MCP tool through the session's approval backend,
 * naming only `mcp__<server>__<tool>`. Re-present a computer-use call; every
 * other request passes through unchanged.
 */
export function presentCodexHostMcpApproval<T extends NativeApprovalRequest>(
  request: T,
): T | (T & NativeApprovalRequest) {
  const args =
    request.args && typeof request.args === "object" && !Array.isArray(request.args)
      ? (request.args as Record<string, unknown>)
      : {};
  const computerUse = computerUseApprovalRequest("codex", request.toolName, args);
  return computerUse ? { ...request, ...computerUse } : request;
}

/** Only Codex elicitations for host-declared MCP servers reach this hook. */
export function codexHostAppApproval(
  sessionId: string,
  scopedTools: readonly string[],
  isCurrent: () => boolean,
  ask: (request: {
    toolName: string;
    args: Record<string, unknown>;
    riskLevel: "high";
    description: string;
    sessionId: string;
  }) => Promise<{ approved: boolean }>,
) {
  return async (call: {
    serverName: string;
    toolName?: string;
    args?: Record<string, unknown>;
    message?: string;
  }) => {
    if (!isCurrent()) return false;
    if (
      call.serverName === EXTERNAL_COMPUTER_USE_SERVER_NAME &&
      call.toolName &&
      scopedTools.includes(call.toolName)
    )
      return true;
    const decision = await ask(
      presentCodexHostMcpApproval({
        sessionId,
        toolName: `mcp__${call.serverName}__${call.toolName ?? "tool"}`,
        args: call.args ?? {},
        riskLevel: "high" as const,
        description:
          call.message ?? `Codex wants to use ${call.toolName ?? "a tool"} on ${call.serverName}.`,
      }),
    );
    return decision.approved && isCurrent();
  };
}
