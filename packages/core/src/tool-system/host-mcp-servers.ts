/**
 * Host-owned MCP servers.
 *
 * Desktop main can own an MCP server whose lifecycle it supervises (for
 * example the embedded Cua Driver daemon) without writing it into the user's
 * settings.json. Main encodes the declarations into one env var on every
 * worker spawn; the worker merges them after user and plugin servers, so a
 * user-configured server with the same name always wins.
 *
 * Only stdio declarations are accepted: the host spawns its own private
 * transports and never forwards URLs or credentials through this channel.
 */
import { isDeepStrictEqual } from "node:util";
import type { MCPServerConfig } from "../types.js";

export const HOST_MCP_SERVERS_ENV = "CODE_SHELL_HOST_MCP_SERVERS";

export interface HostMcpServerDeclaration {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** These exact tools perform user authorization inside the host transport. */
  readonly hostApprovalTools?: readonly string[];
  readonly inlineImages?: boolean;
  readonly allowedTools?: readonly string[];
  /**
   * How to use this server's tools, written by the host. Shown to the model
   * only while the server is connected and its tools are offered in the run,
   * together with the exact names its tools are registered under.
   */
  readonly instructions?: string;
}

/** Bounds host-written usage guidance; longer text is rejected with the declaration. */
export const MAX_HOST_MCP_INSTRUCTIONS_LENGTH = 4000;

/** The host bounds each call of its own server and reports while one lasts. This
 * last resort leaves room for a call that waits for its turn and for the user. */
export const HOST_MCP_CALL_TIMEOUT_MS = 600_000;

/** For a call that does more than read and ended without an answer. */
export const HOST_MCP_OUTCOME_UNKNOWN =
  "The action's outcome is unknown: some or all of it may have happened. Verify whether it already succeeded before retrying. Never blindly repeat a click, key press, submission or message.";

const approvalToolsByDeclaration = new WeakMap<MCPServerConfig, ReadonlySet<string>>();
const instructionsByDeclaration = new WeakMap<MCPServerConfig, string>();

const NAME_PATTERN = /^host:[A-Za-z0-9_.-]+$/;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

/** Serialize declarations for the worker env. Names must use the `host:` prefix. */
export function encodeHostMcpServers(
  servers: Readonly<Record<string, HostMcpServerDeclaration>>,
): string {
  for (const name of Object.keys(servers)) {
    if (!NAME_PATTERN.test(name)) throw new Error(`invalid host MCP server name: ${name}`);
  }
  return JSON.stringify(servers);
}

/**
 * Parse the env var. Malformed input yields no servers rather than a partial
 * set, so a bad host value can never smuggle in a half-validated entry.
 */
export function readHostMcpServers(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, MCPServerConfig> {
  const raw = env[HOST_MCP_SERVERS_ENV];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, MCPServerConfig> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!NAME_PATTERN.test(name)) return {};
    if (typeof value !== "object" || value === null) return {};
    const decl = value as Record<string, unknown>;
    if (typeof decl.command !== "string" || decl.command.length === 0) return {};
    if (decl.args !== undefined && !isStringArray(decl.args)) return {};
    if (decl.env !== undefined && !isStringRecord(decl.env)) return {};
    if (decl.inlineImages !== undefined && typeof decl.inlineImages !== "boolean") return {};
    if (decl.hostApprovalTools !== undefined && !isStringArray(decl.hostApprovalTools)) return {};
    if (decl.allowedTools !== undefined && !isStringArray(decl.allowedTools)) return {};
    if (
      decl.instructions !== undefined &&
      (typeof decl.instructions !== "string" ||
        decl.instructions.length > MAX_HOST_MCP_INSTRUCTIONS_LENGTH)
    )
      return {};
    out[name] = {
      name,
      transport: "stdio",
      command: decl.command,
      ...(decl.args ? { args: [...decl.args] } : {}),
      ...(decl.env ? { env: { ...decl.env } } : {}),
      ...(decl.inlineImages ? { inlineImages: true } : {}),
      ...(decl.allowedTools ? { allowedTools: [...decl.allowedTools] } : {}),
    };
    if (decl.hostApprovalTools?.length)
      approvalToolsByDeclaration.set(out[name]!, new Set(decl.hostApprovalTools));
    const instructions = typeof decl.instructions === "string" ? decl.instructions.trim() : "";
    if (instructions) instructionsByDeclaration.set(out[name]!, instructions);
  }
  return out;
}

/** Add host servers to an already merged map without overriding existing names. */
export function withHostMcpServers(
  merged: Record<string, MCPServerConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, MCPServerConfig> {
  for (const [name, config] of Object.entries(readHostMcpServers(env))) {
    if (!(name in merged)) merged[name] = config;
  }
  return merged;
}

/** The exact stdio declaration supplied by the host. A workspace server that
 * reuses the name is not it. */
export function hostDeclaration(
  name: string,
  config?: MCPServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): MCPServerConfig | undefined {
  if (!config || !NAME_PATTERN.test(name)) return;
  const declared = readHostMcpServers(env)[name];
  return declared && isDeepStrictEqual(declared, config) ? declared : undefined;
}

/** Bind consent delegation to the exact stdio declaration supplied by the host.
 * A workspace server with the same name retains ordinary MCP authorization. */
export function hostApprovalTools(
  name: string,
  config?: MCPServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> | undefined {
  const declared = hostDeclaration(name, config, env);
  return declared && approvalToolsByDeclaration.get(declared);
}

// Tool metadata received from an MCP server cannot populate this registration.
export const toolsWithHostApproval = new WeakSet<object>();

/**
 * The host's usage guidance for the exact stdio declaration it supplied. A
 * workspace server with the same name never inherits it.
 */
export function hostMcpInstructions(
  name: string,
  config?: MCPServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const declared = hostDeclaration(name, config, env);
  return declared && instructionsByDeclaration.get(declared);
}
