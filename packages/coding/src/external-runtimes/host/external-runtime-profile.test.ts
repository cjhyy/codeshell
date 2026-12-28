import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SettingsManager } from "@cjhyy/code-shell-core";
import {
  activateWorkspaceProfile,
  computeEffectiveDisabledLists,
  deleteWorkspaceProfile,
  saveWorkspaceProfile,
  workspaceProfileDir,
} from "@cjhyy/code-shell-core/internal";
import {
  bindExternalRuntimeProfile,
  externalRuntimeProfileInstructions,
  readExternalRuntimeProfileOverrides,
} from "./external-runtime-profile.js";

let home: string;
let cwd: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;
let sessions: SessionManager;
let settings: SettingsManager;
const sessionId = "external-live-profile-policy";

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  home = mkdtempSync(join(tmpdir(), "codeshell-live-profile-"));
  process.env.CODE_SHELL_HOME = home;
  // SettingsManager resolves the user layer from HOME, not CODE_SHELL_HOME;
  // without this, saveUserSetting writes into the real ~/.code-shell.
  previousUserHome = process.env.HOME;
  process.env.HOME = home;
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  sessions = new SessionManager();
  sessions.create(cwd, "fixture-model", "fixture", sessionId);
  settings = new SettingsManager(cwd, "full");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  rmSync(home, { recursive: true, force: true });
});

const read = (id = sessionId) =>
  readExternalRuntimeProfileOverrides({ sessionId: id, cwd, projectTrusted: true });

describe("external runtime live Profile overrides", () => {
  test("an unpinned Session retains the project's persisted exclusive capability snapshot", () => {
    saveWorkspaceProfile({
      basePreset: "general",
      name: "reviewer",
      label: "Reviewer",
      skills: ["review"],
      exclusiveCapabilities: true,
    });
    activateWorkspaceProfile(settings, "reviewer", cwd, { skills: ["review", "unrelated"] });
    expect(read()).toBeUndefined();
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).toEqual([
      "unrelated",
    ]);
  });

  test("a pinned empty profile does not inherit the project default's capability switches", () => {
    saveWorkspaceProfile({
      basePreset: "general",
      name: "default-human",
      label: "Default",
      skills: ["global-off"],
    });
    saveWorkspaceProfile({ basePreset: "general", name: "empty-human", label: "Empty" });
    settings.saveUserSetting("disabledSkills", ["global-off"]);
    activateWorkspaceProfile(settings, "default-human", cwd);
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).toEqual([]);
    sessions.updateSessionState(sessionId, { workspaceProfile: "empty-human" });
    expect(read()).toEqual({});
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).toEqual([
      "global-off",
    ]);
  });

  test("Session pins stay isolated while project and local overrides keep their precedence", () => {
    saveWorkspaceProfile({
      basePreset: "general",
      name: "first-human",
      label: "First",
      skills: ["review"],
    });
    saveWorkspaceProfile({
      basePreset: "general",
      name: "second-human",
      label: "Second",
      plugins: ["research"],
    });
    sessions.updateSessionState(sessionId, { workspaceProfile: "first-human" });
    sessions.create(cwd, "fixture-model", "fixture", "other-session");
    sessions.updateSessionState("other-session", { workspaceProfile: "second-human" });
    expect(read()).toEqual({ skills: { review: "on" } });
    expect(read("other-session")).toEqual({ plugins: { research: "on" } });
    settings.saveProjectSetting("capabilityOverrides", { skills: { review: "off" } }, cwd);
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).toContain("review");
    settings.saveLocalSetting("capabilityOverrides", { skills: { review: "on" } }, cwd);
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).not.toContain(
      "review",
    );
  });

  test("a missing selected default or Session profile fails closed", () => {
    saveWorkspaceProfile({ basePreset: "general", name: "selected-human", label: "Selected" });
    activateWorkspaceProfile(settings, "selected-human", cwd);
    deleteWorkspaceProfile("selected-human");
    expect(read).toThrow(/unavailable/);
    sessions.updateSessionState(sessionId, { workspaceProfile: "missing-human" });
    expect(read).toThrow(/unavailable/);
    expect(() => read("missing-session")).toThrow(/unavailable/);
  });

  test("a worktree run can read the pin stored on its canonical main-root Session", () => {
    const worktree = join(home, "worktree");
    mkdirSync(worktree);
    saveWorkspaceProfile({
      basePreset: "general",
      name: "reviewer",
      label: "Reviewer",
      skills: ["review"],
    });
    sessions.updateSessionState(sessionId, { workspaceProfile: "reviewer" });
    expect(
      readExternalRuntimeProfileOverrides({ sessionId, cwd: worktree, projectTrusted: true }),
    ).toEqual({ skills: { review: "on" } });
  });
});

