/**
 * MCP (Model Context Protocol) tools — list, read, and auth for MCP resources.
 */

import type { ToolDefinition } from "../../types.js";
import type { ToolContext, ToolVisibilityContext } from "../context.js";
import type { BuiltinToolReturn } from "./index.js";

// ─── MCPTool — invoke an MCP tool on a connected server ─────────

export const mcpToolDef: ToolDefinition = {
  name: "MCPTool",
  description:
    "Call a tool provided by a connected MCP server. The tool name should include the server prefix.",
  inputSchema: {
    type: "object",
    properties: {
      server: {
        type: "string",
        description: "The MCP server name to call the tool on",
      },
      tool: {
        type: "string",
        description: "The tool name to invoke",
      },
      arguments: {
        type: "object",
        description: "Arguments to pass to the tool",
      },
    },
  },
};

export const configuredMcpExposure = {
  external: {
    kind: "self-contained",
    status: "exposed",
    requires: "configured-mcp-host",
    reason:
      "A trusted session Host owns the configured MCP connection and checks the server, tool and approval against current policy.",
  } as const,
  rewriteDefinition(definition: ToolDefinition, visibility: ToolVisibilityContext): ToolDefinition {
    if (!visibility.configuredMcpHost)
      return {
        ...definition,
        inputSchema: { ...definition.inputSchema, required: ["server", "tool"] },
      };
    return {
      ...definition,
      description:
        "Call a CodeShell MCP tool with its original name. Omit tool to list tools for the selected server. Omit both fields to list configured servers.",
      inputSchema: { ...definition.inputSchema, required: [] },
    };
  },
};

export async function mcpToolExecute(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<BuiltinToolReturn> {
  const server = args.server as string;
  const tool = args.tool as string;
  const toolArgs = (args.arguments as Record<string, unknown>) ?? {};
  // Forward the run's abort signal (registry injects __signal) so Stop cancels
  // an in-flight MCP call instead of waiting out the SDK's default timeout.
  const signal = args.__signal as AbortSignal | undefined;

  try {
    if (ctx?.configuredMcpTools) {
      if (args.tool === undefined) {
        if (args.server !== undefined && typeof args.server !== "string")
          return { ok: false, error: "MCP discovery requires a server name or no arguments." };
        return { ok: true, result: await ctx.configuredMcpTools.list(args.server) };
      }
      if (typeof server !== "string" || typeof tool !== "string" || !server || !tool)
        return { ok: false, error: "MCP invocation requires both server and tool names." };
      if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs))
        return { ok: false, error: "MCP arguments must be an object." };
      return await ctx.configuredMcpTools.call(server, tool, toolArgs);
    }
    if (typeof server !== "string" || typeof tool !== "string" || !server || !tool)
      return { ok: false, error: "MCP invocation requires both server and tool names." };
    const { MCPManager } = await import("../mcp-manager.js");
    const manager = MCPManager.forContext(ctx);
    return await manager.callToolResult(server, tool, toolArgs, signal, ctx);
  } catch (err) {
    return { ok: false, error: `MCP tool error: ${(err as Error).message}` };
  }
}

// ─── ListMcpResources — list available MCP resources ────────────

export const listMcpResourcesToolDef: ToolDefinition = {
  name: "ListMcpResources",
  description: "List available resources from connected MCP servers.",
  inputSchema: {
    type: "object",
    properties: {
      server: {
        type: "string",
        description: "Optional: filter by MCP server name. If omitted, lists all.",
      },
    },
  },
};

export async function listMcpResourcesTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const server = (args.server as string) ?? "";
  // The executor injects the session's allowed-server set (see executor.ts).
  // When no explicit server filter is given, we must only enumerate resources
  // from servers THIS session enabled — otherwise a shared worker leaks another
  // session's MCP resources. An undefined set means "no gating" (legacy/sub-agent).
  const allowed = args.__allowedMcpServers as Set<string> | undefined;

  try {
    const { MCPManager } = await import("../mcp-manager.js");
    const manager = MCPManager.forContext(ctx);
    // Forward the run's abort signal (registry injects __signal) so Stop cancels
    // promptly instead of waiting out the SDK's default request timeout.
    const signal = args.__signal as AbortSignal | undefined;
    let resources = await manager.listResources(server || undefined, signal, ctx);

    if (allowed && resources) {
      resources = resources.filter((r: any) => {
        // Resource entries may carry the owning server on `serverName`/`server`;
        // when unknown, drop it under gating rather than risk a cross-session leak.
        const owner = (r.serverName ?? r.server) as string | undefined;
        return owner ? allowed.has(owner) : false;
      });
    }

    if (!resources || resources.length === 0) {
      return "No MCP resources available.";
    }

    const lines = resources.map((r: any) => `  ${r.uri ?? r.name} — ${r.description ?? ""}`);
    return `MCP Resources (${resources.length}):\n${lines.join("\n")}`;
  } catch (err) {
    return `Error listing MCP resources: ${(err as Error).message}`;
  }
}

// ─── ReadMcpResource — read a specific MCP resource ─────────────

export const readMcpResourceToolDef: ToolDefinition = {
  name: "ReadMcpResource",
  description: "Read the content of an MCP resource by its URI.",
  inputSchema: {
    type: "object",
    properties: {
      server: {
        type: "string",
        description: "The MCP server name providing the resource",
      },
      uri: {
        type: "string",
        description: "The URI of the resource to read",
      },
    },
    required: ["server", "uri"],
  },
};

export async function readMcpResourceTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const server = args.server as string;
  const uri = args.uri as string;

  try {
    const { MCPManager } = await import("../mcp-manager.js");
    const manager = MCPManager.forContext(ctx);
    const signal = args.__signal as AbortSignal | undefined;
    const content = await manager.readResource(server, uri, signal, ctx);
    return typeof content === "string" ? content : JSON.stringify(content, null, 2);
  } catch (err) {
    return `Error reading MCP resource: ${(err as Error).message}`;
  }
}
