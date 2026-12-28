/** Every tool needs a name of its own: the model calls it, and permission rules name it. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { PermissionDecision } from "../types.js";
import { MCPManager } from "./mcp-manager.js";
import { mcpToolOrigin } from "./mcp-tool-name.js";
import { PermissionClassifier } from "./permission.js";
import { ToolRegistry } from "./registry.js";

const managers: MCPManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.disconnectAll()));
});

/** Real servers, seen through the registry of the pool and through that of one run. */
async function connect(tools: Record<string, string[]>) {
  const pool = new ToolRegistry({ builtinTools: [] });
  const manager = new MCPManager(pool, { defaultInstance: false });
  managers.push(manager);
  const servers = Object.entries(tools).map(([name, offered]) => {
    const args = [join(import.meta.dir, "mcp-server.fixture.mjs"), name, ...offered];
    return [name, { name, command: process.execPath, args }] as const;
  });
  await manager.connectAll(Object.fromEntries(servers));
  const run = new ToolRegistry({ builtinTools: [] });
  manager.syncToolsToRegistry(run);
  return { manager, registries: [pool, run] };
}

const namesIn = (registry: ToolRegistry) =>
  Object.fromEntries(
    registry.listTools().map((name) => {
      const { serverName, mcpToolName } = registry.getTool(name)!;
      return [`${serverName} ${mcpToolName}`, name];
    }),
  );

test("servers and tools with names outside ASCII stay apart", async () => {
  const { registries } = await connect({
    微信: ["send"],
    飞书: ["send"],
    office: ["查询", "写入"],
    "docs:wiki": ["search-pages"],
  });
  for (const registry of registries) {
    const { "docs:wiki search-pages": ascii, ...others } = namesIn(registry);
    expect(ascii).toBe("mcp_docs_wiki_search-pages");
    expect(Object.keys(others).sort()).toEqual(
      ["微信 send", "飞书 send", "office 查询", "office 写入"].sort(),
    );
    for (const [origin, name] of Object.entries(others)) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      const { result } = await registry.executeTool(name, {});
      expect(result).toContain(origin.replace(" ", " answered "));
    }
  }
}, 60_000);

test("a name that two servers would share goes to neither while both are there", async () => {
  const { manager, registries } = await connect({ a_b: ["c"], a: ["b_c", "other"] });
  for (const registry of registries) {
    const names = namesIn(registry);
    expect(Object.keys(names).sort()).toEqual(["a b_c", "a other", "a_b c"]);
    expect(names["a other"]).toBe("mcp_a_other");
    expect(names["a_b c"]).toStartWith("mcp_a_b_c_");
    expect(names["a b_c"]).toStartWith("mcp_a_b_c_");
  }

  await manager.disconnect("a");
  manager.syncToolsToRegistry(registries[1]!);
  for (const registry of registries) expect(namesIn(registry)).toEqual({ "a_b c": "mcp_a_b_c" });
}, 60_000);

test("a rule for a name with a hash still covers the tool once its plain name is free", async () => {
  const { manager, registries } = await connect({ a_b: ["c"], a: ["b_c"] });
  const run = registries[1]!;
  const { "a_b c": mine, "a b_c": other } = namesIn(run);
  await manager.disconnect("a");
  manager.syncToolsToRegistry(run);

  const decide = (tool: string, decision: PermissionDecision) =>
    new PermissionClassifier([{ tool, decision }], "default", undefined, (name) =>
      mcpToolOrigin(run.getTool(name)),
    ).classify("mcp_a_b_c", {});
  expect(decide(mine!, "deny")).toBe("deny");
  expect(decide(mine!, "allow")).toBe("allow");
  expect(decide(other!, "allow")).toBe("ask");
}, 60_000);
