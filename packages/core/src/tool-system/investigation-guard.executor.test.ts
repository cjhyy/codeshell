import { describe, expect, test } from "bun:test";
import { HookRegistry } from "../hooks/registry.js";
import type { RegisteredTool } from "../types.js";
import { ToolExecutor } from "./executor.js";
import { InvestigationGuard } from "./investigation-guard.js";
import { buildRegisteredTool } from "./mcp-manager.js";
import { PermissionClassifier } from "./permission.js";
import { ToolRegistry } from "./registry.js";

function syntheticTool(name: string, isReadOnly?: boolean): RegisteredTool {
  return {
    name,
    description: "fixture",
    inputSchema: { type: "object" },
    source: "builtin",
    permissionDefault: "allow",
    ...(isReadOnly === undefined ? {} : { isReadOnly }),
  };
}

function createHarness() {
  const registry = new ToolRegistry({ builtinTools: [] });
  const executor = new ToolExecutor(
    registry,
    new PermissionClassifier([], "bypassPermissions"),
    new HookRegistry(),
  );
  const guard = new InvestigationGuard();
  executor.setInvestigationGuard(guard);
  let id = 0;
  function execute(toolName: string, args: Record<string, unknown> = {}) {
    return executor.executeSingle({ id: `call-${++id}`, toolName, args });
  }
  return { registry, guard, execute };
}

async function threeSilentReads() {
  const { registry, guard, execute } = createHarness();
  // A registration without the optional flag still uses the built-in read-only set.
  registry.registerTool(syntheticTool("Grep"), async () => "match");

  async function grep(turn: number) {
    const result = await execute("Grep", { pattern: `pattern-${turn}` });
    expect(result.isError).toBe(false);
    return result.result;
  }

  for (let turn = 1; turn <= 3; turn++) {
    expect(await grep(turn)).toBe("match");
    if (turn < 3) expect(guard.turnEnded(turn)).toBeUndefined();
  }

  async function invoke(toolName: string) {
    const result = await execute(toolName);
    const silent = guard.turnEnded(3);
    const fourth = await grep(4);
    return { result, silent, fourth };
  }

  async function registerAndInvoke(tool: RegisteredTool) {
    registry.registerTool(tool, async () => "done");
    const { result, silent, fourth } = await invoke(tool.name);
    expect(result.isError).toBe(false);
    expect(result.result).toBe("done");
    return { silent, fourth };
  }

  return { guard, grep, invoke, registerAndInvoke };
}

describe("InvestigationGuard with registered tools", () => {
  for (const tool of [
    syntheticTool("ApplyPatch", false),
    syntheticTool("TodoWrite", false),
    syntheticTool("DynamicTool", false),
    syntheticTool("DynamicTool"),
    syntheticTool("WebSearch", false),
    syntheticTool("AskUserQuestion", true),
    syntheticTool("AskUserQuestionAsync", true),
  ]) {
    test(`${tool.name} (isReadOnly=${tool.isReadOnly}) breaks both streaks`, async () => {
      const { registerAndInvoke } = await threeSilentReads();
      expect(await registerAndInvoke(tool)).toEqual({ silent: undefined, fourth: "match" });
    });
  }

  for (const name of ["click", "run_steps"]) {
    test(`host:cua-driver ${name} breaks both streaks`, async () => {
      const tool = buildRegisteredTool("host:cua-driver", {
        name,
        inputSchema: { type: "object" },
      });
      expect(tool.name).toBe(`mcp_host_cua-driver_${name}`);
      const { registerAndInvoke } = await threeSilentReads();
      expect(await registerAndInvoke(tool)).toEqual({ silent: undefined, fourth: "match" });
    });
  }

  for (const tool of [
    syntheticTool("DynamicTool", true),
    syntheticTool("Bash", true),
    syntheticTool("WebSearch"),
    buildRegisteredTool("host:cua-driver", {
      name: "click",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    }),
  ]) {
    test(`read-only ${tool.name} preserves both streaks`, async () => {
      const { registerAndInvoke } = await threeSilentReads();
      const { silent, fourth } = await registerAndInvoke(tool);
      expect(silent).toContain("3 consecutive turns of read-only investigation");
      expect(fourth).toContain("4 consecutive read-only calls with no action taken");
    });
  }

  for (const name of ["MissingTool", "Bash", "AskUserQuestion"]) {
    test(`unregistered ${name} returns an error without clearing either streak`, async () => {
      const { invoke } = await threeSilentReads();
      const { result, silent, fourth } = await invoke(name);
      expect(result.isError).toBe(true);
      expect(result.error).toContain(`Tool not found: ${name}`);
      expect(silent).toContain("3 consecutive turns of read-only investigation");
      expect(fourth).toContain("4 consecutive read-only calls with no action taken");
    });
  }

  test("both budgets start again on the first read after an action", async () => {
    const { guard, grep, registerAndInvoke } = await threeSilentReads();
    const { fourth } = await registerAndInvoke(syntheticTool("DynamicTool", false));
    expect(fourth).toBe("match");
    expect(guard.turnEnded(4)).toBeUndefined();
    expect(await grep(5)).toBe("match");
    expect(guard.turnEnded(5)).toBeUndefined();
    expect(await grep(6)).toBe("match");
    expect(guard.turnEnded(6)).toContain("3 consecutive turns of read-only investigation");
    expect(await grep(7)).toContain("4 consecutive read-only calls with no action taken");
  });

  for (const { name, args } of [
    { name: "Read", args: { file_path: "/repo/src/foo.ts", offset: 0 } },
    { name: "Grep", args: { pattern: "target" } },
    { name: "Glob", args: { pattern: "*.ts" } },
  ]) {
    test(`${name} blocks the third read of the same target even across an action`, async () => {
      const { registry, execute } = createHarness();
      let reads = 0;
      registry.registerTool(syntheticTool(name, true), async () => `read-${++reads}`);
      registry.registerTool(syntheticTool("DynamicTool", false), async () => "done");

      expect((await execute(name, args)).result).toBe("read-1");
      expect((await execute(name, args)).result).toContain("already read this target once");
      expect((await execute("DynamicTool")).result).toBe("done");
      const third = await execute(name, args);
      expect(third.isError).toBe(true);
      expect(third.error).toContain("has been called 3 times");
      expect(reads).toBe(2);
    });
  }
});
