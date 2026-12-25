import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  encodeHostMcpServers,
  HOST_MCP_SERVERS_ENV,
  readHostMcpServers,
} from "./host-mcp-servers.js";
import { HOST_MCP_WAITING_FOR_USER, MCPManager } from "./mcp-manager.js";
import { mcpConnectionKey, mcpConnectionScope } from "./mcp-workspace.js";
import { ToolRegistry } from "./registry.js";

type CallOptions = {
  signal?: AbortSignal;
  resetTimeoutOnProgress?: boolean;
  onprogress?: (progress: { progress: number; message?: string }) => void;
};
let before: string | undefined;
beforeEach(() => void (before = process.env[HOST_MCP_SERVERS_ENV]));
afterEach(() => {
  if (before === undefined) delete process.env[HOST_MCP_SERVERS_ENV];
  else process.env[HOST_MCP_SERVERS_ENV] = before;
});

/** A tool that takes 200 ms under a 50 ms limit, after reporting `message`. */
async function slowCall(serverName: string, message: string, parent = new AbortController()) {
  process.env[HOST_MCP_SERVERS_ENV] = encodeHostMcpServers({
    "host:cua": { command: "/fixture/proxy", hostApprovalTools: ["click"] },
  });
  const seen: CallOptions[] = [];
  const client = {
    callTool: async (_request: unknown, _schema: unknown, options: CallOptions = {}) => {
      seen.push(options);
      options.onprogress?.({ progress: 1, message });
      options.onprogress?.({ progress: 2, message });
      await Bun.sleep(200);
      return { content: [{ type: "text", text: "clicked" }] };
    },
  };
  const manager = new MCPManager(new ToolRegistry({ builtinTools: [] }));
  const scope = mcpConnectionScope({ cwd: "/tmp" });
  const tools = new Map([["click", { name: "click", inputSchema: { type: "object" } }]]);
  const config = readHostMcpServers(process.env)["host:cua"];
  (manager as any).connections.set(mcpConnectionKey(serverName, scope), {
    client,
    serverName,
    scope,
    tools,
    config,
  });
  const registry = new ToolRegistry({ builtinTools: [] });
  manager.syncToolsToRegistry(registry, { cwd: "/tmp" });
  const name = registry.getToolDefinitions()[0]!.name;
  const result = registry.executeTool(
    name,
    {},
    { signal: parent.signal, timeoutMs: 50, ctx: { cwd: "/tmp" } as any },
  );
  return { result, seen, parent };
}

test("a host tool waiting for the user outlives the tool's own time limit", async () => {
  const { result, seen } = await slowCall("host:cua", HOST_MCP_WAITING_FOR_USER);
  expect(await result).toMatchObject({ isError: false });
  expect(seen[0]?.resetTimeoutOnProgress).toBe(true);
});

test("other progress does not extend it, and a third-party server cannot ask for more time", async () => {
  expect(await (await slowCall("host:cua", "still working")).result).toMatchObject({
    isError: true,
  });
  const other = await slowCall("github", HOST_MCP_WAITING_FOR_USER);
  expect(await other.result).toMatchObject({ isError: true });
  expect(other.seen[0]?.onprogress).toBeUndefined();
});

test("a cancelled task still ends a call that waits for the user", async () => {
  const { result, seen, parent } = await slowCall("host:cua", HOST_MCP_WAITING_FOR_USER);
  await Bun.sleep(80);
  parent.abort();
  expect(await result).toMatchObject({ isError: true });
  expect(seen[0]?.signal?.aborted).toBe(true);
});
