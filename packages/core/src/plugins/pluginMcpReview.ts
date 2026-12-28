import { getCredentialAccess } from "../credentials/access.js";
import type { MCPServerConfig } from "../types.js";

/** A public description only. Never copy the config, literal headers, env values or secret hints. */
export interface PluginMcpServerReview {
  name: string;
  transport: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[];
  url?: string;
  environment: string[];
  credential?: { id: string; label: string; type: string } | { id: string; missing: true };
}

function credential(id: string): PluginMcpServerReview["credential"] {
  try {
    const record = getCredentialAccess().resolveMeta(undefined, id, "full");
    if (record) return { id, label: record.label, type: record.type };
  } catch {
    // An inaccessible credential must not prevent listing or revoking this plugin.
  }
  return { id, missing: true };
}

export function describePluginServer(name: string, cfg: MCPServerConfig): PluginMcpServerReview {
  const transport = cfg.transport ?? (cfg.url && !cfg.command ? "streamable-http" : "stdio");
  const environment = new Set([
    ...(cfg.envVars ?? []),
    ...Object.values(cfg.envHeaders ?? {}),
    ...(cfg.bearerTokenEnvVar ? [cfg.bearerTokenEnvVar] : []),
  ]);
  return {
    name,
    transport: transport === "sse" || transport === "streamable-http" ? transport : "stdio",
    ...(cfg.command ? { command: cfg.command, args: cfg.args ?? [] } : {}),
    ...(cfg.url ? { url: cfg.url } : {}),
    ...(cfg.credentialRef ? { credential: credential(cfg.credentialRef) } : {}),
    environment: [...environment].sort(),
  };
}

/** Keep declaration text on one line in the terminal and the model-facing preview. */
export function formatPluginMcpServer(server: PluginMcpServerReview): string {
  const quote = (text: string) =>
    JSON.stringify(text).replace(
      /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    );
  const { credential, command, args, environment, name, transport, url } = server;
  const lines = [`  ${name} (${transport})`];
  if (url) lines.push(`    URL  ${quote(url)}`);
  if (command) lines.push(`    命令 / Command  ${[command, ...(args ?? [])].map(quote).join(" ")}`);
  if (credential) {
    const detail =
      "missing" in credential
        ? "没有找到这份凭据 / Credential not found"
        : `${quote(credential.label)} (${credential.type})`;
    lines.push(`    凭据 / Credential  ${detail} [${quote(credential.id)}]`);
  }
  if (environment.length) lines.push(`    环境变量 / Environment  ${environment.join(", ")}`);
  return lines.join("\n");
}
