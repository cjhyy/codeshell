import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SettingsManager } from "@cjhyy/code-shell-core";
import { activateWorkspaceProfile, saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import {
  bindExternalRuntimeProfileWithBasis,
  liveExternalRuntimeProfileCurrent,
} from "./external-runtime-profile.js";
import { persistedExternalRuntimeProfile } from "./external-runtime-profile.js";

let home: string;
let cwd: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;
let sessions: SessionManager;
const sessionId = "live-reuse";

function human(name: string, mainInstruction: string): void {
  saveWorkspaceProfile({ basePreset: "general", name, label: name, mainInstruction });
}

/** What the lifecycle records when it starts an instance. */
function started(
  requested?: Parameters<typeof bindExternalRuntimeProfileWithBasis>[0]["requested"],
) {
  const { basis } = bindExternalRuntimeProfileWithBasis({ sessionId, cwd, requested });
  return {
    profileKey: persistedExternalRuntimeProfile(sessionId),
    profileBasis: basis,
    authority: { mainRoot: cwd },
    recorder: { hasOpenRun: false },
  };
}

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  previousUserHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "codeshell-live-reuse-"));
  process.env.CODE_SHELL_HOME = home;
  process.env.HOME = home;
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  sessions = new SessionManager();
  sessions.create(cwd, "fixture-model", "fixture", sessionId);
  human("writer", "Write plainly.");
  human("reviewer", "Review strictly.");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  rmSync(home, { recursive: true, force: true });
});

const request = (extra: Record<string, unknown> = {}) => ({ sessionId, ...extra });

describe("live external runtime reuse recomputes the persona basis", () => {
  test("an unchanged inherited default reuses the instance", () => {
    activateWorkspaceProfile(new SettingsManager(cwd, "full"), "writer", cwd);
    const entry = started();
    expect(liveExternalRuntimeProfileCurrent(entry, request())).toBe(true);
  });

  test("an inherited project-default switch replaces the instance at the next turn", () => {
    const settings = new SettingsManager(cwd, "full");
    activateWorkspaceProfile(settings, "writer", cwd);
    const entry = started();
    activateWorkspaceProfile(new SettingsManager(cwd, "full"), "reviewer", cwd);
    expect(entry.profileKey).toBe("inherit");
    expect(persistedExternalRuntimeProfile(sessionId)).toBe("inherit");
    expect(liveExternalRuntimeProfileCurrent(entry, request())).toBe(false);
  });

  test("an edited instruction of the bound profile applies to the next turn", () => {
    const entry = started({ kind: "profile", name: "writer" });
    expect(liveExternalRuntimeProfileCurrent(entry, request())).toBe(true);
    human("writer", "Write plainly, in Chinese.");
    expect(liveExternalRuntimeProfileCurrent(entry, request())).toBe(false);
  });

  test("a turn already in progress keeps its identity until the boundary", () => {
    const entry = started({ kind: "profile", name: "writer" });
    human("writer", "Changed mid-turn.");
    expect(
      liveExternalRuntimeProfileCurrent({ ...entry, recorder: { hasOpenRun: true } }, request()),
    ).toBe(true);
    // An explicit switch is still compared, even mid-run.
    expect(
      liveExternalRuntimeProfileCurrent(
        { ...entry, recorder: { hasOpenRun: true } },
        request({ profileChoice: { kind: "none" } }),
      ),
    ).toBe(false);
  });

  test("explicit none never keeps a persona instance, and none loads no default content", () => {
    activateWorkspaceProfile(new SettingsManager(cwd, "full"), "writer", cwd);
    const persona = started();
    expect(
      liveExternalRuntimeProfileCurrent(persona, request({ profileChoice: { kind: "none" } })),
    ).toBe(false);
    const none = started({ kind: "none" });
    // Changing the project default does not touch a none instance.
    activateWorkspaceProfile(new SettingsManager(cwd, "full"), "reviewer", cwd);
    expect(liveExternalRuntimeProfileCurrent(none, request())).toBe(true);
  });

  test("an unavailable selection reads as stale instead of throwing", () => {
    const entry = started({ kind: "profile", name: "writer" });
    expect(
      liveExternalRuntimeProfileCurrent(
        entry,
        request({ profileChoice: { kind: "profile", name: "ghost" } }),
      ),
    ).toBe(false);
  });

  test("an instance without recorded basis compares the choice key only", () => {
    const entry = { ...started({ kind: "profile", name: "writer" }), profileBasis: undefined };
    human("writer", "Edited.");
    expect(liveExternalRuntimeProfileCurrent(entry, request())).toBe(true);
  });

  test("an external start wider than the profile's ceiling is refused with zero writes", () => {
    saveWorkspaceProfile({
      basePreset: "general",
      name: "strict",
      label: "strict",
      permissionCeiling: "default",
    });
    const before = JSON.stringify(sessions.readSessionState(sessionId));
    let code: unknown;
    try {
      bindExternalRuntimeProfileWithBasis({
        sessionId,
        cwd,
        requested: { kind: "profile", name: "strict" },
        permissionMode: "bypassPermissions",
      });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe("PROFILE_PERMISSION_CEILING");
    // The choice write happens before resolution; a refused ceiling must not
    // leave the Session bound to a profile it cannot run under.
    expect(JSON.stringify(sessions.readSessionState(sessionId))).toBe(before);
    expect(() =>
      bindExternalRuntimeProfileWithBasis({
        sessionId,
        cwd,
        requested: { kind: "profile", name: "strict" },
        permissionMode: "default",
      }),
    ).not.toThrow();
  });
});
