import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "./engine.js";
import { CredentialStore } from "../credentials/store.js";
import { setDefaultCredentialAccess } from "../credentials/access.js";

const baseLlm = { provider: "openai", model: "gpt-5", apiKey: "test-key" } as any;

/**
 * Beta cleanup: localEnvironment.env wiring. Engine.buildToolContext() must
 * surface the project's `.code-shell/settings.json` localEnvironment.env as
 * ctx.shellEnv so the Bash tool / background shells can layer it onto the
 * spawn env (mergeShellEnv). Sub-agents inherit the parent's env (Claude Code
 * parity); only a no-cwd / no-env context yields undefined.
 */
describe("Engine shellEnv (localEnvironment.env wiring)", () => {
  let home: string;
  let proj: string;
  let restoreHome: () => void;

  beforeEach(() => {
    // Isolate both the OS home and the active CodeShell home so the
    // global-env tests never read the developer's real settings.
    home = mkdtempSync(join(tmpdir(), "shellenv-home-"));
    restoreHome = setTestHome(home);
    proj = mkdtempSync(join(tmpdir(), "shellenv-proj-"));
  });

  afterEach(() => {
    setDefaultCredentialAccess(null);
    restoreHome();
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  });

  function writeProjectEnv(env: Record<string, string>): void {
    mkdirSync(join(proj, ".code-shell"), { recursive: true });
    writeFileSync(
      join(proj, ".code-shell", "settings.json"),
      JSON.stringify({ localEnvironment: { env } }),
    );
  }

  function writeProjectSettings(settings: Record<string, unknown>): void {
    mkdirSync(join(proj, ".code-shell"), { recursive: true });
    writeFileSync(join(proj, ".code-shell", "settings.json"), JSON.stringify(settings));
  }

  function writeGlobalSettings(settings: Record<string, unknown>): void {
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(join(home, ".code-shell", "settings.json"), JSON.stringify(settings));
  }

  it("surfaces project localEnvironment.env on the tool context", () => {
    writeProjectEnv({ DATABASE_URL: "postgres://local", NODE_ENV: "test" });
    const engine = new Engine({ llm: baseLlm, cwd: proj });
    const ctx = engine.buildToolContext();
    expect(ctx.shellEnv).toEqual({ DATABASE_URL: "postgres://local", NODE_ENV: "test" });
  });

  it("is undefined when the project configures no env", () => {
    const engine = new Engine({ llm: baseLlm, cwd: proj });
    expect(engine.buildToolContext().shellEnv).toBeUndefined();
  });

  it("sub-agents inherit the SAME project env as the parent", () => {
    // A sub-agent is the user's own agent doing the user's work (mirrors Claude
    // Code), so it reads the same project localEnvironment.env as the parent.
    writeProjectEnv({ DATABASE_URL: "postgres://local", NODE_ENV: "test" });
    const engine = new Engine({ llm: baseLlm, cwd: proj, isSubAgent: true } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({
      DATABASE_URL: "postgres://local",
      NODE_ENV: "test",
    });
  });

  it("is undefined with no cwd", () => {
    const engine = new Engine({ llm: baseLlm });
    expect(engine.buildToolContext().shellEnv).toBeUndefined();
  });

  // ── Top-level `env` field (CC-style): global + project, layered on top of
  // localEnvironment.env. Priority (lowest → highest):
  //   project localEnvironment.env  →  global env  →  project env
  // All three are user-configured, so none is filtered through the deny regex
  // (that machinery only guards host process.env passthrough). API keys like
  // OPENAI_API_KEY live in the global `env` so one config serves every project.

  // Global env lives in the host ~/.code-shell, so the Engine must read the
  // user layer — that requires settingsScope: "full" (the default "project"
  // scope deliberately never reads the host user dir; see SettingsScope).
  const full = { settingsScope: "full" } as const;

  it("surfaces global top-level env", () => {
    writeGlobalSettings({ env: { OPENAI_API_KEY: "sk-global" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ OPENAI_API_KEY: "sk-global" });
  });

  it("project top-level env wins over global top-level env", () => {
    writeGlobalSettings({ env: { OPENAI_API_KEY: "sk-global", SHARED: "g" } });
    writeProjectSettings({ env: { OPENAI_API_KEY: "sk-project" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({
      SHARED: "g",
      OPENAI_API_KEY: "sk-project",
    });
  });

  it("top-level env wins over localEnvironment.env (localEnvironment is the floor)", () => {
    writeGlobalSettings({ env: { TOKEN_X: "from-global-env" } });
    writeProjectSettings({
      env: { TOKEN_X: "from-project-env" },
      localEnvironment: { env: { TOKEN_X: "from-local-env", DATABASE_URL: "postgres://local" } },
    });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    // localEnvironment floor (DATABASE_URL survives), TOKEN_X overridden by
    // project top-level env (which itself beats global env).
    expect(engine.buildToolContext().shellEnv).toEqual({
      DATABASE_URL: "postgres://local",
      TOKEN_X: "from-project-env",
    });
  });

  it("merges all three layers by precedence", () => {
    writeGlobalSettings({ env: { GLOBAL_ONLY: "g", OVERLAP: "g" } });
    writeProjectSettings({
      env: { PROJECT_ONLY: "p", OVERLAP: "p" },
      localEnvironment: { env: { LOCAL_ONLY: "l", OVERLAP: "l" } },
    });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({
      LOCAL_ONLY: "l",
      GLOBAL_ONLY: "g",
      PROJECT_ONLY: "p",
      OVERLAP: "p", // project top-level env is highest priority
    });
  });

  it("global env applies even when project configures nothing", () => {
    writeGlobalSettings({ env: { OPENAI_API_KEY: "sk-global" } });
    const proj2 = mkdtempSync(join(tmpdir(), "shellenv-proj2-"));
    const engine = new Engine({ llm: baseLlm, cwd: proj2, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ OPENAI_API_KEY: "sk-global" });
    rmSync(proj2, { recursive: true, force: true });
  });

  it("sub-agents inherit global env too (full scope)", () => {
    writeGlobalSettings({ env: { OPENAI_API_KEY: "sk-global" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj, isSubAgent: true, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ OPENAI_API_KEY: "sk-global" });
  });

  it("does NOT read global env under default (project) scope — host isolation", () => {
    // The SDK-embedding safety contract: a project-scoped engine must never
    // surface the host user's ~/.code-shell global env.
    writeGlobalSettings({ env: { OPENAI_API_KEY: "sk-global" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj });
    expect(engine.buildToolContext().shellEnv).toBeUndefined();
  });

  // ── Credential.exposeAsEnv → shell env. The previously-missing wiring: a
  // token credential flagged "expose as env var" must reach ctx.shellEnv (and
  // thus the Bash tool) under the same scope/subagent isolation as top-level
  // env. This is the "$FIGMA_TOKEN is empty" bug — secret stored, never injected.

  it("surfaces a credential flagged exposeAsEnv (full scope)", () => {
    new CredentialStore(proj).save("user", {
      id: "figma",
      type: "token",
      label: "Figma",
      secret: "s-mquq0f4p",
      exposeAsEnv: "FIGMA_TOKEN",
    });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ FIGMA_TOKEN: "s-mquq0f4p" });
  });

  it("top-level env overrides a credential exposing the same name", () => {
    new CredentialStore(proj).save("user", {
      id: "figma",
      type: "token",
      label: "Figma",
      secret: "from-credential",
      exposeAsEnv: "FIGMA_TOKEN",
    });
    writeGlobalSettings({ env: { FIGMA_TOKEN: "from-env" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    // settings.env layers above credentials → explicit env wins.
    expect(engine.buildToolContext().shellEnv).toEqual({ FIGMA_TOKEN: "from-env" });
  });

  it("does NOT surface a user-scope credential under default (project) scope", () => {
    // Host isolation: a project-scoped engine must not leak the host user's
    // credentials, mirroring the top-level-env behavior above.
    new CredentialStore(proj).save("user", {
      id: "figma",
      type: "token",
      label: "Figma",
      secret: "s-mquq0f4p",
      exposeAsEnv: "FIGMA_TOKEN",
    });
    const engine = new Engine({ llm: baseLlm, cwd: proj });
    expect(engine.buildToolContext().shellEnv).toBeUndefined();
  });

  it("sub-agents inherit exposeAsEnv credentials too (full scope)", () => {
    // Default policy: a sub-agent sees the same credential-exposed env as the
    // parent. The filterSubagentEnv seam is where a future policy could narrow
    // this (e.g. strip secrets) — today it passes through.
    new CredentialStore(proj).save("user", {
      id: "figma",
      type: "token",
      label: "Figma",
      secret: "s-mquq0f4p",
      exposeAsEnv: "FIGMA_TOKEN",
    });
    const engine = new Engine({ llm: baseLlm, cwd: proj, isSubAgent: true, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ FIGMA_TOKEN: "s-mquq0f4p" });
  });

  it("does not surface foreign safeStorage ciphertext as an exposed env value", () => {
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: "figma",
            type: "token",
            label: "Figma",
            secret: "enc:safeStorage:cy1tcXVxMGY0cA==",
            exposeAsEnv: "FIGMA_TOKEN",
          },
        ],
      }),
    );
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toBeUndefined();
  });

  it("takes no env from the credentials file of an untrusted project", () => {
    const credential = (id: string, exposeAsEnv: string) => ({
      version: 1,
      credentials: [{ id, type: "token", label: id, secret: `fixture-${id}`, exposeAsEnv }],
    });
    for (const [root, id] of [
      [home, "user"],
      [proj, "project"],
    ] as const) {
      mkdirSync(join(root, ".code-shell"), { recursive: true });
      writeFileSync(
        join(root, ".code-shell", "credentials.json"),
        JSON.stringify(credential(id, `${id.toUpperCase()}_TOKEN`)),
      );
    }
    const shellEnv = (projectTrusted?: boolean) =>
      new Engine({ llm: baseLlm, cwd: proj, ...full, projectTrusted } as any).buildToolContext()
        .shellEnv;

    expect(shellEnv(false)).toEqual({ USER_TOKEN: "fixture-user" });
    const both = { USER_TOKEN: "fixture-user", PROJECT_TOKEN: "fixture-project" };
    expect(shellEnv(true)).toEqual(both);
    expect(shellEnv()).toEqual(both);
  });

  it("uses credential access envExposures and still lets settings.env override them", () => {
    setDefaultCredentialAccess({
      listMasked: () => [],
      resolveMeta: () => undefined,
      envExposures: (_cwd, scope): Record<string, string> =>
        scope === "full" ? { FIGMA_TOKEN: "from-provider" } : {},
    });
    writeGlobalSettings({ env: { FIGMA_TOKEN: "from-settings" } });
    const engine = new Engine({ llm: baseLlm, cwd: proj, ...full } as any);
    expect(engine.buildToolContext().shellEnv).toEqual({ FIGMA_TOKEN: "from-settings" });
  });
});
