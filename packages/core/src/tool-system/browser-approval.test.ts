import { describe, expect, mock, test } from "bun:test";
import { HookRegistry } from "../hooks/registry.js";
import type { ApprovalRequest } from "../types.js";
import type { ToolContext } from "./context.js";
import { ToolExecutor } from "./executor.js";
import {
  HeadlessApprovalBackend,
  InteractiveApprovalBackend,
  PermissionClassifier,
} from "./permission.js";
import { ToolRegistry } from "./registry.js";

describe("browser operation approval", () => {
  test.each(["default", "auto", "acceptEdits"] as const)(
    "%s asks only for the sensitive operation",
    async (mode) => {
      const registry = new ToolRegistry();
      const asked: ApprovalRequest[] = [];
      const backend = new InteractiveApprovalBackend();
      backend.setPromptFn(async (req) => {
        asked.push(req);
        return asked.length === 1
          ? { approved: true, always: true, scope: "session" }
          : { approved: false };
      });
      const permission = new PermissionClassifier(
        [{ tool: "browser_act", decision: "allow" }],
        mode,
        backend,
      );
      const executor = new ToolExecutor(registry, permission, new HookRegistry());
      const browser = { click: mock(async () => ({ ok: true })) };
      executor.setContext({
        sessionId: "S",
        cwd: process.cwd(),
        browser,
      } as unknown as ToolContext);
      const ask = (id: string, extra: Record<string, unknown> = {}) =>
        executor.executeSingle({
          id,
          toolName: "browser_act",
          args: { action: "request_approval", summary: "Register on example.org", ...extra },
        });
      expect((await ask("malformed", { text: "PRIVATE" })).isError).toBe(true);
      expect((await ask("blank", { summary: "  " })).isError).toBe(true);
      expect(asked).toHaveLength(0);
      const first = await ask("first");
      expect(first.isError).toBeFalsy();
      expect(first.result).toContain("permits this operation once");
      expect((await ask("second")).isError).toBe(true);
      expect(asked).toHaveLength(2);
      expect(asked[0]).toMatchObject({
        toolName: "browser_act",
        description: "Register on example.org",
        riskLevel: "high",
      });
      expect(browser.click).not.toHaveBeenCalled();
      const ordinary = await executor.executeSingle({
        id: "ordinary",
        toolName: "browser_act",
        args: { action: "click", ref: "e1" },
      });
      expect(ordinary.isError).toBeFalsy();
      expect(browser.click).toHaveBeenCalledTimes(1);
      expect(asked).toHaveLength(2);
    },
  );

  test("a late request from a previous prompt uses the live mode and ceilings", async () => {
    const asked: ApprovalRequest[] = [];
    const backend = new InteractiveApprovalBackend();
    backend.setPromptFn(async (req) => {
      asked.push(req);
      return { approved: false };
    });
    const permission = new PermissionClassifier([], "bypassPermissions", backend);
    const executor = new ToolExecutor(new ToolRegistry(), permission, new HookRegistry());
    executor.setContext({ sessionId: "S", cwd: process.cwd(), browser: {} } as ToolContext);
    const check = (id: string) =>
      executor.executeSingle({
        id,
        toolName: "browser_act",
        args: { action: "request_approval", summary: "Sign in to example.org" },
      });
    expect((await check("full")).isError).toBeFalsy();
    expect(asked).toHaveLength(0);
    permission.setCeiling(() => ["default"]);
    expect((await check("limited")).isError).toBe(true);
    expect(asked).toHaveLength(1);
    permission.setCeiling(undefined);
    expect((await check("full-again")).isError).toBeFalsy();
    expect(asked).toHaveLength(1);
  });

  test.each(["dontAsk", "default"] as const)(
    "no silent sensitive grant in %s without a person",
    async (mode) => {
      const permission = new PermissionClassifier(
        [{ tool: "browser_act", decision: "allow" }],
        mode,
        new HeadlessApprovalBackend("approve-all"),
      );
      const executor = new ToolExecutor(new ToolRegistry(), permission, new HookRegistry());
      executor.setContext({ sessionId: "S", cwd: process.cwd(), browser: {} } as ToolContext);
      const result = await executor.executeSingle({
        id: "no-grant",
        toolName: "browser_act",
        args: { action: "request_approval", summary: "Register on example.org" },
      });
      expect(result.isError).toBe(true);
    },
  );

  test("a standing browser grant cannot approve a new sensitive operation", async () => {
    const backend = new InteractiveApprovalBackend();
    let calls = 0;
    backend.setPromptFn(async () => {
      calls++;
      return calls === 1 ? { approved: true, always: true, scope: "session" } : { approved: false };
    });
    const request = {
      sessionId: "S",
      toolName: "browser_act",
      description: "example.org",
      riskLevel: "high" as const,
    };
    await backend.requestApproval({ ...request, args: { action: "click" } });
    const answer = await backend.requestApproval({
      ...request,
      args: { action: "request_approval", summary: "Register on example.org" },
    });
    expect(calls).toBe(2);
    expect(answer.approved).toBe(false);
  });
});
