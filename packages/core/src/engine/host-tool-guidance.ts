/**
 * Usage guidance for host-owned MCP servers (`host:*`), told to the model only
 * while the server is connected and its tools are offered in the run.
 *
 * MCP tools are registered as `mcp_<server>_<tool>`, but a host writes its
 * guidance in the tools' own short names. Without the exact names the model
 * looked for `list_windows`, was told it does not exist, and reported the
 * capability as unavailable while it was connected.
 */
import type { MCPServerConfig, RegisteredTool, ToolDefinition } from "../types.js";
import { hostMcpInstructions } from "../tool-system/host-mcp-servers.js";

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function hostToolGuidance(
  mcpServers: Readonly<Record<string, MCPServerConfig>>,
  /** The run's tool surface: its catalog holds the tools eligible in this run. */
  surface: { getCatalog(): readonly ToolDefinition[] },
  registry: { getTool(name: string): RegisteredTool | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const catalog = surface.getCatalog();
  const offered = new Map<string, { name: string; short: string }[]>();
  for (const definition of catalog) {
    const tool = registry.getTool(definition.name);
    if (tool?.source !== "mcp" || !tool.serverName) continue;
    const list = offered.get(tool.serverName) ?? [];
    list.push({ name: tool.name, short: tool.mcpToolName ?? tool.name });
    offered.set(tool.serverName, list);
  }
  const canSearch = catalog.some((definition) => definition.name === "ToolSearch");
  const blocks: string[] = [];
  for (const server of Object.keys(mcpServers).sort(byName)) {
    const tools = offered.get(server);
    if (!tools?.length) continue;
    const instructions = hostMcpInstructions(server, mcpServers[server], env);
    if (!instructions) continue;
    const sorted = [...tools].sort((a, b) => byName(a.name, b.name));
    const example = sorted.find((tool) => tool.short !== tool.name);
    blocks.push(
      [
        `<host-tools server="${server}">`,
        instructions,
        "",
        `These tools are available now. Call them by their exact names: ${sorted
          .map((tool) => tool.name)
          .join(", ")}.`,
        ...(example
          ? [
              `Short tool names in the guidance above and in tool results refer to these tools (for example, ${example.short} is ${example.name}).`,
            ]
          : []),
        ...(canSearch
          ? ["If one is not in your tool list yet, load it with ToolSearch select:<exact name>."]
          : []),
        "</host-tools>",
      ].join("\n"),
    );
  }
  return blocks.join("\n\n");
}
