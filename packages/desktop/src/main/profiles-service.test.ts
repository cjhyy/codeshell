import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fsPromises from "node:fs/promises";
import { saveWorkspaceProfile, readWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import {
  activateProfile,
  clearProfileImportReviewsForTests,
  deleteProfile,
  deactivateProfile,
  exportProfileDefinition,
  exportProfileRepo,
  forceDeleteProfile,
  importReviewedProfileDefinition,
  installCatalogProfile,
  installProfileRequirements,
  listProfileCatalog,
  listProfiles,
  MAX_PROFILE_DEFINITION_IMPORT_BYTES,
  previewProfileDefinitionImport,
  previewProfileDeletion,
  previewProfileRequirements,
  saveProfile,
  setSessionWorkspaceProfile,
} from "./profiles-service.js";
import { SessionManager, SettingsManager } from "@cjhyy/code-shell-core";
import { lockSync } from "../../../core/src/utils/lockfile.js";
import {
  ALL_SAFE,
  probeStagedWriter,
  stagedPath,
} from "../../../../tests/helpers/staged-file-faults.js";

let home: string;
let cwd: string;
let prevHome: string | undefined;
const externalRoots: string[] = [];

function seedRepoTeamCatalog(): void {
  const repoDir = join(home, "human-repos", "owner-repo");
  mkdirSync(join(repoDir, "humans", "seedance"), { recursive: true });
  mkdirSync(join(repoDir, "humans", "developer"), { recursive: true });
  writeFileSync(
    join(home, "human-repos.json"),
    JSON.stringify({ repos: [{ repo: "owner/repo", addedAt: 1 }] }),
  );
  writeFileSync(
    join(repoDir, "humans.json"),
    JSON.stringify({
      name: "repo",
      humans: [{ name: "seedance" }, { name: "developer" }],
      teams: [
        {
          id: "repo-pair",
          name: "Repo Pair",
          members: ["seedance", "developer"],
          lead: "seedance",
        },
      ],
    }),
  );
  for (const name of ["seedance", "developer"]) {
    writeFileSync(
      join(repoDir, "humans", name, "profile.json"),
      JSON.stringify({
        name,
        label: name,
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        portableMemory: false,
      }),
    );
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cs-desk-profiles-"));
  cwd = join(home, "ws");
  mkdirSync(cwd, { recursive: true });
  prevHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  clearProfileImportReviewsForTests();
  saveWorkspaceProfile({
    name: "seedance",
    label: "Seedance",
    basePreset: "general",
    plugins: [],
    skills: [],
    mcp: [],
    agents: [],
    portableMemory: false,
  });
});

afterEach(() => {
  clearProfileImportReviewsForTests();
  if (prevHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  for (const root of externalRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("desktop profiles service", () => {
  test("a reviewed import belongs to its document through the actual publication", () => {
    const path = join(home, "picked.json");
    writeFileSync(path, JSON.stringify({ ...readWorkspaceProfile("seedance"), name: "reviewed" }));
    const { reviewToken } = previewProfileDefinitionImport(path, "original");
    expect(() =>
      importReviewedProfileDefinition({ reviewToken }, undefined, undefined, "other"),
    ).toThrow(/review expired/);
    expect(() =>
      importReviewedProfileDefinition(
        { reviewToken },
        undefined,
        () => {
          throw Error("revoked");
        },
        "original",
      ),
    ).toThrow(/revoked/);
    expect(readWorkspaceProfile("reviewed")).toBeUndefined();
    expect(
      importReviewedProfileDefinition({ reviewToken }, undefined, undefined, "original"),
    ).toMatchObject({ ok: true });
    expect(() =>
      importReviewedProfileDefinition({ reviewToken }, undefined, undefined, "original"),
    ).toThrow(/review expired/);
  });
  test("lists library profiles with active mark for a cwd", () => {
    activateProfile(cwd, "seedance");
    const profiles = listProfiles(cwd);
    expect(profiles).toEqual([
      {
        name: "seedance",
        label: "Seedance",
        description: undefined,
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        mainInstruction: undefined,
        active: true,
        portableMemory: false,
        // Union is the default: a digital human guarantees its own capabilities
        // without switching off whatever the user enabled by hand.
        exclusiveCapabilities: false,
        version: undefined,
      },
    ]);
  });

  test("lists the library without a selected workspace", () => {
    expect(listProfiles()[0]).toMatchObject({ name: "seedance", active: false });
  });

  test("revoked activation, session rebinding, and cascade cannot change durable references", async () => {
    const revoked = () => {
      throw Error("revoked");
    };
    const sessions = new SessionManager();
    sessions.create(cwd, "model", "provider", "profile-lease");
    expect(() => activateProfile(cwd, "seedance", revoked)).toThrow(/revoked/);
    expect(listProfiles(cwd)[0]?.active).toBe(false);
    expect(() => setSessionWorkspaceProfile("profile-lease", "seedance", revoked)).toThrow(
      /revoked/,
    );
    expect(sessions.readSessionWorkspaceProfile("profile-lease")).toBeUndefined();
    setSessionWorkspaceProfile("profile-lease", "seedance");
    await expect(forceDeleteProfile("seedance", { cwd }, revoked)).rejects.toThrow(/revoked/);
    expect(sessions.readSessionWorkspaceProfile("profile-lease")).toBe("seedance");
    expect(readWorkspaceProfile("seedance")?.name).toBe("seedance");
  });

  test("switches an existing Session digital human and tolerates a planned Session", () => {
    const sessions = new SessionManager();
    sessions.create(cwd, "test-model", "test-provider", "switchable-session");

    expect(setSessionWorkspaceProfile("switchable-session", "seedance")).toEqual({
      persisted: true,
    });
    expect(sessions.readSessionState("switchable-session")?.workspaceProfile).toBe("seedance");
    expect(setSessionWorkspaceProfile("planned-ui-session", "seedance")).toEqual({
      persisted: false,
    });
    expect(() => setSessionWorkspaceProfile("switchable-session", "missing-profile")).toThrow(
      /does not exist/,
    );
  });

  test("the bundled catalog ships empty", () => {
    // The 8 hardcoded starters were removed: they carried no capability
    // difference (plugins/skills/mcp/agents all empty) and fabricated usage
    // counts. The read model stays so a remote catalog can fill it later.
    expect(listProfileCatalog()).toEqual([]);
  });

  test("a damaged local profile does not hide unrelated catalog entries", () => {
    seedRepoTeamCatalog();
    const path = join(home, "profiles", "seedance", "profile.json");
    writeFileSync(path, "{");
    expect(listProfileCatalog().find((entry) => entry.name === "developer")?.installed).toBe(false);
    expect(() => installCatalogProfile("seedance")).toThrow(/already exists/);
    expect(readFileSync(path, "utf8")).toBe("{");
    installCatalogProfile("developer");
    expect(listProfileCatalog().find((entry) => entry.name === "developer")?.installed).toBe(true);
  });

  test("installing an unknown catalog entry fails loudly", () => {
    expect(() => installCatalogProfile("product-researcher")).toThrow(/Unknown digital human/);
    expect(listProfiles().some((entry) => entry.name === "product-researcher")).toBe(false);
  });

  test("creates and updates a digital human with assigned skills", () => {
    saveProfile({
      name: "research-lead",
      label: "研究负责人",
      description: "负责研究与交付",
      basePreset: "harness-min",
      plugins: [],
      skills: ["web-search", "spreadsheets:analysis"],
      mcp: [],
      agents: [],
      mainInstruction: "先核对来源，再综合结论。",
      portableMemory: true,
      version: "1.0.0",
    });

    expect(listProfiles().find((profile) => profile.name === "research-lead")).toMatchObject({
      label: "研究负责人",
      basePreset: "general",
      skills: ["web-search", "spreadsheets:analysis"],
      mainInstruction: "先核对来源，再综合结论。",
      portableMemory: true,
    });

    saveProfile({
      name: "research-lead",
      label: "首席研究员",
      basePreset: "general",
      plugins: [],
      skills: ["web-search"],
      mcp: [],
      agents: [],
      mainInstruction: "只使用可追溯来源。",
      portableMemory: false,
      version: "1.0.1",
    });

    expect(listProfiles().find((profile) => profile.name === "research-lead")).toMatchObject({
      label: "首席研究员",
      skills: ["web-search"],
      mainInstruction: "只使用可追溯来源。",
      portableMemory: false,
      version: "1.0.1",
    });
  });

  test("refreshes the active project's capability snapshot when its profile is edited", () => {
    activateProfile(cwd, "seedance");
    saveProfile(
      {
        name: "seedance",
        label: "Seedance",
        basePreset: "harness-min",
        plugins: [],
        skills: ["newly-configured-skill"],
        mcp: [],
        agents: [],
        portableMemory: false,
      },
      cwd,
    );

    const project = new SettingsManager(cwd, "full").getForScope("project", cwd);
    expect(project.profile).toMatchObject({
      active: "seedance",
      overrides: { skills: { "newly-configured-skill": "on" } },
    });
  });

  test("returns dependency sources to the editor and verifies named Skill installation", async () => {
    saveProfile({
      name: "video-director",
      label: "短片导演",
      basePreset: "general",
      requires: {
        skills: [
          {
            source: "github",
            repo: "heygen-com/hyperframes",
            skills: ["hyperframes", "media-use"],
            scope: "project",
            fullDepth: false,
          },
        ],
        tools: [],
      },
      plugins: [],
      skills: ["hyperframes", "media-use"],
      mcp: [],
      agents: [],
      portableMemory: true,
    });

    expect(listProfiles().find((profile) => profile.name === "video-director")?.requires).toEqual({
      skills: [
        {
          source: "github",
          repo: "heygen-com/hyperframes",
          skills: ["hyperframes", "media-use"],
          scope: "project",
          fullDepth: false,
        },
      ],
      tools: [],
    });
    const review = await previewProfileRequirements("video-director", cwd);
    expect(review.needsInstall).toBe(true);

    const writeInstalledSkills = async () => {
      for (const name of ["hyperframes", "media-use"]) {
        const dir = join(cwd, ".agents", "skills", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n# ${name}\n`,
        );
      }
      return { ok: true as const, stdout: "installed" };
    };
    expect(
      await installProfileRequirements(
        "video-director",
        cwd,
        review.revision,
        writeInstalledSkills,
      ),
    ).toEqual({
      ok: true,
      errors: [],
    });
    expect((await previewProfileRequirements("video-director", cwd)).needsInstall).toBe(false);
  });

  test.each(["source", "project", "missing approval"])(
    "a changed dependency review cannot invoke the installer (%s)",
    async (change) => {
      const define = (repo: string) =>
        saveWorkspaceProfile({
          ...readWorkspaceProfile("seedance")!,
          requires: {
            skills: [{ source: "github", repo, skills: ["draw"], scope: "project" }],
            tools: [],
          },
        });
      define("author/skills");
      const preview = await previewProfileRequirements("seedance", cwd);
      expect(preview.willRun.join(" ")).toContain("author/skills");
      if (change === "source") define("different/skills");
      const other = join(home, "other-project");
      mkdirSync(other);
      const calls: string[][] = [];
      const runner = async (_file: string, args: string[]) => {
        calls.push([...args]);
        return { ok: true as const, stdout: "" };
      };
      const attempt = installProfileRequirements(
        "seedance",
        change === "project" ? other : cwd,
        change === "missing approval" ? "" : preview.revision,
        runner,
      );
      await expect(attempt).rejects.toThrow(/review/i);
      expect(calls).toEqual([]);
    },
  );

  test("does not report success when an installer exits zero without visible project Skills", async () => {
    saveProfile({
      name: "video-director",
      label: "短片导演",
      basePreset: "general",
      requires: {
        skills: [
          {
            source: "github",
            repo: "heygen-com/hyperframes",
            skills: ["hyperframes"],
            scope: "project",
            fullDepth: false,
          },
        ],
        tools: [],
      },
      plugins: [],
      skills: ["hyperframes"],
      mcp: [],
      agents: [],
      portableMemory: false,
    });

    const noOpInstaller = async () => ({ ok: true as const, stdout: "done" });
    const review = await previewProfileRequirements("video-director", cwd);
    const result = await installProfileRequirements(
      "video-director",
      cwd,
      review.revision,
      noOpInstaller,
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("仍未发现项目 Skill：hyperframes");
  });

  test("previews a validated definition without mutating, then commits the reviewed snapshot", () => {
    const filePath = join(home, "researcher.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        name: "researcher",
        label: "Researcher",
        description: "Checks sources",
        basePreset: "harness-min",
        plugins: ["browser"],
        skills: ["web-search", "documents"],
        mcp: ["linear"],
        agents: ["critic"],
        portableMemory: true,
        version: "1.2.0",
        ignored: "schema strips unknown keys",
      }),
    );

    const preview = previewProfileDefinitionImport(filePath);
    expect(preview).toMatchObject({
      sourceFileName: "researcher.json",
      name: "researcher",
      label: "Researcher",
      description: "Checks sources",
      basePreset: "harness-min",
      portableMemory: true,
      version: "1.2.0",
      capabilityCounts: { plugins: 1, skills: 2, mcp: 1, agents: 1, total: 5 },
      alreadyExists: false,
    });
    expect(listProfiles().some((profile) => profile.name === "researcher")).toBe(false);

    writeFileSync(
      filePath,
      JSON.stringify({
        name: "researcher",
        label: "Changed after review",
        basePreset: "general",
      }),
    );
    expect(importReviewedProfileDefinition({ reviewToken: preview.reviewToken })).toEqual({
      ok: true,
      name: "researcher",
      label: "Researcher",
    });
    expect(listProfiles().find((profile) => profile.name === "researcher")).toMatchObject({
      label: "Researcher",
      plugins: ["browser"],
      skills: ["web-search", "documents"],
      mcp: ["linear"],
      agents: ["critic"],
      portableMemory: true,
      basePreset: "general",
    });
    expect(() => importReviewedProfileDefinition({ reviewToken: preview.reviewToken })).toThrow(
      /review expired/,
    );
  });

  test("rejects non-regular, oversized, and invalid definition imports before mutation", () => {
    const directory = join(home, "definition-directory");
    mkdirSync(directory);
    expect(() => previewProfileDefinitionImport(directory)).toThrow(/regular file/);

    const oversized = join(home, "oversized.json");
    writeFileSync(oversized, " ".repeat(MAX_PROFILE_DEFINITION_IMPORT_BYTES + 1));
    expect(() => previewProfileDefinitionImport(oversized)).toThrow(/exceeds/);

    const invalid = join(home, "invalid.json");
    writeFileSync(invalid, JSON.stringify({ name: "INVALID NAME", label: "Invalid" }));
    expect(() => previewProfileDefinitionImport(invalid)).toThrow(/Invalid digital-human/);

    if (process.platform !== "win32") {
      const valid = join(home, "valid.json");
      const link = join(home, "linked.json");
      writeFileSync(
        valid,
        JSON.stringify({ name: "linked", label: "Linked", basePreset: "general" }),
      );
      symlinkSync(valid, link, "file");
      expect(() => previewProfileDefinitionImport(link)).toThrow(/regular file/);
    }

    expect(listProfiles()).toHaveLength(1);
    expect(listProfiles()[0]?.name).toBe("seedance");
  });

  test("requires explicit overwrite confirmation for a same-name import", () => {
    const filePath = join(home, "seedance-import.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        name: "seedance",
        label: "Seedance Updated",
        basePreset: "general",
        portableMemory: true,
      }),
    );
    const preview = previewProfileDefinitionImport(filePath);
    expect(preview.alreadyExists).toBe(true);
    expect(importReviewedProfileDefinition({ reviewToken: preview.reviewToken })).toEqual({
      ok: false,
      alreadyExists: true,
      name: "seedance",
      label: "Seedance Updated",
    });
    expect(listProfiles()[0]?.label).toBe("Seedance");

    expect(
      importReviewedProfileDefinition({
        reviewToken: preview.reviewToken,
        overwrite: true,
      }),
    ).toEqual({ ok: true, name: "seedance", label: "Seedance Updated" });
    expect(listProfiles()[0]).toMatchObject({
      label: "Seedance Updated",
      portableMemory: true,
    });
  });

  test("refreshes the active project capability snapshot after an imported overwrite", () => {
    activateProfile(cwd, "seedance");
    const filePath = join(home, "seedance-capabilities.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        name: "seedance",
        label: "Seedance",
        basePreset: "general",
        skills: ["imported-skill"],
      }),
    );
    const preview = previewProfileDefinitionImport(filePath);

    expect(
      importReviewedProfileDefinition({ reviewToken: preview.reviewToken, overwrite: true }, cwd),
    ).toMatchObject({ ok: true, name: "seedance" });

    const project = new SettingsManager(cwd, "full").getForScope("project", cwd);
    expect(project.profile).toMatchObject({
      active: "seedance",
      overrides: { skills: { "imported-skill": "on" } },
    });
  });

  test("keeps all active reviews committable when the bounded cache is exactly full", () => {
    const previews = Array.from({ length: 16 }, (_, index) => {
      const name = `review-${index}`;
      const filePath = join(home, `${name}.json`);
      writeFileSync(
        filePath,
        JSON.stringify({ name, label: `Review ${index}`, basePreset: "general" }),
      );
      return previewProfileDefinitionImport(filePath);
    });

    expect(
      importReviewedProfileDefinition({ reviewToken: previews[0]!.reviewToken }),
    ).toMatchObject({
      ok: true,
      name: "review-0",
    });
  });

  test("atomically exports definition JSON without portable-memory content", () => {
    saveProfile({
      name: "seedance",
      label: "Seedance",
      basePreset: "general",
      plugins: ["browser"],
      skills: ["video-editing"],
      mcp: [],
      agents: [],
      portableMemory: true,
    });
    const memoryDir = join(home, "profiles", "seedance", "memory", "user");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "private-note.md"), "DO-NOT-EXPORT-ME");

    const outputDir = join(home, "exports");
    mkdirSync(outputDir);
    const output = join(outputDir, "seedance.codeshell-profile.json");
    writeFileSync(output, "old content");

    expect(exportProfileDefinition("seedance", output)).toEqual({
      canceled: false,
      fileName: "seedance.codeshell-profile.json",
      name: "seedance",
      label: "Seedance",
    });
    const text = readFileSync(output, "utf-8");
    const definition = JSON.parse(text);
    expect(definition).toMatchObject({
      name: "seedance",
      label: "Seedance",
      skills: ["video-editing"],
      portableMemory: true,
    });
    expect(text).not.toContain("DO-NOT-EXPORT-ME");
    expect(definition.memory).toBeUndefined();
    expect(readdirSync(outputDir)).toEqual(["seedance.codeshell-profile.json"]);
  });

  test("refuses to export through a symlink destination", () => {
    if (process.platform === "win32") return;
    const outputDir = join(home, "exports");
    mkdirSync(outputDir);
    const outside = join(home, "outside.json");
    const output = join(outputDir, "seedance.json");
    writeFileSync(outside, "outside");
    symlinkSync(outside, output, "file");

    expect(() => exportProfileDefinition("seedance", output)).toThrow(/regular file/);
    expect(readFileSync(outside, "utf-8")).toBe("outside");
  });

  test("exports a publishable repo layout without portable-memory content", () => {
    const outputDir = join(home, "repo-export");
    mkdirSync(outputDir);
    mkdirSync(join(home, "profiles", "seedance", "memory"), { recursive: true });
    writeFileSync(join(home, "profiles", "seedance", "memory", "private.md"), "DO-NOT-EXPORT");

    const result = exportProfileRepo(["seedance"], outputDir);
    expect(result.ok).toBe(true);
    const manifest = JSON.parse(readFileSync(join(outputDir, "humans.json"), "utf-8"));
    expect(manifest.humans).toEqual([
      expect.objectContaining({ name: "seedance", path: "./humans/seedance" }),
    ]);
    const definition = readFileSync(join(outputDir, "humans", "seedance", "profile.json"), "utf-8");
    expect(definition).not.toContain("DO-NOT-EXPORT");
    const readme = readFileSync(join(outputDir, "README.md"), "utf-8");
    expect(readme).toContain("数字人仓库");
    expect(readme).not.toContain("Preset");
  });

  test("refuses to export a repo through a symlinked profile artifact", () => {
    if (process.platform === "win32") return;
    const outputDir = join(home, "repo-export-link");
    const profileDir = join(outputDir, "humans", "seedance");
    mkdirSync(profileDir, { recursive: true });
    const outside = join(home, "outside-profile.json");
    writeFileSync(outside, "outside");
    symlinkSync(outside, join(profileDir, "profile.json"), "file");

    expect(() => exportProfileRepo(["seedance"], outputDir)).toThrow(/regular file/);
    expect(readFileSync(outside, "utf-8")).toBe("outside");
  });

  test("activate writes the subtree; deactivate removes it", () => {
    activateProfile(cwd, "seedance");
    const raw = () => JSON.parse(readFileSync(join(cwd, ".code-shell", "settings.json"), "utf-8"));
    expect(raw().profile.active).toBe("seedance");
    deactivateProfile(cwd);
    expect(raw().profile).toBeUndefined();
    expect(listProfiles(cwd)[0]?.active).toBe(false);
  });

  test("requires an explicit active-default clear before deleting a profile", () => {
    activateProfile(cwd, "seedance");
    expect(() => deleteProfile("seedance", { cwd })).toThrow(/active project default/);
    expect(listProfiles(cwd)[0]).toMatchObject({ name: "seedance", active: true });

    deleteProfile("seedance", { cwd, clearActiveProject: true });
    expect(listProfiles(cwd)).toEqual([]);
    const raw = JSON.parse(readFileSync(join(cwd, ".code-shell", "settings.json"), "utf-8"));
    expect(raw.profile).toBeUndefined();
  });

  test("rejects deletion while a team still references the profile", async () => {
    saveWorkspaceProfile({
      name: "developer",
      label: "Developer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const { saveDigitalHumanTeam } = await import("./digital-human-team-service.js");
    saveDigitalHumanTeam({
      id: "delivery",
      name: "Delivery",
      members: ["seedance", "developer"],
      mode: "divide",
    });

    expect(() => deleteProfile("seedance", { cwd })).toThrow(/Delivery/);
    expect(listProfiles().some((profile) => profile.name === "seedance")).toBe(true);
  });

  test("rejects deletion while a durable Session is still bound to the profile", () => {
    const sessionDir = join(home, "sessions", "session-pinned");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({ workspaceProfile: "seedance" }));

    expect(() => deleteProfile("seedance", { cwd })).toThrow(/session-pinned/);
    expect(listProfiles().some((profile) => profile.name === "seedance")).toBe(true);
  });

  test("previewProfileDeletion reports blockers before the confirm dialog", async () => {
    const sessionDir = join(home, "sessions", "session-pinned");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({ workspaceProfile: "seedance" }));
    saveWorkspaceProfile({
      name: "developer",
      label: "Developer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const { saveDigitalHumanTeam } = await import("./digital-human-team-service.js");
    saveDigitalHumanTeam({
      id: "delivery",
      name: "Delivery",
      members: ["seedance", "developer"],
      mode: "divide",
    });

    const preview = await previewProfileDeletion("seedance", cwd);
    // The user must learn WHY it cannot be deleted before confirming, not from
    // a raw backend error afterwards.
    expect(preview.canDelete).toBe(false);
    expect(preview.blockingSessions.map((s) => s.id)).toEqual(["session-pinned"]);
    expect(preview.blockingTeams).toEqual(["Delivery"]);
  });

  test("an empty profile name unbinds the Session's digital human", () => {
    const sessionDir = join(home, "sessions", "session-bound");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ sessionId: "session-bound", workspaceProfile: "seedance" }),
    );

    // Binding used to be one-way: you could swap digital humans but never get
    // back to the plain project default.
    expect(setSessionWorkspaceProfile("session-bound", "").persisted).toBe(true);
    const after = JSON.parse(readFileSync(join(sessionDir, "state.json"), "utf-8")) as {
      workspaceProfile?: string;
    };
    expect(after.workspaceProfile).toBeUndefined();
  });

  test("an unknown profile name is still rejected", () => {
    const sessionDir = join(home, "sessions", "session-guard");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ sessionId: "session-guard", workspaceProfile: "seedance" }),
    );
    expect(() => setSessionWorkspaceProfile("session-guard", "no-such-human")).toThrow(
      /does not exist/,
    );
  });

  test("an archived Session does not block deletion", async () => {
    const sessionDir = join(home, "sessions", "session-archived");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ workspaceProfile: "seedance", archivedAt: 1785137194100 }),
    );

    // Archived means the work is closed; requiring the user to delete closed
    // history just to remove a digital human is disproportionate. A dangling
    // name is already tolerated by resolveActiveWorkspaceProfile.
    expect((await previewProfileDeletion("seedance", cwd)).canDelete).toBe(true);
    deleteProfile("seedance", { cwd });
    expect(listProfiles().some((profile) => profile.name === "seedance")).toBe(false);
  });

  test("blocking Sessions carry a title and workspace, not just an id", async () => {
    const sessionDir = join(home, "sessions", "session-named");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({
        sessionId: "session-named",
        workspaceProfile: "seedance",
        title: "技术方案与配置文件创建",
        cwd: "/repo/alpha",
      }),
    );

    // An opaque id list ("still bound to 3 sessions") is unactionable — the user
    // cannot tell which conversations to unbind.
    const [blocked] = (await previewProfileDeletion("seedance", cwd)).blockingSessions;
    expect(blocked.id).toBe("session-named");
    expect(blocked.title).toBe("技术方案与配置文件创建");
    expect(blocked.workspace).toBe("/repo/alpha");
  });

  test("a Session with no title still reports its id", async () => {
    const sessionDir = join(home, "sessions", "session-bare");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ sessionId: "session-bare", workspaceProfile: "seedance" }),
    );
    const [blocked] = (await previewProfileDeletion("seedance", cwd)).blockingSessions;
    expect(blocked.id).toBe("session-bare");
    expect(blocked.title).toBeUndefined();
  });

  test("previewProfileDeletion clears once nothing references the profile", async () => {
    const preview = await previewProfileDeletion("seedance", cwd);
    expect(preview.canDelete).toBe(true);
    expect(preview.blockingSessions).toEqual([]);
    expect(preview.blockingTeams).toEqual([]);
  });

  test("previewProfileDeletion flags the active project default without blocking", async () => {
    activateProfile(cwd, "seedance");
    const preview = await previewProfileDeletion("seedance", cwd);
    // Being the project default is recoverable (we clear it on delete), so it
    // is a warning, not a blocker.
    expect(preview.isActiveProjectDefault).toBe(true);
    expect(preview.canDelete).toBe(true);
  });

  test("a repo-provided team is catalog data and does not block deleting an installed profile", async () => {
    seedRepoTeamCatalog();
    const teamService = await import("./digital-human-team-service.js");
    expect(teamService.listDigitalHumanTeams()).toEqual([
      expect.objectContaining({
        id: "repo-pair",
        sourceRepo: "owner/repo",
      }),
    ]);

    const preview = await previewProfileDeletion("seedance", cwd);
    expect(preview.blockingTeams).toEqual([]);
    expect(preview.canDelete).toBe(true);
    deleteProfile("seedance", { cwd });
    expect(listProfiles().some((profile) => profile.name === "seedance")).toBe(false);
    // The upstream catalog team remains available and may reinstall its member
    // later; deleting a library copy must not claim it deleted repo content.
    expect(teamService.listDigitalHumanTeams()[0]?.sourceRepo).toBe("owner/repo");
  });

  test("a local override of a repo team still blocks deleting one of its members", async () => {
    seedRepoTeamCatalog();
    saveWorkspaceProfile({
      name: "developer",
      label: "Developer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const teamService = await import("./digital-human-team-service.js");
    teamService.saveDigitalHumanTeam({
      id: "repo-pair",
      name: "My Repo Pair",
      members: ["seedance", "developer"],
      mode: "auto",
      playbook: "Use my local workflow.",
    });
    expect(teamService.listDigitalHumanTeams()[0]).toMatchObject({
      sourceRepo: "owner/repo",
      localOverride: true,
    });

    const preview = await previewProfileDeletion("seedance", cwd);
    expect(preview.blockingTeams).toEqual(["My Repo Pair"]);
    expect(preview.canDelete).toBe(false);
    expect(() => deleteProfile("seedance", { cwd })).toThrow(/My Repo Pair/);
  });

  test("a stale catalog cannot replace a locally edited digital human", () => {
    seedRepoTeamCatalog();
    const path = join(home, "profiles", "seedance", "profile.json");
    const original = readFileSync(path, "utf8");
    expect(() => installCatalogProfile("seedance")).toThrow(/already exists/);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(() =>
      installCatalogProfile("developer", () => {
        saveWorkspaceProfile({ ...readWorkspaceProfile("seedance")!, name: "developer" });
      }),
    ).toThrow();
    expect(readWorkspaceProfile("developer")?.label).toBe("Seedance");
  });

  test("a profile missing from the list due to damage cannot be replaced by a new one", () => {
    const profile = readWorkspaceProfile("seedance")!;
    const path = join(home, "profiles", "seedance", "profile.json");
    const partial = '{"name":"seedance","mainInstruction":"my work"';
    writeFileSync(path, partial);
    expect(listProfiles()).toHaveLength(0);
    expect(() => saveProfile(profile)).toThrow(/Invalid workspace profile/);
    expect(readFileSync(path, "utf8")).toBe(partial);
  });

  test("a damaged teammate stops force deletion before any unbinding", async () => {
    const teams = await import("./digital-human-team-service.js");
    const profile = readWorkspaceProfile("seedance")!;
    for (const name of ["writer", "reader"]) saveWorkspaceProfile({ ...profile, name });
    teams.saveDigitalHumanTeam({
      id: "trio",
      name: "Trio",
      members: ["seedance", "writer", "reader"],
      mode: "auto",
    });
    const sessions = new SessionManager();
    sessions.create(cwd, "model", "provider", "draft");
    setSessionWorkspaceProfile("draft", "seedance");
    writeFileSync(join(home, "profiles", "writer", "profile.json"), "{");
    await expect(forceDeleteProfile("seedance")).rejects.toThrow(/writer/);
    expect(teams.readDigitalHumanTeam("trio")?.members).toHaveLength(3);
    expect(sessions.readSessionWorkspaceProfile("draft")).toBe("seedance");
    expect(readWorkspaceProfile("seedance")).toBeDefined();
  });

  test("a pair edited while unbinding cannot be deleted using its earlier size", async () => {
    const teams = await import("./digital-human-team-service.js");
    const profile = readWorkspaceProfile("seedance")!;
    for (const name of ["writer", "reader"]) saveWorkspaceProfile({ ...profile, name });
    const team = teams.saveDigitalHumanTeam({
      id: "pair",
      name: "Pair",
      members: ["seedance", "writer"],
      mode: "auto",
    });
    const sessions = new SessionManager();
    sessions.create(cwd, "model", "provider", "in-flight");
    setSessionWorkspaceProfile("in-flight", "seedance");
    let edited = false;
    const result = forceDeleteProfile("seedance", {}, () => {
      if (edited) return;
      edited = true;
      teams.saveDigitalHumanTeam({ ...team, members: [...team.members, "reader"] });
    });
    await expect(result).rejects.toThrow(/team.*changed/i);
    expect(teams.readDigitalHumanTeam("pair")?.members).toHaveLength(3);
    expect(readWorkspaceProfile("seedance")).toBeDefined();
  });

  test("a failed team rewrite must never fall back to deleting the team", async () => {
    const teams = await import("./digital-human-team-service.js");
    const profile = readWorkspaceProfile("seedance")!;
    for (const name of ["writer", "reader"]) saveWorkspaceProfile({ ...profile, name });
    teams.saveDigitalHumanTeam({
      id: "trio",
      name: "Trio",
      members: ["seedance", "writer", "reader"],
      mode: "auto",
    });
    let calls = 0;
    await expect(
      forceDeleteProfile("seedance", {}, () => {
        if (++calls === 1) throw new Error("write failed");
      }),
    ).rejects.toThrow(/write failed/);
    expect(teams.readDigitalHumanTeam("trio")?.members).toHaveLength(3);
    expect(readWorkspaceProfile("seedance")).toBeDefined();
  });

  test("force delete unbinds Sessions and drops the profile from teams", async () => {
    const sessionDir = join(home, "sessions", "session-a");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ sessionId: "session-a", workspaceProfile: "seedance", title: "A" }),
    );
    saveWorkspaceProfile({
      name: "developer",
      label: "Developer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    saveWorkspaceProfile({
      name: "reviewer",
      label: "Reviewer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const teamService = await import("./digital-human-team-service.js");
    teamService.saveDigitalHumanTeam({
      id: "trio",
      name: "Trio",
      members: ["seedance", "developer", "reviewer"],
      mode: "divide",
      lead: "seedance",
      workflow: [{ members: ["developer", "reviewer"], task: "Analyze" }],
    });

    const result = await forceDeleteProfile("seedance", { cwd });
    expect(result.unboundSessions).toEqual(["session-a"]);
    expect(result.updatedTeams).toEqual(["Trio"]);
    expect(listProfiles().some((p) => p.name === "seedance")).toBe(false);

    // The Session survives, just without the binding — force delete must not
    // destroy conversations.
    const after = JSON.parse(readFileSync(join(sessionDir, "state.json"), "utf-8")) as {
      workspaceProfile?: string;
      title?: string;
    };
    expect(after.workspaceProfile).toBeUndefined();
    expect(after.title).toBe("A");

    // The team keeps its remaining members and loses the lead it can no longer use.
    const team = teamService.readDigitalHumanTeam("trio");
    expect(team?.members).toEqual(["developer", "reviewer"]);
    expect(team?.lead).toBeUndefined();
    expect(team?.workflow).toBeUndefined();
  });

  test("force delete unbinds over 100 Sessions including archived history", async () => {
    const ids = Array.from({ length: 205 }, (_, i) => `bound-${String(i).padStart(3, "0")}`);
    for (const [index, id] of ids.entries()) {
      const dir = join(home, "sessions", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          sessionId: id,
          workspaceProfile: "seedance",
          title: id,
          ...(index % 2 === 0 ? { archivedAt: 1785137194100 } : {}),
        }),
      );
      writeFileSync(join(dir, "transcript.jsonl"), `original transcript ${id}\n`);
    }
    const unrelated = join(home, "sessions", "unrelated");
    mkdirSync(unrelated, { recursive: true });
    const unrelatedState = JSON.stringify({
      sessionId: "unrelated",
      workspaceProfile: "developer",
    });
    writeFileSync(join(unrelated, "state.json"), unrelatedState);

    const preview = await previewProfileDeletion("seedance");
    expect(preview.blockingSessions).toHaveLength(6);
    expect(preview.forceUnbindCount).toBe(ids.length);
    const deleting = forceDeleteProfile("seedance");
    const first = await Promise.race([
      deleting.then(() => "deleted"),
      new Promise<string>((resolve) => setTimeout(() => resolve("heartbeat"), 0)),
    ]);
    expect(first).toBe("heartbeat");
    const result = await deleting;
    expect(result.unboundSessions.sort()).toEqual(ids);
    expect(listProfiles().some((p) => p.name === "seedance")).toBe(false);
    expect(new SessionManager().findSessionIdsByWorkspaceProfile("seedance", 100)).toEqual([]);
    for (const [index, id] of ids.entries()) {
      const dir = join(home, "sessions", id);
      const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
      expect(state.workspaceProfile).toBeUndefined();
      expect(state.title).toBe(id);
      expect(state.archivedAt).toBe(index % 2 === 0 ? 1785137194100 : undefined);
      expect(readFileSync(join(dir, "transcript.jsonl"), "utf8")).toBe(
        `original transcript ${id}\n`,
      );
    }
    expect(readFileSync(join(unrelated, "state.json"), "utf8")).toBe(unrelatedState);
  });

  test("force delete preserves the definition, team and default when a binding write fails", async () => {
    const manager = new SessionManager();
    manager.create(cwd, "model", "provider", "locked");
    manager.updateSessionState("locked", { workspaceProfile: "seedance", title: "kept" });
    saveWorkspaceProfile({
      name: "developer",
      label: "Developer",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const teamService = await import("./digital-human-team-service.js");
    teamService.saveDigitalHumanTeam({
      id: "locked-pair",
      name: "Locked Pair",
      members: ["seedance", "developer"],
      mode: "divide",
    });
    activateProfile(cwd, "seedance");
    const file = join(home, "sessions", "locked", "state.json");
    const before = readFileSync(file, "utf8");
    const release = lockSync(file, { stale: 10_000, retries: 0, realpath: false });
    try {
      await expect(forceDeleteProfile("seedance", { cwd })).rejects.toThrow(/lock contention/);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(listProfiles(cwd).find((p) => p.name === "seedance")?.active).toBe(true);
      expect(teamService.readDigitalHumanTeam("locked-pair")?.members).toEqual([
        "seedance",
        "developer",
      ]);
    } finally {
      release();
    }
    expect((await forceDeleteProfile("seedance", { cwd })).unboundSessions).toEqual(["locked"]);
    expect(manager.readSessionWorkspaceProfile("locked")).toBeUndefined();
    expect(manager.readSessionState("locked")?.title).toBe("kept");
  });

  for (const change of ["rebound", "new"] as const) {
    test(`force delete preserves the definition after a ${change} binding appears`, async () => {
      const manager = new SessionManager();
      manager.create(cwd, "model", "provider", "existing");
      manager.updateSessionState("existing", { workspaceProfile: "seedance", title: "kept" });
      const iterate = SessionManager.prototype.iterateSessionIdsByWorkspaceProfile;
      let scans = 0;
      const probe = spyOn(
        SessionManager.prototype,
        "iterateSessionIdsByWorkspaceProfile",
      ).mockImplementation(async function* (name, options) {
        const first = ++scans === 1;
        yield* iterate.call(this, name, options);
        // Actual state writes at a deterministic interleaving after the first scan.
        if (first) {
          const id = change === "new" ? "new-session" : "existing";
          if (change === "new") manager.create(cwd, "model", "provider", id);
          manager.updateSessionState(id, { workspaceProfile: "seedance" });
        }
      });
      try {
        await expect(forceDeleteProfile("seedance", { cwd })).rejects.toThrow(/bindings changed/);
        expect(scans).toBe(2);
        expect(listProfiles().some((p) => p.name === "seedance")).toBe(true);
        expect(
          manager.readSessionWorkspaceProfile(change === "new" ? "new-session" : "existing"),
        ).toBe("seedance");
        expect(manager.readSessionState("existing")?.title).toBe("kept");
      } finally {
        probe.mockRestore();
      }
      await forceDeleteProfile("seedance", { cwd });
      expect(listProfiles().some((p) => p.name === "seedance")).toBe(false);
    });
  }

  test("force delete fails closed when a metadata writer replaces state during final scan", async () => {
    const manager = new SessionManager();
    manager.create(cwd, "model", "provider", "replaced");
    manager.updateSessionState("replaced", { workspaceProfile: "seedance" });
    const file = join(home, "sessions", "replaced", "state.json");
    const iterate = SessionManager.prototype.iterateSessionIdsByWorkspaceProfile;
    const open = fsPromises.open;
    let scans = 0;
    let replaced = false;
    const scanProbe = spyOn(
      SessionManager.prototype,
      "iterateSessionIdsByWorkspaceProfile",
    ).mockImplementation(async function* (name, options) {
      const first = ++scans === 1;
      yield* iterate.call(this, name, options);
      if (first) manager.updateSessionState("replaced", { workspaceProfile: "seedance" });
    });
    const openProbe = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      if (scans === 2 && args[0] === file && !replaced) {
        replaced = true;
        // The normal writer atomically renames state.json after the scanner's lstat.
        manager.updateSessionState("replaced", { title: "concurrent metadata" });
      }
      return open(...args);
    });
    try {
      await expect(forceDeleteProfile("seedance")).rejects.toThrow(/state changed/);
      expect(replaced).toBe(true);
      expect(listProfiles().some((p) => p.name === "seedance")).toBe(true);
      expect(manager.readSessionState("replaced")).toMatchObject({
        workspaceProfile: "seedance",
        title: "concurrent metadata",
      });
    } finally {
      openProbe.mockRestore();
      scanProbe.mockRestore();
    }
    await forceDeleteProfile("seedance");
    expect(listProfiles().some((p) => p.name === "seedance")).toBe(false);
  });

  test("force delete removes a team that would drop below two members", async () => {
    saveWorkspaceProfile({
      name: "solo",
      label: "Solo",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const teamService = await import("./digital-human-team-service.js");
    teamService.saveDigitalHumanTeam({
      id: "pair",
      name: "Pair",
      members: ["seedance", "solo"],
      mode: "divide",
    });

    const result = await forceDeleteProfile("seedance", { cwd });
    // A one-member team cannot be saved (schema requires 2..8), so it is removed
    // rather than left in an unparseable state.
    expect(result.removedTeams).toEqual(["Pair"]);
    expect(teamService.readDigitalHumanTeam("pair")).toBeUndefined();
  });

  test("force delete clears the active project default", async () => {
    activateProfile(cwd, "seedance");
    const result = await forceDeleteProfile("seedance", { cwd });
    expect(result.clearedProjectDefault).toBe(true);
    expect(listProfiles(cwd).some((p) => p.name === "seedance")).toBe(false);
  });

  test("refuses to delete through a symlinked profile directory", () => {
    if (process.platform === "win32") return;
    rmSync(join(home, "profiles", "seedance"), { recursive: true, force: true });
    const outside = mkdtempSync(join(tmpdir(), "cs-desk-profile-outside-"));
    externalRoots.push(outside);
    writeFileSync(
      join(outside, "profile.json"),
      JSON.stringify({ name: "seedance", label: "Outside", basePreset: "general" }),
    );
    symlinkSync(outside, join(home, "profiles", "seedance"), "dir");

    expect(() => deleteProfile("seedance", { cwd })).toThrow(/profile directory/);
    expect(JSON.parse(readFileSync(join(outside, "profile.json"), "utf-8"))).toMatchObject({
      label: "Outside",
    });
  });
});