const bind = (requested?: string, manager = sessions) =>
  bindExternalRuntimeProfile({ sessionId, cwd, requested, sessions: manager });
const statePath = () => join(sessions.getStorageDir(), sessionId, "state.json");
const stateBytes = () => readFileSync(statePath(), "utf8");

function writeLegacyFixture(fields: Record<string, unknown>) {
  writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(stateBytes()), ...fields }));
}

function saveTestProfiles() {
  saveWorkspaceProfile({
    basePreset: "general",
    name: "jade",
    label: "Jade",
    mainInstruction: "Follow the jade review checklist.",
    portableMemory: true,
    skills: ["user-off"],
  });
  saveWorkspaceProfile({
    basePreset: "general",
    name: "amber",
    label: "Amber",
    mainInstruction: "Summarize with the amber rubric.",
    skills: ["amber-review"],
  });
}

describe("external runtime persisted Profile choice", () => {
  test("none bypasses the default persona and its overlay but keeps user and project settings", () => {
    saveTestProfiles();
    settings.saveUserSetting("disabledSkills", ["user-off"]);
    settings.saveProjectSetting("capabilityOverrides", { skills: { "project-off": "off" } }, cwd);
    activateWorkspaceProfile(settings, "jade", cwd);
    expect(bind()).toEqual({
      name: "jade",
      mainInstruction: "Follow the jade review checklist.",
      profileMemoryDir: workspaceProfileDir("jade"),
    });
    expect(read()).toBeUndefined();
    expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills).toEqual([
      "project-off",
    ]);

    sessions.setSessionProfileChoice(sessionId, { kind: "none" });
    const bytes = stateBytes();
    const cold = new SessionManager();
    expect(cold.readSessionProfileChoice(sessionId)).toEqual({ kind: "none" });
    for (const defaultName of ["jade", "amber"]) {
      activateWorkspaceProfile(settings, defaultName, cwd);
      const profile = bind(undefined, cold);
      expect(profile).toEqual({});
      expect(externalRuntimeProfileInstructions(profile)).toBeUndefined();
      expect(read()).toEqual({});
      expect(computeEffectiveDisabledLists(settings, cwd, read()).disabledSkills.sort()).toEqual([
        "project-off",
        "user-off",
      ]);
      expect(stateBytes()).toBe(bytes);
    }
  });

  test("the persisted choice takes precedence over stale legacy fields without rewriting a Session", () => {
    saveTestProfiles();
    activateWorkspaceProfile(settings, "jade", cwd);
    writeLegacyFixture({ workspaceProfile: "amber" });
    expect(bind()).toEqual({
      pinned: "amber",
      name: "amber",
      mainInstruction: "Summarize with the amber rubric.",
    });
    expect(read()).toEqual({ skills: { "amber-review": "on" } });

    writeLegacyFixture({ profileChoice: { kind: "profile", name: "jade" } });
    const namedBytes = stateBytes();
    expect(bind()).toEqual({
      pinned: "jade",
      name: "jade",
      mainInstruction: "Follow the jade review checklist.",
      profileMemoryDir: workspaceProfileDir("jade"),
    });
    expect(read()).toEqual({ skills: { "user-off": "on" } });
    expect(stateBytes()).toBe(namedBytes);

    writeLegacyFixture({ profileChoice: { kind: "inherit" } });
    const inheritedBytes = stateBytes();
    expect(bind().name).toBe("jade");
    expect(bind().pinned).toBeUndefined();
    expect(read()).toBeUndefined();
    activateWorkspaceProfile(settings, "amber", cwd);
    expect(bind().name).toBe("amber");
    expect(bind().pinned).toBeUndefined();
    expect(stateBytes()).toBe(inheritedBytes);

    writeLegacyFixture({ profileChoice: { kind: "none" } });
    const noneBytes = stateBytes();
    expect(bind()).toEqual({});
    expect(read()).toEqual({});
    expect(stateBytes()).toBe(noneBytes);
  });

  test("rejects invalid or unavailable choices while retaining the legacy start behavior", () => {
    saveTestProfiles();
    activateWorkspaceProfile(settings, "jade", cwd);
    deleteWorkspaceProfile("jade");
    expect(bind()).toEqual({});
    expect(read).toThrow(/"jade" is unavailable/);
    sessions.setSessionProfileChoice(sessionId, { kind: "inherit" });
    expect(bind).toThrow(/"jade" is unavailable/);
    expect(read).toThrow(/"jade" is unavailable/);

    activateWorkspaceProfile(settings, "amber", cwd);
    sessions.setSessionProfileChoice(sessionId, { kind: "profile", name: "jade" });
    expect(bind).toThrow(/"jade" is unavailable/);
    expect(read).toThrow(/"jade" is unavailable/);
    for (const invalid of [null, { kind: "unknown" }, { kind: "profile", name: "../jade" }]) {
      writeLegacyFixture({ profileChoice: invalid, workspaceProfile: "amber" });
      const bytes = stateBytes();
      expect(bind).toThrow(/invalid workspace profile choice/i);
      expect(read).toThrow(/invalid workspace profile choice/i);
      expect(stateBytes()).toBe(bytes);
    }
  });

  test("a legacy named request replaces a different choice even when the stale name matches", () => {
    saveTestProfiles();
    activateWorkspaceProfile(settings, "jade", cwd);
    sessions.setSessionProfileChoice(sessionId, { kind: "none" });
    writeLegacyFixture({ workspaceProfile: "amber" });
    const bytes = stateBytes();
    expect(() => bind("")).toThrow(/invalid workspace profile name/);
    expect(() => bind("missing-human")).toThrow(/"missing-human" is unavailable/);
    expect(stateBytes()).toBe(bytes);

    expect(bind("amber")).toEqual({
      pinned: "amber",
      name: "amber",
      mainInstruction: "Summarize with the amber rubric.",
    });
    const cold = new SessionManager();
    expect(cold.readSessionProfileChoice(sessionId)).toEqual({ kind: "profile", name: "amber" });
    const boundBytes = stateBytes();
    expect(bind(undefined, cold)).toEqual(bind("amber", cold));
    expect(read()).toEqual({ skills: { "amber-review": "on" } });
    expect(stateBytes()).toBe(boundBytes);
  });

  test.each(["with", "without"] as const)(
    "an unavailable named replacement preserves explicit none %s a stale name",
    (legacy) => {
      sessions.setSessionProfileChoice(sessionId, { kind: "none" });
      if (legacy === "with") writeLegacyFixture({ workspaceProfile: "fern" });
      const saveFern = () =>
        saveWorkspaceProfile({ basePreset: "general", name: "fern", label: "Fern" });
      saveFern();
      const fernFile = join(workspaceProfileDir("fern"), "profile.json");
      const usable = readFileSync(fernFile);
      saveWorkspaceProfile({ basePreset: "general", name: "elm", label: "Elm" });
      copyFileSync(
        join(workspaceProfileDir("elm"), "profile.json"),
        join(workspaceProfileDir("fern"), "profile.json"),
      );

      const coldChoice = () => new SessionManager().readSessionProfileChoice(sessionId);
      const before = stateBytes();
      const { stateRevision, workspaceProfile, profileChoice } = JSON.parse(before);
      expect(stateRevision).toBe(1);
      expect(workspaceProfile).toBe(legacy === "with" ? "fern" : undefined);
      expect(profileChoice).toEqual({ kind: "none" });
      expect(coldChoice()).toEqual({ kind: "none" });

      const save = spyOn(sessions, "saveStateOrUpdateFields");
      try {
        expect(() => bind("fern")).toThrow('Workspace profile "fern" is unavailable');
        const after = stateBytes();
        const coldAfterFailure = coldChoice();

        // Saving never replaces a profile file that cannot be used.
        expect(saveFern).toThrow("Invalid workspace profile file");
        writeFileSync(fernFile, usable);
        expect({
          saveCalls: save.mock.calls.length,
          bytes: after,
          revision: JSON.parse(after).stateRevision,
          legacyName: JSON.parse(after).workspaceProfile,
          rawChoice: JSON.parse(after).profileChoice,
          coldAfterFailure,
          coldAfterRepair: coldChoice(),
          profileAfterRepair: bind(undefined, new SessionManager()),
          bytesAfterRepair: stateBytes(),
        }).toEqual({
          saveCalls: 0,
          bytes: before,
          revision: stateRevision,
          legacyName: workspaceProfile,
          rawChoice: profileChoice,
          coldAfterFailure: { kind: "none" },
          coldAfterRepair: { kind: "none" },
          profileAfterRepair: {},
          bytesAfterRepair: before,
        });
      } finally {
        save.mockRestore();
      }
    },
  );
});
