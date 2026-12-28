import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDefinitionRegistry } from "./agent-definition-registry.js";

function writeAgent(dir: string, name: string, model?: string) {
  const fm = ["---", `name: ${name}`, `description: ${name} role`];
  if (model) fm.push(`model: ${model}`);
  fm.push("---", `${name} body`);
  writeFileSync(join(dir, `${name}.md`), fm.join("\n"));
}

describe("AgentDefinitionRegistry.loadFromDirs", () => {
  let projectDir: string;
  let userDir: string;
  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "proj-"));
    userDir = mkdtempSync(join(tmpdir(), "user-"));
  });
  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(userDir, { recursive: true, force: true });
  });

  it("merges both dirs; non-overlapping names coexist", () => {
    writeAgent(projectDir, "researcher");
    writeAgent(userDir, "myhelper");
    const reg = AgentDefinitionRegistry.loadFromDirs(
      [
        { dir: projectDir, source: "project" },
        { dir: userDir, source: "user" },
      ],
      [],
    );
    expect(
      reg
        .list()
        .map((d) => d.name)
        .sort(),
    ).toEqual(["myhelper", "researcher"]);
  });

  it("loads nested agent definitions in deterministic path order", () => {
    mkdirSync(join(projectDir, "review"), { recursive: true });
    writeAgent(join(projectDir, "review"), "security");
    writeAgent(projectDir, "root");
    const reg = AgentDefinitionRegistry.loadFromDirs([{ dir: projectDir, source: "project" }], []);
    expect(reg.list().map((definition) => definition.name)).toEqual(["security", "root"]);
    expect(reg.get("security")?.filePath).toBe(join(projectDir, "review", "security.md"));
  });

  it("skips an oversized definition with a warning and keeps the others", () => {
    writeAgent(projectDir, "researcher");
    writeAgent(projectDir, "huge");
    truncateSync(join(projectDir, "huge.md"), 3 * 1024 * 1024);
    const reg = AgentDefinitionRegistry.loadFromDirs([{ dir: projectDir, source: "project" }], []);
    expect(reg.list().map((definition) => definition.name)).toEqual(["researcher"]);
    expect(reg.warnings).toEqual([expect.stringContaining("huge.md")]);
  });

  it("last dir wins on name clash and marks override (mechanism)", () => {
    // loadFromDirs is last-dir-wins regardless of source labels. The
    // project>user POLICY lives in the caller's dir ORDER (see
    // loadAgentDefinitionsForCwd), not here.
    writeAgent(projectDir, "researcher", "slow");
    writeAgent(userDir, "researcher", "fast");
    const reg = AgentDefinitionRegistry.loadFromDirs(
      [
        { dir: projectDir, source: "project" },
        { dir: userDir, source: "user" },
      ],
      [],
    );
    const def = reg.get("researcher")!;
    expect(def.model).toBe("fast");
    expect(def.source).toBe("user");
    expect(def.override).toBe(true);
  });

  it("records shadowedSources of the defs it replaced", () => {
    writeAgent(userDir, "researcher", "u");
    writeAgent(projectDir, "researcher", "p");
    // project last → project wins, shadows user
    const reg = AgentDefinitionRegistry.loadFromDirs(
      [
        { dir: userDir, source: "user" },
        { dir: projectDir, source: "project" },
      ],
      [],
    );
    const def = reg.get("researcher")!;
    expect(def.source).toBe("project");
    expect(def.override).toBe(true);
    expect(def.shadowedSources).toContain("user");
  });

  it("non-clashing def has no shadowedSources", () => {
    writeAgent(projectDir, "solo");
    const reg = AgentDefinitionRegistry.loadFromDirs([{ dir: projectDir, source: "project" }], []);
    expect(reg.get("solo")!.shadowedSources).toBeUndefined();
  });

  it("carries pluginName from the source dir onto the def (plugin source)", () => {
    // A plugin agent must know its plugin so the spawn layer can namespace
    // its bare skill allowlist (`director-skill` → `mimi-video:director-skill`).
    writeAgent(projectDir, "director");
    const reg = AgentDefinitionRegistry.loadFromDirs(
      [{ dir: projectDir, source: "plugin", pluginName: "mimi-video" }],
      [],
    );
    const def = reg.get("director")!;
    expect(def.source).toBe("plugin");
    expect(def.pluginName).toBe("mimi-video");
  });

  it("does not read a plugin agent symlink that escapes its contribution directory", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "plugin-agent-outside-"));
    try {
      writeAgent(outside, "private");
      symlinkSync(join(outside, "private.md"), join(projectDir, "leak.md"));
      const reg = AgentDefinitionRegistry.loadFromDirs(
        [{ dir: projectDir, source: "plugin", pluginName: "unsafe" }],
        [],
      );
      expect(reg.list()).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("leaves pluginName undefined for project/user sources", () => {
    writeAgent(projectDir, "solo");
    const reg = AgentDefinitionRegistry.loadFromDirs([{ dir: projectDir, source: "project" }], []);
    expect(reg.get("solo")!.pluginName).toBeUndefined();
  });

  it("disabledAgents filters a role out of list() and get()", () => {
    writeAgent(projectDir, "researcher");
    writeAgent(projectDir, "explorer");
    const reg = AgentDefinitionRegistry.loadFromDirs(
      [{ dir: projectDir, source: "project" }],
      ["explorer"],
    );
    expect(reg.has("explorer")).toBe(false);
    expect(reg.get("explorer")).toBeUndefined();
    expect(reg.list().map((d) => d.name)).toEqual(["researcher"]);
  });
});
