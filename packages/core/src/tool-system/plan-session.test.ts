import { expect, test } from "bun:test";
import { buildRunToolContext } from "../engine/run-tooling.js";
import { HookRegistry } from "../hooks/registry.js";
import { ToolExecutor } from "./executor.js";
import { ToolRegistry } from "./registry.js";
import { PermissionClassifier } from "./permission.js";
import { enterPlanModeTool, exitPlanModeTool } from "./builtin/plan.js";

function setup(initial: "default" | "plan") {
  const changes: boolean[] = [];
  const context = buildRunToolContext({
    base: {
      engine: { planMode: false, setPlanMode: (active: boolean) => changes.push(active) },
    },
    runPlanMode: initial === "plan",
    runPermissionMode: initial,
    cwd: process.cwd(),
  } as never);
  const registry = new ToolRegistry({ builtinTools: [] });
  const handlers = {
    EnterPlanMode: enterPlanModeTool,
    ExitPlanMode: exitPlanModeTool,
    Write: async () => "ran",
  };
  for (const [name, handler] of Object.entries(handlers)) {
    registry.registerTool(
      {
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        permissionDefault: "allow",
      },
      handler,
    );
  }
  const executor = new ToolExecutor(
    registry,
    new PermissionClassifier([], "bypassPermissions"),
    new HookRegistry(),
  );
  executor.setContext(context);
  let id = 0;
  const call = (toolName: string) =>
    executor.executeSingle({ id: String(++id), toolName, args: {} });
  return { changes, call, context };
}

test("a planning step restricts that run immediately and preserves the Session permission", async () => {
  const { call, context, changes } = setup("default");
  expect((await call("EnterPlanMode")).result).toContain("Entered");
  expect((await call("Write")).isError).toBe(true);
  expect((await call("ExitPlanMode")).result).toContain("Exited");
  expect((await call("Write")).result).toBe("ran");
  expect(context.permissionMode).toBe("default");
  expect(changes).toEqual([]);
});

test("a model cannot end planning selected for the run", async () => {
  const { call, changes } = setup("plan");
  expect((await call("ExitPlanMode")).result).toContain("read-only");
  expect((await call("Write")).isError).toBe(true);
  expect(changes).toEqual([]);
});
