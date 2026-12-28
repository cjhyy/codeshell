import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeshellApi } from "./types";

type ApprovalMethods = Pick<CodeshellApi, "approvePluginHooks" | "revokePluginHooks">;

describe("preload plugin hook approval contract", () => {
  test("wires explicit approve and revoke IPC methods", () => {
    const preload = readFileSync(join(import.meta.dir, "index.ts"), "utf-8");
    const main = readFileSync(
      join(import.meta.dir, "..", "main", "plugin-library-ipc.ts"),
      "utf-8",
    );
    const methods: Array<keyof ApprovalMethods> = ["approvePluginHooks", "revokePluginHooks"];

    for (const method of methods) expect(preload).toContain(`${method}:`);
    expect(preload).toContain('ipcRenderer.invoke("hooks:approvePlugin"');
    expect(preload).toContain('ipcRenderer.invoke("hooks:revokePlugin"');
    expect(main).toContain('ipcMain.handle("hooks:approvePlugin"');
    expect(main).toContain('ipcMain.handle("hooks:revokePlugin"');
  });

  test("wires whole-plugin approval, capability decisions and the native runtime", async () => {
    const preload = readFileSync(join(import.meta.dir, "index.ts"), "utf-8");
    const library = readFileSync(
      join(import.meta.dir, "..", "main", "plugin-library-ipc.ts"),
      "utf-8",
    );
    const native = readFileSync(
      join(import.meta.dir, "..", "main", "native-plugins-ipc.ts"),
      "utf-8",
    );
    expect(preload).toContain("...createNativePluginsApi(ipcRenderer)");
    expect(library).toContain('ipcMain.handle("plugins:approval"');
    expect(native).toContain('ipcMain.handle("plugins:native"');

    const { createNativePluginsApi } = await import("./native-plugins-api");
    const calls: unknown[][] = [];
    const api: Pick<
      CodeshellApi,
      | "approvePlugin"
      | "revokePlugin"
      | "setNativePluginCapability"
      | "nativePluginRuntime"
      | "nativePluginLog"
    > = createNativePluginsApi({ invoke: async (...args: unknown[]) => calls.push(args) });
    await api.approvePlugin("demo@local", { hooks: "hooks", mcp: "mcp" });
    await api.revokePlugin("demo@local");
    const hostDecision = {
      installKey: "demo@local",
      scope: "host",
      capability: "panel:demo",
      grant: true,
      expectedDigest: "a".repeat(64),
    } as const;
    const coreDecision = {
      ...hostDecision,
      scope: "core",
      capability: "events",
      grant: false,
    } as const;
    await api.setNativePluginCapability(hostDecision);
    await api.setNativePluginCapability(coreDecision);
    await api.nativePluginRuntime("status");
    await api.nativePluginRuntime("restart", "demo@local");
    await api.nativePluginLog("demo@local");
    expect(calls).toEqual([
      ["plugins:approval", "approve", "demo@local", { hooks: "hooks", mcp: "mcp" }],
      ["plugins:approval", "revoke", "demo@local"],
      ["plugins:approval", "nativeCapability", hostDecision],
      ["plugins:approval", "nativeCapability", coreDecision],
      ["plugins:native", "status", undefined],
      ["plugins:native", "restart", "demo@local"],
      ["plugins:native", "log", "demo@local"],
    ]);
  });
});
