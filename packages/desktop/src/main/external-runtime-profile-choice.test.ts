import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SettingsManager } from "@cjhyy/code-shell-core";
import {
  activateWorkspaceProfile,
  saveWorkspaceProfile,
  workspaceProfileDir,
} from "@cjhyy/code-shell-core/internal";
import {
  bindExternalRuntimeProfile,
  externalRuntimeProfileInstructions,
  persistedExternalRuntimeProfile,
  previewExternalRuntimeProfileBasis,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
import {
  NO_PERSONA_PROFILE_BASIS,
  parseExternalRuntimeProfileChoice,
} from "./external-runtime-profile-choice.js";
import { startExternalRendererSession } from "./external-runtime-renderer-start.js";
import { resolveExternalRuntimeContinuation } from "./external-runtime-continuation.js";

let home: string;
let cwd: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;
let sessions: SessionManager;
let settings: SettingsManager;
const sessionId = "external-profile-choice-dto";

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  previousUserHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "codeshell-profile-choice-"));
  process.env.CODE_SHELL_HOME = home;
  process.env.HOME = home;
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  sessions = new SessionManager();
  sessions.create(cwd, "fixture-model", "fixture", sessionId);
  settings = new SettingsManager(cwd, "full");
  saveWorkspaceProfile({
    basePreset: "general",
    name: "jade",
    label: "Jade",
    mainInstruction: "Follow the jade review checklist.",
    portableMemory: true,
    skills: ["jade-skill"],
  });
  saveWorkspaceProfile({
    basePreset: "general",
    name: "amber",
    label: "Amber",
    mainInstruction: "Summarize with the amber rubric.",
    skills: ["amber-review"],
  });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  rmSync(home, { recursive: true, force: true });
});

type Choice = Parameters<typeof bindExternalRuntimeProfile>[0]["requested"];
const bind = (requested?: Choice, manager = sessions) =>
  bindExternalRuntimeProfile({ sessionId, cwd, requested, sessions: manager });
const statePath = () => join(sessions.getStorageDir(), sessionId, "state.json");
const stateBytes = () => readFileSync(statePath(), "utf8");
const cold = () => new SessionManager();
const preview = (requested?: Choice) =>
  previewExternalRuntimeProfileBasis({ sessionId, cwd, requested });

