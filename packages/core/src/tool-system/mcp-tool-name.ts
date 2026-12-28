import { createHash } from "node:crypto";
import type { McpToolOrigin, RegisteredTool } from "../types.js";

const identity = ({ server, tool }: McpToolOrigin) => JSON.stringify([server, tool]);

/** Model APIs take only letters, digits, "_" and "-", so different tools can get the same name. */
export function plainMcpToolName({ server, tool }: McpToolOrigin): string {
  return `mcp_${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The plain name with a short hash of the original names, in the 64 characters APIs take. */
export function distinctMcpToolName(origin: McpToolOrigin): string {
  const hash = createHash("sha256").update(identity(origin)).digest("hex");
  return `${plainMcpToolName(origin).slice(0, 55)}_${hash.slice(0, 8)}`;
}

/** The registry name a server's MCP tool is exposed under, and that permission rules name. */
export function mcpRegisteredToolName(origin: McpToolOrigin): string {
  // Outside ASCII every character becomes "_", and all names of one length are the same.
  // ASCII ones keep the plain name, which rules, profiles and plugins already use.
  const outsideAscii = /[\u0080-\uffff]/.test(identity(origin));
  return outsideAscii ? distinctMcpToolName(origin) : plainMcpToolName(origin);
}

/** The registry names of tools offered together. A name that two of them could have is not used. */
export function mcpToolNames(origins: McpToolOrigin[]): (origin: McpToolOrigin) => string {
  const claims = new Map<string, Set<string>>();
  for (const origin of origins) {
    for (const name of [mcpRegisteredToolName(origin), distinctMcpToolName(origin)])
      claims.set(name, (claims.get(name) ?? new Set()).add(identity(origin)));
  }
  return (origin) => {
    const name = mcpRegisteredToolName(origin);
    return claims.get(name)!.size > 1 ? distinctMcpToolName(origin) : name;
  };
}

/** Which server's which tool a registry entry is, if it is an MCP tool. */
export function mcpToolOrigin(tool: RegisteredTool | undefined): McpToolOrigin | undefined {
  if (tool?.source !== "mcp" || !tool.serverName || !tool.mcpToolName) return undefined;
  return { server: tool.serverName, tool: tool.mcpToolName };
}

/** The tool that a call to the generic MCPTool names. Without one it only lists what there is. */
export function namedMcpTool({ server, tool }: Record<string, unknown>): McpToolOrigin | undefined {
  return typeof server === "string" && server && typeof tool === "string" && tool
    ? { server, tool }
    : undefined;
}
