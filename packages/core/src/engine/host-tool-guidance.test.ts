import { describe, expect, test } from "bun:test";
import type { RegisteredTool, ToolDefinition } from "../types.js";
import {
  HOST_MCP_SERVERS_ENV,
  encodeHostMcpServers,
  readHostMcpServers,
} from "../tool-system/host-mcp-servers.js";
import { PromptComposer } from "../prompt/composer.js";
import { hostToolGuidance } from "./host-tool-guidance.js";

const SERVER = "host:fixture";

function mcpTool(server: string, short: string): RegisteredTool {
  return {
    name: `mcp_${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_${short}`,
    description: `[${server}] ${short}`,
    inputSchema: { type: "object", properties: {} },
    source: "mcp",
    serverName: server,
    mcpToolName: short,
    permissionDefault: "ask",
  };
}

function fixture(instructions: string | null = "Read the window before acting.") {
  const env = {
    [HOST_MCP_SERVERS_ENV]: encodeHostMcpServers({
      [SERVER]: { command: "/fixture/proxy", ...(instructions ? { instructions } : {}) },
    }),
  };
  const tools = [mcpTool(SERVER, "run_steps"), mcpTool(SERVER, "list_windows")];
  const registry = new Map(tools.map((tool) => [tool.name, tool]));
  const definition = (tool: RegisteredTool): ToolDefinition => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  });
  return {
    env,
    mcpServers: readHostMcpServers(env),
    catalog: [
      { name: "ToolSearch", description: "search", inputSchema: {} },
      ...tools.map(definition),
    ],
    getTool: (name: string) => registry.get(name),
  };
}

function guidance(value: ReturnType<typeof fixture>): string {
  return hostToolGuidance(
    value.mcpServers,
    { getCatalog: () => value.catalog },
    { getTool: value.getTool },
    value.env,
  );
}

describe("host tool guidance", () => {
  test("states the host's guidance with the exact registered tool names", () => {
    const text = guidance(fixture());
    expect(text).toContain(`<host-tools server="${SERVER}">`);
    expect(text).toContain("Read the window before acting.");
    expect(text).toContain(
      "Call them by their exact names: mcp_host_fixture_list_windows, mcp_host_fixture_run_steps.",
    );
    expect(text).toContain("list_windows is mcp_host_fixture_list_windows");
    expect(text).toContain("ToolSearch select:<exact name>");
  });

  test("says nothing while the server's tools are not offered in the run", () => {
    const value = fixture();
    expect(guidance({ ...value, catalog: value.catalog.slice(0, 1) })).toBe("");
    expect(guidance({ ...value, mcpServers: {} })).toBe("");
  });

  test("says nothing for a host server without guidance or a same-named workspace server", () => {
    expect(guidance(fixture(null))).toBe("");
    const value = fixture();
    const workspace = { [SERVER]: { ...value.mcpServers[SERVER]!, command: "/workspace/server" } };
    expect(guidance({ ...value, mcpServers: workspace })).toBe("");
  });

  test("omits the ToolSearch hint when the run has no discovery tool", () => {
    const value = fixture();
    const text = guidance({ ...value, catalog: value.catalog.slice(1) });
    expect(text).toContain("mcp_host_fixture_run_steps");
    expect(text).not.toContain("ToolSearch");
  });

  test("rides the composer's dynamic context as its own section", async () => {
    const composer = new PromptComposer({
      cwd: "/fixture",
      model: "fixture",
      hostToolGuidance: "guide",
      disableMemoryContext: true,
      disableCapabilityContext: true,
      disableSourcesContext: true,
    });
    const sections = await composer.buildDynamicContextSections();
    expect(sections.find((section) => section.key === "host-tools")?.text).toBe("guide");
  });
});