describe("profile export staged writes", () => {
  test("definition and repo exports never delete or publish a temporary file they did not write", async () => {
    const outputDir = join(home, "staged-exports");
    mkdirSync(outputDir);
    const output = join(outputDir, "seedance.codeshell-profile.json");
    writeFileSync(output, "stale");
    let commits = 0;
    const definition = await probeStagedWriter({
      staged: stagedPath(output),
      target: output,
      write: () => {
        writeFileSync(output, "stale");
        return exportProfileDefinition("seedance", output, () => {
          commits++;
        });
      },
      read: () => readFileSync(output, "utf-8"),
    });
    expect(definition).toEqual(ALL_SAFE);
    expect(commits).toBeGreaterThan(0);

    const repoDir = join(home, "staged-repo");
    mkdirSync(repoDir);
    exportProfileRepo(["seedance"], repoDir);
    const artifact = join(repoDir, "humans", "seedance", "profile.json");
    writeFileSync(artifact, "stale");
    const repo = await probeStagedWriter({
      staged: stagedPath(artifact),
      target: artifact,
      write: () => {
        writeFileSync(artifact, "stale");
        return exportProfileRepo(["seedance"], repoDir);
      },
      read: () => readFileSync(artifact, "utf-8"),
    });
    expect(repo).toEqual(ALL_SAFE);
  });
});

