import { describe, expect, test } from "bun:test";
import { buildRunPermissionPipeline, buildRunToolContext } from "./run-tooling.js";
import { runInputError } from "../protocol/dispatch.js";
import { HeadlessApprovalBackend } from "../tool-system/permission.js";
import { ToolRegistry } from "../tool-system/registry.js";
import type { ToolContext } from "../tool-system/context.js";
import type { PermissionMode, PermissionRule, RunParams } from "../types.js";

const write = ["Write", { file_path: "/w/a.ts", content: "x" }] as const;
const read = ["Read", { file_path: "/w/a.ts" }] as const;
const rmShell = ["Bash", { command: "rm -rf build" }] as const;
// A Session that already granted writes: the Host ceiling must still win.
const rules: PermissionRule[] = [
  { tool: "Write", decision: "allow" },
  { tool: "Read", decision: "allow" },
  { tool: "Bash", decision: "allow" },
];

function toolContext(options: { permissionCeiling?: PermissionMode } | undefined) {
  return buildRunToolContext({
    base: { cwd: "/w" } as ToolContext,
    options,
    runPermissionMode: "bypassPermissions",
    runPlanMode: false,
    cwd: "/w",
    profileParams: {},
    reportResult: () => {},
  } as any);
}

function pipeline(toolCtx: ToolContext) {
  return buildRunPermissionPipeline({
    permissionController: {
      build: () => ({ rules, backend: new HeadlessApprovalBackend("deny-all") }),
      attach: () => {},
    } as any,
    mode: "bypassPermissions",
    cwd: "/w",
    approvalRouter: undefined,
    sessionId: "s",
    toolRegistry: new ToolRegistry({ builtinTools: [] }),
    hooks: {} as any,
    toolCtx,
    signal: undefined,
    readOnlySession: false,
    headless: false,
    getLatestTodos: () => [],
    onApprovalPhase: () => {},
  }).permission;
}

describe("Host-imposed run permission ceiling", () => {
  test("arrives on the run's tool context only when requested", () => {
    expect(toolContext({ permissionCeiling: "plan" }).runPermissionCeiling).toBe("plan");
    expect(toolContext({}).runPermissionCeiling).toBeUndefined();
    expect(toolContext(undefined).runPermissionCeiling).toBeUndefined();
  });

  test("a plan ceiling keeps a bypass Session with allow rules read-only and never auto-approves", async () => {
    const permission = pipeline(toolContext({ permissionCeiling: "plan" }));
    expect(permission.classify(...write)).toBe("deny");
    expect(permission.classify(...rmShell)).toBe("deny");
    expect(permission.classify(...read)).toBe("allow");
    expect((await permission.handleAskResult(...write)).approved).toBe(false);
  });

  test("without a ceiling the Session keeps its own decisions", () => {
    const permission = pipeline(toolContext({}));
    expect(permission.classify(...write)).toBe("allow");
    expect(permission.classify(...rmShell)).toBe("allow");
  });

  test("a ceiling narrowed during the turn applies to the next decision", () => {
    const ctx = toolContext({});
    const permission = pipeline(ctx);
    expect(permission.classify(...write)).toBe("allow");
    ctx.runPermissionCeiling = "plan";
    expect(permission.classify(...write)).toBe("deny");
  });

  test("the run input boundary refuses an unknown ceiling", () => {
    const base = { task: "x" } as RunParams;
    expect(runInputError({ ...base, permissionCeiling: "plan" })).toBeNull();
    expect(runInputError({ ...base, permissionCeiling: "everything" as never })).toContain(
      "permissionCeiling",
    );
  });
});
