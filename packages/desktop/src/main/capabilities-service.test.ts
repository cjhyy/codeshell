import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@cjhyy/code-shell-core";
import {
  listCapabilities,
  setCapabilityEnabled,
  setCapabilityOverride,
} from "./capabilities-service";

describe("desktop capability service", () => {
  let cwd: string;
  const userSettingsPath = join(process.env.HOME!, ".code-shell", "settings.json");
  let previousUserSettings: Buffer | undefined;

  beforeEach(() => {
    previousUserSettings = existsSync(userSettingsPath)
      ? readFileSync(userSettingsPath)
      : undefined;
    cwd = mkdtempSync(join(tmpdir(), "cs-desktop-cap-cwd-"));
    mkdirSync(join(cwd, ".code-shell"), { recursive: true });
    writeFileSync(
      join(cwd, ".code-shell", "settings.json"),
      JSON.stringify({
        agent: {
          preset: "terminal-coding",
          enabledBuiltinTools: [],
          disabledBuiltinTools: [],
        },
      }),
    );
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    if (previousUserSettings) writeFileSync(userSettingsPath, previousUserSettings);
    else rmSync(userSettingsPath, { force: true });
  });

  test("a revoked document cannot update user or project settings", () => {
    mkdirSync(join(process.env.HOME!, ".code-shell"), { recursive: true });
    writeFileSync(userSettingsPath, JSON.stringify({ disabledBuiltinTools: [] }));
    const projectPath = join(cwd, ".code-shell", "settings.json");
    const userBefore = readFileSync(userSettingsPath);
    const projectBefore = readFileSync(projectPath);
    const revoke = () => {
      throw Error("Lost document");
    };
    const builtin = listCapabilities("").find((cap) => cap.kind === "builtin")!;
    expect(() =>
      setCapabilityEnabled("", builtin.id, false, { scope: "user", beforeCommit: revoke }),
    ).toThrow("Lost document");
    expect(() => setCapabilityOverride(cwd, builtin.id, "off", revoke)).toThrow("Lost document");
    expect(readFileSync(userSettingsPath)).toEqual(userBefore);
    expect(readFileSync(projectPath)).toEqual(projectBefore);
  });
  test("global overview lists builtin and user capabilities without a project directory", () => {
    new SettingsManager("", "full").saveUserSetting("mcpServers", {
      "overview-fixture": { command: "node", args: [], enabled: true },
    });

    const caps = listCapabilities("");
    expect(caps.some((capability) => capability.id === "builtin:SwitchSessionWorkspace")).toBe(
      true,
    );
    expect(caps.find((capability) => capability.id === "mcp:overview-fixture")?.enabled).toBe(true);

    setCapabilityEnabled("", "mcp:overview-fixture", false, { scope: "user" });
    expect(
      listCapabilities("").find((capability) => capability.id === "mcp:overview-fixture")?.enabled,
    ).toBe(false);

    setCapabilityOverride(cwd, "mcp:overview-fixture", "on");
    const projectCap = listCapabilities(cwd).find(
      (capability) => capability.id === "mcp:overview-fixture",
    );
    expect(projectCap?.enabled).toBe(true);
    expect(projectCap?.globalEnabled).toBe(false);
    expect(projectCap?.projectOverride).toBe("on");
    expect(
      listCapabilities("").find((capability) => capability.id === "mcp:overview-fixture")?.enabled,
    ).toBe(false);
  });

  test("work presets expose the worker's reporting tools and keep disabled rows editable", () => {
    const ids = () => new Map(listCapabilities(cwd).map((capability) => [capability.id, capability]));
    const initial = ids();
    for (const name of ["ReportToMimi", "NotifyMe", "RequestMimiDelivery"]) {
      expect(initial.get("builtin:" + name)?.enabled).toBe(true);
    }
    expect(initial.has("builtin:DelegateWork")).toBe(false);
    setCapabilityOverride(cwd, "builtin:ReportToMimi", "off");
    expect(ids().get("builtin:ReportToMimi")?.enabled).toBe(false);
    setCapabilityOverride(cwd, "builtin:ReportToMimi", "inherit");
    expect(ids().get("builtin:ReportToMimi")?.enabled).toBe(true);
  });

  test("uses the profile preset fallback and folds installed opt-ins and local overrides", () => {
    const project = join(cwd, ".code-shell");
    writeFileSync(join(project, "settings.json"), JSON.stringify({
      profile: { active: "assistant", preset: "mimi" },
      agent: { enabledBuiltinTools: ["MemoryList", "NoLongerInstalled"] },
    }));
    writeFileSync(join(project, "settings.local.json"), JSON.stringify({
      capabilityOverrides: { builtin: { MemoryRead: "on" } },
    }));
    const caps = listCapabilities(cwd);
    const builtin = (name: string) => caps.find((cap) => cap.id === "builtin:" + name);
    expect(builtin("DelegateWork")?.enabled).toBe(true);
    expect(builtin("MemoryList")?.enabled).toBe(true);
    expect(builtin("MemoryRead")?.enabled).toBe(true);
    expect(builtin("NoLongerInstalled")).toBeUndefined();
    expect(builtin("Edit")).toBeUndefined();
  });

  test("desktop builtin surface shows SwitchSessionWorkspace and hides legacy worktree tools", () => {
    const ids = new Set(listCapabilities(cwd).map((capability) => capability.id));

    expect(ids.has("builtin:SwitchSessionWorkspace")).toBe(true);
    expect(ids.has("builtin:EnterWorktree")).toBe(false);
    expect(ids.has("builtin:ExitWorktree")).toBe(false);
  });
});
