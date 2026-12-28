import { describe, expect, it } from "bun:test";
import { HookRegistry } from "../hooks/registry.js";
import type { ApprovalRequest, PermissionMode } from "../types.js";
import type { ToolContext } from "./context.js";
import { ToolExecutor } from "./executor.js";
import {
  InteractiveApprovalBackend,
  PermissionClassifier,
  type ApprovalBackend,
} from "./permission.js";
import { ToolRegistry } from "./registry.js";

/**
 * A delegated external worker (DriveAgent) asks through the launching Session's
 * approval path. The seam must answer exactly as a CodeShell tool ask would in
 * that Session's mode, and must keep working after the launching call returned.
 */
describe("ToolContext.requestDelegatedToolApproval", () => {
  async function capture(mode: PermissionMode, answer: boolean | ApprovalBackend = true) {
    const asked: ApprovalRequest[] = [];
    const registry = new ToolRegistry({ builtinTools: [] });
    let captured: ToolContext["requestDelegatedToolApproval"];
    registry.registerTool(
      {
        name: "Launch",
        description: "captures the seam",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        permissionDefault: "allow",
      },
      async (_args, ctx) => {
        captured = ctx?.requestDelegatedToolApproval;
        return "launched";
      },
    );
    const backend: ApprovalBackend =
      typeof answer === "object"
        ? answer
        : {
            requestApproval: async (request) => {
              asked.push(request);
              return answer ? { approved: true } : { approved: false, reason: "not today" };
            },
          };
    const permission = new PermissionClassifier(
      [{ tool: "Launch", decision: "allow" }],
      mode,
      backend,
    );
    const executor = new ToolExecutor(registry, permission, new HookRegistry());
    executor.setContext({ cwd: process.cwd(), sessionId: "S-DELEGATED" } as ToolContext);
    const result = await executor.executeSingle({ id: "c1", toolName: "Launch", args: {} });
    expect(result.isError).toBeFalsy();
    return { ask: captured!, asked };
  }
  const request = {
    toolName: "Claude Code Bash",
    args: { command: "git status" },
    reason: "Requested by background task «Fix login test» (DriveAgent worker).",
  };

  it("reaches the Session's approval backend, attributed to the Session and the task", async () => {
    const { ask, asked } = await capture("default");
    expect(await ask(request)).toEqual({ approved: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      sessionId: "S-DELEGATED",
      toolName: "Claude Code Bash",
      args: { command: "git status" },
    });
    expect(asked[0]!.description).toContain("background task «Fix login test»");
  });

  it("returns the user's refusal with its reason", async () => {
    const { ask } = await capture("acceptEdits", false);
    expect(await ask(request)).toEqual({ approved: false, reason: "not today" });
  });

  it("approves without prompting under full access and denies without prompting under dontAsk", async () => {
    const full = await capture("bypassPermissions");
    expect(await full.ask(request)).toEqual({ approved: true });
    expect(full.asked).toHaveLength(0);
    const silent = await capture("dontAsk");
    expect((await silent.ask(request)).approved).toBe(false);
    expect(silent.asked).toHaveLength(0);
  });

  it("asks again for a destructive command and for an explicit request after an always-allow", async () => {
    const asked: string[] = [];
    const backend = new InteractiveApprovalBackend();
    backend.setPromptFn(async ({ args }) => {
      asked.push(String(args.command));
      return { approved: true, always: true, scope: "session" };
    });
    const { ask } = await capture("default", backend);
    await ask(request);
    await ask({ ...request, args: { command: "npm test" } });
    await ask({ ...request, args: { command: "npm run lint" } });
    await ask({ ...request, args: { command: "git status && npm test" } });
    expect(asked).toEqual(["git status", "npm test", "git status && npm test"]);
    await ask({ ...request, args: { command: "git push --force" } });
    await ask({ ...request, requireExplicitApproval: true });
    expect(asked.slice(-2)).toEqual(["git push --force", "git status"]);
  });

  it("still prompts under full access when the request widens standing authority", async () => {
    const full = await capture("bypassPermissions");
    expect(await full.ask({ ...request, requireExplicitApproval: true })).toEqual({
      approved: true,
    });
    expect(full.asked).toHaveLength(1);
    expect(full.asked[0]!.description).toContain("background task «Fix login test»");
  });
});

it("delegation grants cover just one CLI and cannot remember an elevation", async () => {
  const asked: string[] = [];
  const backend = new InteractiveApprovalBackend();
  backend.setPromptFn(async ({ args }) => {
    asked.push(String(args.cli) + "/" + String(args.permissionMode));
    return { approved: true, always: true, scope: "session" };
  });
  const registry = new ToolRegistry({ builtinTools: [] });
  registry.registerTool({
    name: "Delegate", description: "fixture", source: "builtin", permissionDefault: "ask",
    delegation: { defaultCli: "alpha" },
    inputSchema: { type: "object", properties: { cli: { type: "string" }, permissionMode: { type: "string" } } },
  }, async () => "done");
  const permission = new PermissionClassifier([], "default", backend);
  const executor = new ToolExecutor(registry, permission, new HookRegistry());
  executor.setContext({ cwd: process.cwd(), sessionId: "delegation-scope" } as ToolContext);
  const call = (args: Record<string, string>) =>
    executor.executeSingle({ id: "call", toolName: "Delegate", args });
  expect((await call({})).isError).toBeFalsy();
  await call({ cli: "alpha", permissionMode: "default" });
  await call({ cli: "beta", permissionMode: "default" });
  for (let i = 0; i < 2; i++) await call({ cli: "alpha", permissionMode: "bypassPermissions" });
  expect(asked).toEqual(["alpha/default", "beta/default", "alpha/bypassPermissions", "alpha/bypassPermissions"]);
});