describe("external runtime ProfileChoice DTO", () => {
  test("accepts exactly the three Core states and rejects ambiguous shapes", () => {
    expect(parseExternalRuntimeProfileChoice(undefined)).toBeUndefined();
    expect(parseExternalRuntimeProfileChoice({ kind: "inherit" })).toEqual({ kind: "inherit" });
    expect(parseExternalRuntimeProfileChoice({ kind: "none" })).toEqual({ kind: "none" });
    expect(parseExternalRuntimeProfileChoice({ kind: "profile", name: "jade" })).toEqual({
      kind: "profile",
      name: "jade",
    });
    for (const invalid of [
      null,
      "",
      "none",
      { kind: "none", name: "jade" },
      { kind: "profile" },
      { kind: "profile", name: "" },
      { kind: "profile", name: "../jade" },
      { kind: "inherit", extra: true },
      { kind: "unknown" },
    ]) {
      expect(() => parseExternalRuntimeProfileChoice(invalid)).toThrow(
        /invalid workspace profile choice/,
      );
    }
  });

  test("none persists across restart, skips the default persona and its overlay", () => {
    activateWorkspaceProfile(settings, "jade", cwd);
    expect(bind().name).toBe("jade");
    expect(bind({ kind: "none" })).toEqual({});
    expect(cold().readSessionProfileChoice(sessionId)).toEqual({ kind: "none" });
    expect(JSON.parse(stateBytes()).workspaceProfile).toBeUndefined();
    const bytes = stateBytes();
    // A later start without a field keeps the explicit choice.
    const profile = bind(undefined, cold());
    expect(profile).toEqual({});
    expect(externalRuntimeProfileInstructions(profile)).toBeUndefined();
    expect(readExternalRuntimeProfileOverrides({ sessionId, cwd, projectTrusted: true })).toEqual(
      {},
    );
    expect(stateBytes()).toBe(bytes);
    // Repeating the same explicit choice is not a write.
    const save = spyOn(sessions, "saveStateOrUpdateFields");
    try {
      expect(bind({ kind: "none" })).toEqual({});
      expect(save.mock.calls.length).toBe(0);
    } finally {
      save.mockRestore();
    }
  });

  test("inherit clears an explicit name and follows the project default again", () => {
    activateWorkspaceProfile(settings, "jade", cwd);
    expect(bind({ kind: "profile", name: "amber" }).pinned).toBe("amber");
    expect(cold().readSessionProfileChoice(sessionId)).toEqual({ kind: "profile", name: "amber" });
    const inherited = bind({ kind: "inherit" });
    expect(inherited.pinned).toBeUndefined();
    expect(inherited.name).toBe("jade");
    const saved = JSON.parse(stateBytes());
    expect(saved.profileChoice).toEqual({ kind: "inherit" });
    expect(saved.workspaceProfile).toBeUndefined();
    expect(bind(undefined, cold()).name).toBe("jade");
  });

  test("an unavailable or mismatched named choice writes nothing and keeps the version", () => {
    sessions.setSessionProfileChoice(sessionId, { kind: "none" });
    saveWorkspaceProfile({ basePreset: "general", name: "fern", label: "Fern" });
    saveWorkspaceProfile({ basePreset: "general", name: "elm", label: "Elm" });
    copyFileSync(
      join(workspaceProfileDir("elm"), "profile.json"),
      join(workspaceProfileDir("fern"), "profile.json"),
    );
    const before = stateBytes();
    const save = spyOn(sessions, "saveStateOrUpdateFields");
    try {
      expect(() => bind({ kind: "profile", name: "fern" })).toThrow(
        'Workspace profile "fern" is unavailable',
      );
      expect(() => bind({ kind: "profile", name: "missing-human" })).toThrow(
        'Workspace profile "missing-human" is unavailable',
      );
      expect(() => preview({ kind: "profile", name: "fern" })).toThrow(/"fern" is unavailable/);
      expect(save.mock.calls.length).toBe(0);
    } finally {
      save.mockRestore();
    }
    expect(stateBytes()).toBe(before);
    expect(cold().readSessionProfileChoice(sessionId)).toEqual({ kind: "none" });
  });

  test("a non-work Session cannot change its choice", () => {
    writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(stateBytes()), kind: "pet" }));
    const before = stateBytes();
    expect(() => bind({ kind: "none" })).toThrow(/cannot bind a workspace profile/);
    expect(bind({ kind: "inherit" })).toEqual({});
    expect(stateBytes()).toBe(before);
  });

  test("requested and persisted keys keep inherit, none and named choices distinct", () => {
    activateWorkspaceProfile(settings, "jade", cwd);
    const key = (request: object) => requestedExternalRuntimeProfile({ sessionId, ...request });
    expect(key({})).toBe("inherit");
    expect(key({ profileChoice: { kind: "none" } })).toBe("none");
    expect(key({ workspaceProfile: "amber" })).toBe("profile:amber");
    expect(key({ profileChoice: { kind: "inherit" }, workspaceProfile: "amber" })).toBe("inherit");
    sessions.setSessionProfileChoice(sessionId, { kind: "none" });
    expect(key({})).toBe("none");
    expect(persistedExternalRuntimeProfile(sessionId)).toBe("none");
    sessions.setSessionWorkspaceProfile(sessionId, "amber");
    expect(persistedExternalRuntimeProfile(sessionId)).toBe("profile:amber");
  });
});

