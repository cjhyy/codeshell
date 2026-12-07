/** User-layer settings can be scoped to one process profile or one server identity. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fullSettingsInputs, noRepoDir, SettingsManager } from "./manager.js";
import { sessionsRoot } from "../session/session-paths.js";

describe("SettingsManager — injected user config dir", () => {
  let userDir: string;
  let projectDir: string;

  beforeEach(() => {
    userDir = mkdtempSync(join(tmpdir(), "csh-settings-user-"));
    projectDir = mkdtempSync(join(tmpdir(), "csh-settings-proj-"));
  });
  afterEach(() => {
    rmSync(userDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  test("a relocated profile keeps settings, watches, sessions and no-repo together", () => {
    const osHome = join(projectDir, "user-home");
    const defaultDir = join(osHome, ".code-shell");
    mkdirSync(defaultDir, { recursive: true });
    const original = JSON.stringify({ agent: { appendSystemPrompt: "default-profile" } });
    writeFileSync(join(defaultDir, "settings.json"), original);
    const prevHome = process.env.HOME,
      prevState = process.env.CODE_SHELL_HOME;
    try {
      process.env.HOME = osHome;
      process.env.CODE_SHELL_HOME = userDir;
      const manager = new SettingsManager(projectDir, "full");
      manager.saveUserSetting("agent.appendSystemPrompt", "active-profile");
      expect(new SettingsManager(projectDir, "full").get().agent.appendSystemPrompt).toBe(
        "active-profile",
      );
      expect(sessionsRoot()).toBe(join(userDir, "sessions"));
      expect(noRepoDir()).toBe(join(userDir, "no-repo"));
      expect(fullSettingsInputs(projectDir)).toContain(join(userDir, "settings.json"));
      expect(
        new SettingsManager(projectDir, "full", true, defaultDir).get().agent.appendSystemPrompt,
      ).toBe("default-profile");
      expect(readFileSync(join(defaultDir, "settings.json"), "utf8")).toBe(original);
      delete process.env.CODE_SHELL_HOME;
      expect(new SettingsManager(projectDir, "full").get().agent.appendSystemPrompt).toBe(
        "default-profile",
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevState === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = prevState;
    }
  });
  test("load() reads the user layer from the injected dir", () => {
    writeFileSync(
      join(userDir, "settings.json"),
      JSON.stringify({ agent: { appendSystemPrompt: "from-custom-root" } }),
      "utf-8",
    );
    const manager = new SettingsManager(projectDir, "full", true, userDir);
    const settings = manager.load();
    expect(settings.agent.appendSystemPrompt).toBe("from-custom-root");
  });

  test("project layer still wins over the injected user layer", () => {
    writeFileSync(
      join(userDir, "settings.json"),
      JSON.stringify({ agent: { appendSystemPrompt: "user-layer" } }),
      "utf-8",
    );
    mkdirSync(join(projectDir, ".code-shell"), { recursive: true });
    writeFileSync(
      join(projectDir, ".code-shell", "settings.json"),
      JSON.stringify({ agent: { appendSystemPrompt: "project-layer" } }),
      "utf-8",
    );
    const manager = new SettingsManager(projectDir, "full", true, userDir);
    expect(manager.load().agent.appendSystemPrompt).toBe("project-layer");
  });

  test("saveUserSetting() writes into the injected dir, not $HOME", () => {
    const manager = new SettingsManager(projectDir, "full", true, userDir);
    manager.saveUserSetting("agent.appendSystemPrompt", "persisted-custom");
    const file = join(userDir, "settings.json");
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf-8")) as {
      agent?: { appendSystemPrompt?: string };
    };
    expect(raw.agent?.appendSystemPrompt).toBe("persisted-custom");
    // Round-trip through getForScope("user") reads the same injected dir.
    expect(manager.getForScope("user").agent?.appendSystemPrompt).toBe("persisted-custom");
  });
});
