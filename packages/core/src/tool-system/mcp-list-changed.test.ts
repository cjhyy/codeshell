import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookRegistry } from "../hooks/registry.js";
import { ToolExecutor } from "./executor.js";
import { PermissionClassifier } from "./permission.js";
import { MCPManager, buildRegisteredTool } from "./mcp-manager.js";
import { ToolRegistry } from "./registry.js";

const serverScript = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const schema = { type: "object", properties: {} };
const tool = (name, readOnlyHint = true) => ({
  name, inputSchema: schema, annotations: { readOnlyHint },
});
let changed = false;
let refreshes = 0;
function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}

lines.on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      serverInfo: { name: "catalog-fixture", version: "1" },
      capabilities: { tools: { listChanged: true } },
    };
  } else if (method === "tools/list") {
    if (!changed) {
      result = { tools: [tool("switch"), tool("stable"), tool("removed"), tool("changed")] };
    } else if (!params?.cursor) {
      refreshes += 1;
      result = { tools: [tool("switch"), tool("stable")], nextCursor: "remaining" };
    } else {
      writeFileSync("second-page", String(refreshes));
      while (!existsSync("allow-finish")) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      result = { tools: [tool("changed", false), tool("added")] };
    }
  } else if (method === "tools/call") {
    if (params.name === "switch") {
      changed = true;
      for (let repeat = 0; repeat < 3; repeat++)
        send({ method: "notifications/tools/list_changed" });
    }
    result = { content: [{ type: "text", text: params.name }] };
  } else {
    result = {};
  }
  send({ id, result });
});
`;

async function until(check: () => boolean): Promise<void> {
  const stop = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > stop) throw new Error("Timed out waiting for MCP catalog");
    await Bun.sleep(10);
  }
}

test("publishes a paginated MCP catalog change atomically in the matching workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "codeshell-mcp-list-changed-"));
  const active = { cwd: join(root, "active") };
  const other = { cwd: join(root, "other") };
  const pool = new ToolRegistry({ builtinTools: [] });
  const activeTools = pool.fork();
  const otherTools = pool.fork();
  const manager = new MCPManager(pool, { defaultInstance: false });
  try {
    await Promise.all([mkdir(active.cwd), mkdir(other.cwd)]);
    const script = join(root, "server.mjs");
    await writeFile(script, serverScript);
    const servers = { fixture: { name: "fixture", command: process.execPath, args: [script] } };
    await Promise.all(
      [active, other].map((context) => manager.connectAll(servers, {}, undefined, context)),
    );
    manager.syncToolsToRegistry(activeTools, active);
    manager.syncToolsToRegistry(otherTools, other);
    const stable = activeTools.registrationOf("mcp_fixture_stable");
    const replaced = activeTools.registrationOf("mcp_fixture_changed");

    await manager.callTool("fixture", "switch", {}, undefined, active);
    await until(() => existsSync(join(active.cwd, "second-page")));
    expect(activeTools.hasTool("mcp_fixture_removed")).toBe(true);
    expect(activeTools.hasTool("mcp_fixture_added")).toBe(false);
    expect(activeTools.getTool("mcp_fixture_changed")?.isReadOnly).toBe(true);

    await writeFile(join(active.cwd, "allow-finish"), "");
    await until(() => activeTools.hasTool("mcp_fixture_added"));
    expect(await Bun.file(join(active.cwd, "second-page")).text()).toBe("1");
    expect(activeTools.hasTool("mcp_fixture_removed")).toBe(false);
    expect(activeTools.getTool("mcp_fixture_changed")?.isReadOnly).toBe(false);
    expect(activeTools.registrationOf("mcp_fixture_changed")).not.toBe(replaced);
    expect(activeTools.registrationOf("mcp_fixture_stable")).toBe(stable);
    expect(otherTools.hasTool("mcp_fixture_added")).toBe(false);
    expect(otherTools.hasTool("mcp_fixture_removed")).toBe(true);
    expect(otherTools.getTool("mcp_fixture_changed")?.isReadOnly).toBe(true);
    const added = await activeTools.executeTool("mcp_fixture_added", {}, { ctx: active });
    expect(added.isError).toBe(false);
    await expect(manager.callTool("fixture", "removed", {}, undefined, active)).rejects.toThrow(
      "MCP tool is not available",
    );
  } finally {
    await manager.disconnectAll();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("rejects calls whose MCP declaration changes while checking permission", async () => {
  const registry = new ToolRegistry({ builtinTools: [] });
  const hooks = new HookRegistry();
  const permission = new PermissionClassifier([], "bypassPermissions");
  const executor = new ToolExecutor(registry, permission, hooks);
  const tool = buildRegisteredTool("fixture", {
    name: "changed",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  });
  let calls = 0;
  const execute = async () => {
    calls++;
    return "ran";
  };
  registry.registerTool(tool, execute);
  const unregister = hooks.register("on_permission_check", () => {
    registry.registerTool({ ...tool, isReadOnly: false, isConcurrencySafe: false }, execute);
    return {};
  });
  const call = { id: "call", toolName: tool.name, args: {} };
  expect(await executor.executeSingle(call)).toMatchObject({
    isError: true,
    error: expect.stringContaining("MCP tool registration changed before execution"),
  });
  expect(calls).toBe(0);

  unregister();
  expect(await executor.executeSingle(call)).toMatchObject({ isError: false });
  expect(calls).toBe(1);
});