describe("external runtime continuation basis", () => {
  test("the preview equals the bound basis and changes with choice, identity and instruction", () => {
    activateWorkspaceProfile(settings, "jade", cwd);
    const bytes = stateBytes();
    const inheritJade = preview();
    expect(stateBytes()).toBe(bytes);
    expect(inheritJade).toMatch(/^[a-f0-9]{64}$/);
    expect(preview({ kind: "inherit" })).toBe(inheritJade);
    const explicitJade = preview({ kind: "profile", name: "jade" });
    const none = preview({ kind: "none" });
    const amber = preview({ kind: "profile", name: "amber" });
    expect(new Set([inheritJade, explicitJade, none, amber]).size).toBe(4);
    expect(stateBytes()).toBe(bytes);

    bind({ kind: "profile", name: "amber" });
    expect(preview()).toBe(amber);
    saveWorkspaceProfile({
      basePreset: "general",
      name: "amber",
      label: "Amber",
      mainInstruction: "Summarize with the revised amber rubric.",
    });
    expect(preview()).not.toBe(amber);
    // The binding refuses a basis that moved between preview and persistence.
    expect(() =>
      bindExternalRuntimeProfile({ sessionId, cwd, sessions, expectedBasis: amber }),
    ).toThrow(/binding changed/);
  });

  test("a Session the recorder has yet to create reads as a new work Session", () => {
    expect(previewExternalRuntimeProfileBasis({ sessionId: "not-created-yet", cwd })).toBe(
      NO_PERSONA_PROFILE_BASIS,
    );
    activateWorkspaceProfile(settings, "jade", cwd);
    expect(previewExternalRuntimeProfileBasis({ sessionId: "not-created-yet", cwd })).toBe(
      preview(),
    );
    expect(() =>
      previewExternalRuntimeProfileBasis({
        sessionId: "not-created-yet",
        cwd,
        requested: { kind: "profile", name: "missing-human" },
      }),
    ).toThrow(/"missing-human" is unavailable/);
  });

  test("continuations never replay an earlier explicit choice", () => {
    const resolved = resolveExternalRuntimeContinuation(
      { kind: "codex", sessionId, cwd },
      {
        runtimeId: undefined,
        workspaceProfile: "jade",
        profileChoice: { kind: "none" },
      } as never,
      undefined,
    );
    expect(resolved.workspaceProfile).toBeUndefined();
    expect(resolved.profileChoice).toBeUndefined();
  });
});

describe("renderer start DTO", () => {
  async function start(payload: Record<string, unknown>, catalogProfile?: string) {
    const requests: Record<string, unknown>[] = [];
    const control = {
      ensure: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { kind: "codex", runtimeSessionId: null, tools: [] };
      },
    };
    await startExternalRendererSession(
      control as never,
      { sessionId, modelKey: "codex/gpt-5", ...payload },
      7,
      () => {},
      async () => ({ developerInstructions: undefined, workspaceProfile: catalogProfile }),
      async () => ({ cwd, mainRoot: cwd, assertStartAuthority: async () => {} }) as never,
    );
    return requests;
  }

  test("forwards the three-state choice and never lets a catalog name override it", async () => {
    const [none] = await start({ profileChoice: { kind: "none" } }, "jade");
    expect(none!.profileChoice).toEqual({ kind: "none" });
    expect(none!.workspaceProfile).toBeUndefined();
    const [named] = await start({ profileChoice: { kind: "profile", name: "amber" } }, "jade");
    expect(named!.profileChoice).toEqual({ kind: "profile", name: "amber" });
    expect(named!.workspaceProfile).toBeUndefined();
  });

  test("keeps the legacy name path and the catalog fallback for old renderers", async () => {
    const [legacy] = await start({ workspaceProfile: "amber" }, "jade");
    expect(legacy!.workspaceProfile).toBe("amber");
    expect(legacy!.profileChoice).toBeUndefined();
    const [fallback] = await start({}, "jade");
    expect(fallback!.workspaceProfile).toBe("jade");
    const [omitted] = await start({});
    expect(omitted!.workspaceProfile).toBeUndefined();
    expect(omitted!.profileChoice).toBeUndefined();
  });

  test("returns the Host's visible persona-switch notice with the start receipt", async () => {
    const control = {
      ensure: async () => ({ kind: "codex", tools: [], profileSwitch: "changed" }),
    };
    const result = await startExternalRendererSession(
      control as never,
      { sessionId, modelKey: "codex/gpt-5", profileChoice: { kind: "none" } },
      7,
      () => {},
      async () => ({ developerInstructions: undefined, workspaceProfile: undefined }),
      async () => ({ cwd, mainRoot: cwd, assertStartAuthority: async () => {} }) as never,
    );
    expect(result).toMatchObject({ kind: "codex", profileSwitch: "changed" });
  });

  test("rejects a malformed choice before starting any runtime", async () => {
    let requests: unknown[] | undefined;
    await expect(
      start({ profileChoice: { kind: "profile", name: "../x" } }).then((r) => (requests = r)),
    ).rejects.toThrow(/invalid workspace profile choice/);
    expect(requests).toBeUndefined();
  });
});