test("a stale memory toggle or editor cannot overwrite a newer profile or recreate a deleted one", async () => {
  const { changeProfileLibrary } = await import("./hosted-profile-library.js");
  const [opened] = listProfiles();
  const save = (expected: typeof opened | null) =>
    changeProfileLibrary("profiles/save", {
      input: { target: null, profile: { ...opened!, portableMemory: true }, expected },
      permit: new Int32Array(new SharedArrayBuffer(4)),
    });
  await save(opened!);
  expect(readWorkspaceProfile("seedance")?.portableMemory).toBe(true);
  saveWorkspaceProfile({
    ...opened!,
    mainInstruction: "other window",
    permissionCeiling: "default",
  });
  await expect(save(opened!)).rejects.toThrow(/changed/);
  expect(readWorkspaceProfile("seedance")?.mainInstruction).toBe("other window");
  expect(readWorkspaceProfile("seedance")?.permissionCeiling).toBe("default");
  deleteProfile("seedance");
  await expect(save(opened!)).rejects.toThrow(/changed/);
  expect(readWorkspaceProfile("seedance")).toBeUndefined();
});

test("two create dialogs cannot replace one another's newly saved profile", async () => {
  const { changeProfileLibrary } = await import("./hosted-profile-library.js");
  const save = (label: string) =>
    changeProfileLibrary("profiles/save", {
      input: {
        target: null,
        profile: { ...readWorkspaceProfile("seedance")!, name: "new", label },
        expected: null,
      },
      permit: new Int32Array(new SharedArrayBuffer(4)),
    });
  await save("first");
  await expect(save("second")).rejects.toThrow(/already exists/);
  expect(readWorkspaceProfile("new")?.label).toBe("first");
});
