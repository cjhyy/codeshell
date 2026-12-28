import { describe, expect, it } from "bun:test";
import { PermissionClassifier } from "../tool-system/permission.js";
import { PermissionController } from "./permission-controller.js";
import type { EngineConfig } from "./types.js";

describe("PermissionController", () => {
  it("stages busy mode changes and applies the latest snapshot at the run boundary", () => {
    let busy = true;
    let config = { llm: { model: "test", apiKey: "test" }, permissionMode: "acceptEdits" } as EngineConfig;
    const controller = new PermissionController({
      config: () => config,
      updateConfig: (next) => {
        config = next;
      },
      presetRules: () => [],
      runInProgress: () => busy,
    });

    controller.setPermissionMode("plan");
    controller.setPermissionMode("dontAsk");
    expect(controller.permissionMode).toBe("acceptEdits");
    expect(controller.getPermissionMode("next")).toBe("dontAsk");
    expect(controller.planMode).toBe(false);

    busy = false;
    controller.applyPending();
    expect(controller.permissionMode).toBe("dontAsk");
    expect(controller.planMode).toBe(false);
    expect(config.permissionMode).toBe("dontAsk");
  });

  it("leaves plan mode through the default accept-edits mode", () => {
    let config = { llm: { model: "test", apiKey: "test" }, permissionMode: "plan" } as EngineConfig;
    const controller = new PermissionController({
      config: () => config,
      updateConfig: (next) => {
        config = next;
      },
      presetRules: () => [],
      runInProgress: () => false,
    });

    controller.setPlanMode(false);
    expect(controller.permissionMode).toBe("acceptEdits");
    expect(controller.planMode).toBe(false);
  });

  it.each([
    ["default", "default"],
    ["acceptEdits", "acceptEdits"],
    ["dontAsk", "dontAsk"],
    // Full access is only ever named, never reached by leaving plan mode.
    ["bypassPermissions", "acceptEdits"],
  ] as const)("leaves plan mode entered from %s with %s", (before, after) => {
    let busy = false;
    let config = { llm: { model: "test", apiKey: "test" } } as EngineConfig;
    const controller = new PermissionController({
      config: () => config,
      updateConfig: (next) => {
        config = next;
      },
      presetRules: () => [],
      runInProgress: () => busy,
    });
    const enterPlanMode = [
      () => controller.setPlanMode(true),
      () => controller.setPermissionMode("plan"),
    ];
    for (const enter of enterPlanMode)
      for (const duringRun of [false, true]) {
        const run = new PermissionClassifier([], "acceptEdits");
        busy = duringRun;
        if (busy) controller.attach(run);
        controller.setPermissionMode(before);
        enter();
        enter();
        busy = false;
        controller.detach(run);
        controller.applyPending();
        expect(controller.planMode).toBe(true);
        controller.setPlanMode(false);
        expect(controller.permissionMode).toBe(after);
        expect(controller.planMode).toBe(false);
      }
  });
});
