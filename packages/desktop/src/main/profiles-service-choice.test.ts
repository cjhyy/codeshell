import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  activateProfile,
  importedProfileDefinition,
  importReviewedProfileDefinition,
  listProfiles,
  previewProfileDefinitionImport,
  saveProfile,
  setSessionWorkspaceProfile,
} from "./profiles-service.js";
import { writeFileSync } from "node:fs";
import { readWorkspaceProfile } from "@cjhyy/code-shell-core/internal";

let home: string;
let cwd: string;
let prevHome: string | undefined;

function profile(name: string): void {
  saveWorkspaceProfile({
    name,
    label: name,
    basePreset: "general",
    plugins: [],
    skills: [],
    mcp: [],
    agents: [],
    portableMemory: false,
  });
}

function snapshot(sessionId: string): string {
  return JSON.stringify(new SessionManager().readSessionState(sessionId));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cs-desk-profile-choice-"));
  cwd = join(home, "ws");
  mkdirSync(cwd, { recursive: true });
  prevHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  profile("seedance");
  profile("developer");
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe("Session three-state profile choice (Host)", () => {
  test("none, inherit and named persist per Session without touching the project default", () => {
    activateProfile(cwd, "seedance");
    const sessions = new SessionManager();
    sessions.create(cwd, "m", "p", "s-a");
    sessions.create(cwd, "m", "p", "s-b");

    expect(setSessionWorkspaceProfile("s-a", "", undefined, { kind: "none" })).toEqual({
      persisted: true,
    });
    expect(sessions.readSessionProfileChoice("s-a")).toEqual({ kind: "none" });
    expect(sessions.readSessionState("s-a")?.workspaceProfile).toBeUndefined();
    // The sibling Session in the same project is independent.
    expect(sessions.readSessionProfileChoice("s-b")).toBeUndefined();

    setSessionWorkspaceProfile("s-a", "", undefined, { kind: "profile", name: "developer" });
    expect(sessions.readSessionProfileChoice("s-a")).toEqual({
      kind: "profile",
      name: "developer",
    });
    expect(sessions.readSessionState("s-a")?.workspaceProfile).toBe("developer");

    setSessionWorkspaceProfile("s-a", "", undefined, { kind: "inherit" });
    expect(sessions.readSessionProfileChoice("s-a")).toEqual({ kind: "inherit" });
    expect(sessions.readSessionState("s-a")?.workspaceProfile).toBeUndefined();

    // The project default was never the vehicle for a single Session.
    expect(listProfiles(cwd).find((entry) => entry.active)?.name).toBe("seedance");
  });

  test("a missing definition is refused with zero writes", () => {
    const sessions = new SessionManager();
    sessions.create(cwd, "m", "p", "s-missing");
    const before = snapshot("s-missing");
    expect(() =>
      setSessionWorkspaceProfile("s-missing", "", undefined, { kind: "profile", name: "ghost" }),
    ).toThrow(/does not exist/);
    expect(snapshot("s-missing")).toBe(before);
  });

  test("an invalid choice shape is refused before any read", () => {
    expect(() => setSessionWorkspaceProfile("s-any", "", undefined, { kind: "everyone" })).toThrow(
      /invalid workspace profile choice/,
    );
  });

  test("saving the same value twice writes once", () => {
    const sessions = new SessionManager();
    sessions.create(cwd, "m", "p", "s-same");
    let commits = 0;
    setSessionWorkspaceProfile("s-same", "", () => commits++, { kind: "none" });
    const after = snapshot("s-same");
    setSessionWorkspaceProfile("s-same", "", () => commits++, { kind: "none" });
    expect(commits).toBe(1);
    expect(snapshot("s-same")).toBe(after);
  });

  test("a legacy named Session reads as the same named choice (no rewrite)", () => {
    const sessions = new SessionManager();
    sessions.create(cwd, "m", "p", "s-legacy");
    setSessionWorkspaceProfile("s-legacy", "seedance");
    const before = snapshot("s-legacy");
    let commits = 0;
    setSessionWorkspaceProfile("s-legacy", "", () => commits++, {
      kind: "profile",
      name: "seedance",
    });
    expect(commits).toBe(0);
    expect(snapshot("s-legacy")).toBe(before);
  });

  test("a planned Session reports not persisted", () => {
    expect(setSessionWorkspaceProfile("planned", "", undefined, { kind: "none" })).toEqual({
      persisted: false,
    });
  });

  test("an imported runtime stays an inert hint until the local editor saves one", () => {
    const path = join(home, "picked.json");
    writeFileSync(
      path,
      JSON.stringify({
        name: "imported",
        label: "Imported",
        basePreset: "general",
        runtime: { id: "codex", model: "gpt-5" },
        permissionCeiling: "default",
      }),
    );
    const { reviewToken } = previewProfileDefinitionImport(path);
    importReviewedProfileDefinition({ reviewToken });
    const imported = readWorkspaceProfile("imported")!;
    expect(imported.runtime).toBeUndefined();
    expect(imported.runtimeHint).toEqual({ id: "codex", model: "gpt-5" });
    // A narrow-only ceiling survives import.
    expect(imported.permissionCeiling).toBe("default");
    const listed = listProfiles().find((entry) => entry.name === "imported")!;
    expect(listed.runtime).toBeUndefined();
    expect(listed.runtimeHint).toEqual({ id: "codex", model: "gpt-5" });

    // The local user approves through the editor save path.
    saveProfile({ ...imported, runtime: imported.runtimeHint });
    expect(readWorkspaceProfile("imported")?.runtime).toEqual({ id: "codex", model: "gpt-5" });
    expect(importedProfileDefinition({ runtime: { id: "x" } })).toEqual({
      runtimeHint: { id: "x" },
    });
  });
});
