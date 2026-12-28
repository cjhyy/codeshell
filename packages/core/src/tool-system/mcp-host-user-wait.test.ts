import { afterEach, beforeEach, expect, test } from "bun:test";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  encodeHostMcpServers,
  HOST_MCP_SERVERS_ENV,
  readHostMcpServers,
} from "./host-mcp-servers.js";
import { snapshotMcpConnectionConfig } from "./mcp-connection-config.js";
import { HOST_MCP_WAITING_FOR_USER, MCPManager } from "./mcp-manager.js";
import { mcpRegisteredToolName } from "./mcp-tool-name.js";
import { mcpConnectionScope } from "./mcp-workspace.js";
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

/** A connected server: `click` asks for approval in its host, `list` only reads. */
async function connect(serverName: string, answer: (options: CallOptions) => Promise<unknown>) {
  process.env[HOST_MCP_SERVERS_ENV] = encodeHostMcpServers({
    "host:cua": { command: "/fixture/proxy", hostApprovalTools: ["click"] },
  });
  const seen: CallOptions[] = [];
  const client = {
    callTool: (_request: unknown, _schema: unknown, options: CallOptions = {}) => {
      seen.push(options);
      return answer(options);
    },
  };
  const manager = new MCPManager(new ToolRegistry({ builtinTools: [] }));
  const ctx: any = { cwd: "/tmp" };
  const scope = mcpConnectionScope(ctx);
  const inputSchema = { type: "object" };
  const tools = new Map([
    ["click", { name: "click", inputSchema }],
    ["list", { name: "list", inputSchema, annotations: { readOnlyHint: true } }],
  ]);
  const config = readHostMcpServers(process.env)["host:cua"]!;
  const key = (manager as any).connectionKey(
    serverName,
    scope,
    snapshotMcpConnectionConfig(config),
  );
  (manager as any).connections.set(key, { client, serverName, scope, tools, config });
  await manager.connectAll({ [serverName]: config }, undefined, undefined, ctx);
  const registry = new ToolRegistry({ builtinTools: ["MCPTool"] });
  manager.syncToolsToRegistry(registry, ctx);
  const tool = (name: string) => registry.getTool(mcpRegisteredToolName({ server: serverName, tool: name }))!;
  type Options = { timeoutMs?: number; signal?: AbortSignal };
  return {
    seen,
    tool,
    /** The model's two ways to the same tool: by its own name, and through the general one. */
    execute: (name: string, options: Options = {}) =>
      registry.executeTool(tool(name).name, {}, { ...options, ctx }),
    executeByServer: (name: string, options: Options = {}) =>
      registry.executeTool("MCPTool", { server: serverName, tool: name }, { ...options, ctx }),
    general: registry.getTool("MCPTool")!,
  };
}

const DONE = { content: [{ type: "text", text: "clicked" }] };

/** A tool that takes 200 ms under a 50 ms limit, after reporting `message`. */
async function slowCall(serverName: string, message: string, parent = new AbortController()) {
  const { seen, execute } = await connect(serverName, async (options) => {
    options.onprogress?.({ progress: 1, message });
    options.onprogress?.({ progress: 2, message });
    await Bun.sleep(200);
    return DONE;
  });
  return { result: execute("click", { signal: parent.signal, timeoutMs: 50 }), seen, parent };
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

test("whatever is called on a host server lives on the progress it reports", async () => {
  const calls = async (serverName: string) => {
    const server = await connect(serverName, async () => DONE);
    await server.execute("click");
    await server.execute("list");
    await server.executeByServer("click");
    return server;
  };
  const host = await calls("host:cua");
  expect(host.seen).toHaveLength(3);
  for (const options of host.seen)
    expect(options).toMatchObject({
      resetTimeoutOnProgress: true,
      onprogress: expect.any(Function),
    });
  // Waiting for its turn and for the user to pause can take longer than the default.
  expect(host.tool("click").timeoutMs).toBe(600_000);
  expect(host.general.timeoutMs).toBe(600_000);

  const other = await calls("github");
  expect(other.seen).toHaveLength(3);
  for (const options of other.seen) expect(options.resetTimeoutOnProgress).toBeUndefined();
  expect(other.tool("click").timeoutMs).toBeUndefined();
});

test("a host call that ends without an answer says it may have acted, unless it only reads", async () => {
  const unknown = "outcome is unknown";
  const ends: Record<string, () => Promise<unknown>> = {
    "Request timed out": async () => {
      throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
    },
    "Connection closed": async () => {
      throw new McpError(ErrorCode.ConnectionClosed, "Connection closed");
    },
    "Tool timed out after 20ms": () => new Promise(() => {}),
  };
  for (const [message, answer] of Object.entries(ends)) {
    const host = await connect("host:cua", answer);
    for (const execute of [host.execute, host.executeByServer]) {
      const { error } = await execute("click", { timeoutMs: 20 });
      expect(error).toContain(message);
      expect(error).toContain(unknown);
    }
    const read = await host.execute("list", { timeoutMs: 20 });
    expect(read.error).toContain(message);
    expect(read.error).not.toContain(unknown);
    const other = await (await connect("github", answer)).execute("click", { timeoutMs: 20 });
    expect(other.error).toContain(message);
    expect(other.error).not.toContain(unknown);
  }
  // An answer that is an error says itself what happened.
  const refused = await connect("host:cua", async () => {
    throw new McpError(ErrorCode.InvalidParams, "No such window");
  });
  expect((await refused.execute("click")).error).not.toContain(unknown);
});
