import { isDeepStrictEqual } from "node:util";
import type {
  ApprovalResult,
  MCPServerConfig,
  McpToolOrigin,
  PermissionDecision,
} from "../types.js";
import type { ToolSuccess } from "./builtin/index.js";
import type { ToolContext } from "./context.js";
import { MCPManager } from "./mcp-manager.js";
import { mcpRegisteredToolName, namedMcpTool } from "./mcp-tool-name.js";
import { isMcpToolNameAllowed } from "./mcp-tool-policy.js";
import { PermissionClassifier, type CallSetting } from "./permission.js";
import { ToolRegistry } from "./registry.js";

export interface ConfiguredMcpTools {
  list(server?: string): Promise<string>;
  call(server: string, tool: string, args: Record<string, unknown>): Promise<ToolSuccess>;
}

function configuredInvocation(
  toolName: string,
  args: Record<string, unknown>,
): { name: string; mcp: McpToolOrigin; args: Record<string, unknown> } | undefined {
  const mcp = toolName === "MCPTool" ? namedMcpTool(args) : undefined;
  if (!mcp) return undefined;
  const { arguments: inner } = args;
  return {
    name: mcpRegisteredToolName(mcp),
    mcp,
    args:
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? (inner as Record<string, unknown>)
        : {},
  };
}

/**
 * An MCPTool invocation is decided the way the same tool would be if it were
 * exposed directly: a rule the user wrote for that MCP tool (allow, ask or
 * deny) outranks the generic MCPTool decision, and an ask is put to the user
 * under the tool's own name, so a remembered MCPTool grant cannot answer it.
 * Without such a rule the MCPTool decision stands, and an MCPTool deny binds
 * every inner tool.
 */
export class ConfiguredMcpPermissionClassifier extends PermissionClassifier {
  override classify(
    toolName: string,
    args: Record<string, unknown>,
    hostApproval = false,
    onceOnly = false,
    setting?: CallSetting,
  ): PermissionDecision {
    const decision = super.classify(toolName, args, hostApproval, onceOnly, setting);
    const inner = configuredInvocation(toolName, args);
    if (!inner || decision === "deny") return decision;
    return this.ruleDecision(inner.name, inner.args, inner.mcp) ?? decision;
  }

  override handleAskResult(
    ...[toolName, args, reason, opts]: Parameters<PermissionClassifier["handleAskResult"]>
  ): Promise<ApprovalResult> {
    const inner = configuredInvocation(toolName, args);
    return inner && this.ruleDecision(inner.name, inner.args, inner.mcp) === "ask"
      ? super.handleAskResult(inner.name, inner.args, reason, { ...opts, mcp: inner.mcp })
      : super.handleAskResult(toolName, args, reason, opts);
  }
}

/** The private connection pool lives for the physical session, with one lease per invocation. */
export class ConfiguredSessionMcp {
  private readonly manager = new MCPManager(new ToolRegistry(), { defaultInstance: false });

  bind(input: {
    context: ToolContext;
    initialServers: Readonly<Record<string, MCPServerConfig>>;
    currentServers(): Record<string, MCPServerConfig>;
    denied(name: string, args: Record<string, unknown>): boolean;
  }): ConfiguredMcpTools {
    const { context, initialServers, denied } = input;
    const currentServers = () =>
      Object.fromEntries(
        Object.entries(input.currentServers()).filter(
          ([name, config]) =>
            Object.hasOwn(initialServers, name) && isDeepStrictEqual(initialServers[name], config),
        ),
      );
    const withServer = async <T>(
      server: string,
      perform: (scope: ToolContext, registry: ToolRegistry) => Promise<T>,
    ): Promise<T> => {
      const servers = currentServers();
      const config = Object.hasOwn(servers, server) ? servers[server] : undefined;
      if (!config || config.enabled === false || !context.allowedMcpServers?.has(server))
        throw new Error("The MCP server is unavailable for the current session.");
      const scope = { ...context };
      const assertCurrent = () => {
        const current = currentServers();
        scope.signal?.throwIfAborted();
        if (
          !Object.hasOwn(current, server) ||
          !isDeepStrictEqual(current[server], config) ||
          !context.allowedMcpServers?.has(server) ||
          context.workspace?.rootsDigest !== scope.workspace?.rootsDigest
        )
          throw new Error("The configured MCP authority changed. List the available tools again.");
      };
      try {
        let connected = false;
        await this.manager.connectAll(
          { [server]: config },
          server,
          (event) => {
            connected = event.type === "mcp_server_connected";
          },
          scope,
          true,
        );
        assertCurrent();
        if (!connected) throw new Error("The configured MCP server did not connect.");
        const registry = new ToolRegistry();
        this.manager.syncToolsToRegistry(registry, scope, new Set([server]));
        const result = await perform(scope, registry);
        assertCurrent();
        return result;
      } finally {
        await this.manager.releaseRun(scope);
      }
    };
    const allowed = (registry: ToolRegistry, server: string) =>
      registry.getToolDefinitions().flatMap((definition) => {
        const rawName = registry.getTool(definition.name)?.mcpToolName;
        return rawName && isMcpToolNameAllowed(context.mcpToolPolicies, server, rawName)
          ? [{ definition, rawName }]
          : [];
      });
    return {
      list: async (server) => {
        if (server === undefined) {
          const configs = currentServers();
          return JSON.stringify({
            servers: Object.keys(configs)
              .filter(
                (name) => configs[name].enabled !== false && context.allowedMcpServers?.has(name),
              )
              .sort(),
          });
        }
        return withServer(server, async (_scope, registry) =>
          JSON.stringify({
            server,
            tools: allowed(registry, server).map(({ definition, rawName }) => ({
              name: rawName,
              description: definition.description,
              inputSchema: definition.inputSchema,
            })),
          }),
        );
      },
      call: (server, tool, args) =>
        withServer(server, async (scope, registry) => {
          const target = allowed(registry, server).find((item) => item.rawName === tool);
          if (!target || denied(target.definition.name, args))
            throw new Error("The MCP tool is unavailable under the current session policy.");
          return this.manager.callToolResult(server, target.rawName, args, scope.signal, scope);
        }),
    };
  }

  dispose(): Promise<void> {
    return this.manager.disconnectAll();
  }
}
