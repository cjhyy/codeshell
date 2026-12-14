import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceProfile } from "../profile/store.js";
import { SettingsManager } from "../settings/manager.js";
import { resolveRunWorkspace } from "./run-workspace.js";

let home: string;
let cwd: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  previousUserHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "codeshell-ceiling-"));
  process.env.CODE_SHELL_HOME = home;
  process.env.HOME = home;
  cwd = join(home, "ws");
  mkdirSync(cwd);
  saveWorkspaceProfile({
    name: "strict",
    label: "Strict",
    basePreset: "general",
    permissionCeiling: "default",
  });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  rmSync(home, { recursive: true, force: true });
});

const session = {
  exists: () => false,
  readSessionKind: () => undefined,
  readSessionProfileChoice: () => undefined,
  readSessionMainRoot: () => undefined,
  readSessionProjectBinding: () => undefined,
  resolveSessionWorkspaceForResume: async () => undefined,
};

function resolve(options: Record<string, unknown>) {
  return resolveRunWorkspace({
    options: { cwd, ...options } as never,
    sessionManager: session as never,
    resolveBehaviorProfile: () => ({ id: "work" }) as never,
    configPermissionMode: "default",
    configCwd: undefined,
    configWorkspaceContext: undefined,
    settings: new SettingsManager(cwd, "full"),
    processCwd: cwd,
  });
}

describe("native run honours the profile permission ceiling", () => {
  test("a mode within the ceiling runs unchanged", async () => {
    const result = await resolve({ profileChoice: { kind: "profile", name: "strict" } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.runPermissionMode).toBe("default");
  });

  test("a wider mode is refused, never narrowed silently", async () => {
    await expect(
      resolve({
        profileChoice: { kind: "profile", name: "strict" },
        permissionMode: "bypassPermissions",
      }),
    ).rejects.toThrow(/at most "default"/);
  });

  test("none loads no ceiling at all", async () => {
    const result = await resolve({
      profileChoice: { kind: "none" },
      permissionMode: "bypassPermissions",
    });
    expect(result.ok).toBe(true);
  });
});
