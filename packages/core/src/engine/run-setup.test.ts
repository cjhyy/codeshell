import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateWorkspaceProfile } from "../profile/activation.js";
import { saveWorkspaceProfile } from "../profile/store.js";
import type { WorkspaceProfile } from "../profile/types.js";
import { SettingsManager } from "../settings/manager.js";
import { PromptComposer } from "../prompt/composer.js";
import { BUILTIN_AGENT_PRESETS } from "../preset/index.js";
import { BUILTIN_TOOLS } from "../tool-system/builtin/index.js";
import {
  buildPromptComposerConfig,
  resolveRunProfileState,
  type RunPromptComposerConfigInput,
} from "./run-setup.js";

let root: string;
let cwd: string;
let previousCodeShellHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cs-run-setup-"));
  cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  previousCodeShellHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(root, "home");
});

afterEach(() => {
  if (previousCodeShellHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousCodeShellHome;
  rmSync(root, { recursive: true, force: true });
});

function workspaceProfile(overrides: Partial<WorkspaceProfile> = {}): WorkspaceProfile {
  return {
    name: "researcher",
    label: "Researcher",
    basePreset: "general",
    plugins: [],
    skills: [],
    mcp: [],
    agents: [],
    exclusiveCapabilities: false,
    portableMemory: false,
    ...overrides,
  };
}

function composerInput(
  overrides: Partial<RunPromptComposerConfigInput> = {},
): RunPromptComposerConfigInput {
  const settings = new SettingsManager(cwd, "isolated");
  return {
    cwd,
    model: "test-model",
    preset: undefined,
    customSystemPrompt: undefined,
    appendSystemPrompt: undefined,
    responseLanguage: undefined,
    userProfile: undefined,
    workspaceProfile: undefined,
    profileMemoryDir: undefined,
    instructionCompatFileNames: ["CLAUDE.md", "AGENTS.md"],
    instructionBoundaryFinder: () => cwd,
    disabledSkills: [],
    disabledPlugins: [],
    skillAllowlist: undefined,
    memoriesMaxAgeDays: undefined,
    goalToolState: { hasGoal: false },
    capabilityPromptSections: {},
    dynamicContextProviders: [],
    getSettingsManager: () => settings,
    toolCatalog: [],
    ...overrides,
  };
}

describe("resolveRunProfileState", () => {
  test("throws when a session-pinned workspace profile is unavailable", () => {
    expect(() =>
      resolveRunProfileState({
        sessionWorkspaceProfile: "missing-profile",
        cwd,
        settings: new SettingsManager(cwd, "isolated"),
      }),
    ).toThrow('Workspace profile "missing-profile" is unavailable');
  });

  test("returns undefined overrides when the session has no pinned profile", () => {
    const settings = new SettingsManager(cwd, "project");
    saveWorkspaceProfile(workspaceProfile());
    activateWorkspaceProfile(settings, "researcher", cwd);
    const state = resolveRunProfileState({
      sessionWorkspaceProfile: undefined,
      cwd,
      settings,
    });

    expect(state.workspaceProfile?.name).toBe("researcher");
    expect(state.sessionProfileOverrides).toBeUndefined();
    expect(state.profileMemoryDir).toBeUndefined();
  });

  test("a named exclusive profile hides installed skills it did not select", () => {
    for (const name of ["chosen", "other"]) {
      const dir = join(cwd, ".code-shell", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        "---\nname: " + name + "\ndescription: fixture\n---\nbody\n",
      );
    }
    saveWorkspaceProfile(workspaceProfile({ exclusiveCapabilities: true, skills: ["chosen"] }));
    const state = resolveRunProfileState({
      cwd,
      settings: new SettingsManager(cwd, "project"),
      sessionWorkspaceProfile: "researcher",
    });
    expect(state.sessionProfileOverrides?.skills).toMatchObject({ chosen: "on", other: "off" });
  });
  test("resolves the portable profile memory root once for the run", () => {
    const settings = new SettingsManager(cwd, "project");
    saveWorkspaceProfile(workspaceProfile({ portableMemory: true }));
    activateWorkspaceProfile(settings, "researcher", cwd);

    const state = resolveRunProfileState({
      sessionWorkspaceProfile: undefined,
      cwd,
      settings,
    });

    expect(state.profileMemoryDir).toBe(
      join(process.env.CODE_SHELL_HOME!, "profiles", "researcher"),
    );
  });
});

describe("buildPromptComposerConfig", () => {
  test("passes frozen eligible names separately from eager tool declarations", async () => {
    const behaviorToolNames = Object.freeze(["ToolSearch", "browser_navigate"]);
    const config = buildPromptComposerConfig(
      composerInput({
        preset: BUILTIN_AGENT_PRESETS.general,
        behaviorToolNames,
        toolCatalog: BUILTIN_TOOLS,
      }),
    );
    expect(config.behaviorToolNames).toEqual(behaviorToolNames);
    const eager = [{ name: "ToolSearch", description: "Discover", inputSchema: {} }];
    const prompt = await new PromptComposer(config).buildSystemPrompt(eager);
    expect(prompt).toContain("## Browser automation");
    expect(prompt).toContain("\nToolSearch\n");
    expect(prompt).not.toContain("\nToolSearch, browser_navigate");
    const noBehavior = buildPromptComposerConfig(
      composerInput({
        preset: BUILTIN_AGENT_PRESETS.general,
        behaviorToolNames: [],
        toolCatalog: BUILTIN_TOOLS,
      }),
    );
    expect(noBehavior.behaviorToolNames).toEqual([]);
    expect(await new PromptComposer(noBehavior).buildSystemPrompt(eager)).not.toContain(
      "## Browser automation",
    );
  });

  test("passes the resolved discovery mode into the run's actual system guidance", async () => {
    const tools = [{ name: "ToolSearch", description: "Discover", inputSchema: {} }];
    const nativeConfig = buildPromptComposerConfig(
      composerInput({ toolDiscovery: "tool-reference" }),
    );
    expect(nativeConfig.toolDiscovery).toBe("tool-reference");
    const nativePrompt = await new PromptComposer(nativeConfig).buildSystemPrompt(tools);
    expect(nativePrompt).toContain(
      "Call tools loaded through native references by their exact names.",
    );
    expect(nativePrompt).not.toContain("Then use CallTool");
    const portableConfig = buildPromptComposerConfig(composerInput({ toolDiscovery: "call-tool" }));
    expect(portableConfig.toolDiscovery).toBe("call-tool");
    const portablePrompt = await new PromptComposer(portableConfig).buildSystemPrompt(tools);
    expect(portablePrompt).toContain("Then use CallTool");
    const legacyConfig = buildPromptComposerConfig(composerInput());
    expect(legacyConfig.toolDiscovery).toBeUndefined();
    expect(await new PromptComposer(legacyConfig).buildSystemPrompt(tools)).toBe(portablePrompt);
  });

  test("maps portable profile instruction and memory directory", () => {
    const config = buildPromptComposerConfig(
      composerInput({
        workspaceProfile: workspaceProfile({
          mainInstruction: "Coordinate the research in three stages.",
          portableMemory: true,
        }),
        profileMemoryDir: join(process.env.CODE_SHELL_HOME!, "profiles", "researcher"),
      }),
    );

    expect(config.profileMainInstruction).toBe("Coordinate the research in three stages.");
    expect(config.profileMemoryDir).toBe(
      join(process.env.CODE_SHELL_HOME!, "profiles", "researcher"),
    );
  });

  test("leaves profile fields undefined without a workspace profile", () => {
    const config = buildPromptComposerConfig(composerInput());

    expect(config.profileMainInstruction).toBeUndefined();
    expect(config.profileMemoryDir).toBeUndefined();
  });

  test("does not mount profile memory when portableMemory is false", () => {
    const config = buildPromptComposerConfig(
      composerInput({
        workspaceProfile: workspaceProfile({
          mainInstruction: "Keep the instruction active.",
          portableMemory: false,
        }),
      }),
    );

    expect(config.profileMainInstruction).toBe("Keep the instruction active.");
    expect(config.profileMemoryDir).toBeUndefined();
  });

  test("passes explicit composer inputs through and resolves source settings lazily", () => {
    let settingsReads = 0;
    const boundaryFinder = () => root;
    const input = composerInput({
      customSystemPrompt: "custom",
      appendSystemPrompt: "append",
      responseLanguage: "Chinese",
      userProfile: "Ada",
      instructionCompatFileNames: ["CLAUDE.md"],
      instructionBoundaryFinder: boundaryFinder,
      disabledSkills: ["legacy-skill"],
      disabledPlugins: ["legacy-plugin"],
      skillAllowlist: ["approved-skill"],
      skillListing: {
        maxContextTokens: 64_000,
        task: "current task",
        recentSkills: ["approved-skill"],
      },
      memoriesMaxAgeDays: 30,
      memoryCurrentProjectOnly: true,
      goalToolState: { hasGoal: true },
      capabilityPromptSections: { extra: "section" },
      getSettingsManager: () => {
        settingsReads += 1;
        return new SettingsManager(cwd, "isolated");
      },
    });

    const config = buildPromptComposerConfig(input);

    expect(config).toMatchObject({
      cwd,
      model: "test-model",
      customSystemPrompt: "custom",
      appendSystemPrompt: "append",
      responseLanguage: "Chinese",
      userProfile: "Ada",
      disabledSkills: ["legacy-skill"],
      disabledPlugins: ["legacy-plugin"],
      skillAllowlist: ["approved-skill"],
      memoriesMaxAgeDays: 30,
      memoryCurrentProjectOnly: true,
      goalToolState: { hasGoal: true },
      capabilityPromptSections: { extra: "section" },
    });
    expect(config.skillListing).toEqual(input.skillListing);
    expect(config.instructionOptions).toEqual({
      compatFileNames: ["CLAUDE.md"],
      boundaryFinder,
    });
    expect(settingsReads).toBe(0);
    expect(config.sourcesContextProvider?.()).toBe("");
    expect(settingsReads).toBe(1);
  });
});
