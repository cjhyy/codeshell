import { describe, it, expect, spyOn } from "bun:test";
import { ToolExecutor } from "./executor.js";
import { ToolRegistry } from "./registry.js";
import { PermissionClassifier } from "./permission.js";
import { HookRegistry } from "../hooks/registry.js";
import { logger } from "../logging/logger.js";
import type { ToolCall } from "../types.js";

/**
 * Abort-propagation test for the sub-agent leak fix (step 2).
 *
 * When the executor's signal is already aborted, executeSingle must
 * short-circuit at the TOP — returning an aborted error result without
 * running the pre_tool_use hook, the permission classifier, or the tool
 * handler. This is what makes an aborted tool batch (e.g. 10 queued Reads in
 * a child sub-agent) collapse instantly instead of each call paying for the
 * full hook/permission round-trip before registry.executeTool bails.
 */
describe("ToolExecutor abort propagation", () => {
  function setup(handler?: () => Promise<string>) {
    const registry = new ToolRegistry({ builtinTools: [] });
    let handlerRan = false;
    registry.registerTool(
      {
        name: "Probe",
        description: "test probe",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        permissionDefault: "allow",
      },
      async () => {
        handlerRan = true;
        return handler?.() ?? "ran";
      },
    );

    let preToolUseFired = false;
    const hooks = new HookRegistry();
    hooks.register("pre_tool_use", async () => {
      preToolUseFired = true;
      return {};
    });

    const permission = new PermissionClassifier([], "bypassPermissions");
    const executor = new ToolExecutor(registry, permission, hooks);
    return {
      executor,
      ranHandler: () => handlerRan,
      preToolUseFired: () => preToolUseFired,
    };
  }

  const call: ToolCall = { id: "c1", toolName: "Probe", args: {} };

  it("returns an aborted error result without running the handler or pre_tool_use hook", async () => {
    const { executor, ranHandler, preToolUseFired } = setup();
    const controller = new AbortController();
    controller.abort();
    executor.setSignal(controller.signal);

    const result = await executor.executeSingle(call);

    expect(result.isError).toBe(true);
    expect(result.error ?? "").toMatch(/abort/i);
    expect(ranHandler()).toBe(false);
    expect(preToolUseFired()).toBe(false);
  });

  it("records cancellation before the handler actually releases", async () => {
    let entered!: () => void;
    let release!: (result: string) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const handler = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { executor } = setup(() => {
      entered();
      return handler;
    });
    const stop = new AbortController();
    executor.setSignal(stop.signal);
    const debug = spyOn(logger, "debug").mockImplementation(() => {});
    try {
      const pending = executor.executeSingle(call);
      await started;
      stop.abort();
      expect((await pending).isError).toBe(true);
      const fields = debug.mock.calls.find(([name]) => name === "tool.timing")?.[1];
      expect(fields).toMatchObject({
        outcome: "cancelled",
        executionStartedAt: expect.any(Number),
        settledAt: expect.any(Number),
      });
      expect(fields?.executionSettledAt).toBeUndefined();
    } finally {
      release("finished after the result was closed");
      debug.mockRestore();
    }
  });

  it("runs normally when the signal is not aborted", async () => {
    const { executor, ranHandler } = setup();
    const controller = new AbortController();
    executor.setSignal(controller.signal);

    const result = await executor.executeSingle(call);

    expect(result.isError).toBeFalsy();
    expect(result.result).toBe("ran");
    expect(ranHandler()).toBe(true);
  });
});
