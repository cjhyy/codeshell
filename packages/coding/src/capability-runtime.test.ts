import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  ArtifactTracker,
  CredentialStore,
  Engine,
  compileComposition,
  type RunArtifactRef,
  type RunStore,
} from "@cjhyy/code-shell-core";
import { createOffBackend } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../tests/helpers/test-home.js";
import { createCodingModule } from "./index.js";
import {
  codingArtifactDetector,
  codingToolService,
  createCodingToolService,
  findCodingInstructionBoundary,
  gitDynamicContextProvider,
} from "./capability-runtime.js";
import {
  GIT_SNAPSHOT_COMMIT_LIMIT,
  GIT_SNAPSHOT_NOTE,
  GIT_SNAPSHOT_STATUS_LIMIT,
  renderGitContextSnapshot,
} from "./git/context-snapshot.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("coding capability runtime", () => {
  it("owns repository boundary and volatile status context outside core", async () => {
    const repo = mkdtempSync(join(tmpdir(), "coding-context-"));
    dirs.push(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "tracked.txt"), "first\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
    const nested = join(repo, "nested");
    writeFileSync(join(repo, "untracked.txt"), "new\n");

    expect(findCodingInstructionBoundary(nested)).toBe(repo);
    const context = await gitDynamicContextProvider({
      cwd: repo,
      preset: {
        name: "terminal-coding",
        label: "Coding",
        description: "Coding",
        promptSections: [],
        builtinTools: [],
        defaultPermissionRules: [],
      },
    });
    expect(context).toMatchObject({ key: "git-status", compare: "snapshot-only" });
    const text = typeof context === "object" ? context.text : "";
    expect(text).toContain(GIT_SNAPSHOT_NOTE);
    expect(text).toContain("Current branch:");
    expect(text).toContain("untracked.txt");
    expect(text).toContain("initial");
    // A point-in-time snapshot carries no clock: the same tree renders the same bytes.
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("caps the git snapshot's status and commit lists deterministically", () => {
    const status = Array.from({ length: 47 }, (_, index) => ({
      status: "M",
      path: `src/file-${String(index).padStart(2, "0")}.ts`,
    }));
    const log = Array.from({ length: 8 }, (_, index) => ({
      hash: `h${index}`,
      message: index === 0 ? "x".repeat(400) : `commit ${index}`,
      author: "a",
      date: "2026-11-12",
    }));
    const text = renderGitContextSnapshot({ branch: "main", status, log });
    expect(text).toBe(renderGitContextSnapshot({ branch: "main", status, log }));
    const statusLines = text.split("Status:\n")[1]!.split("\n\n")[0]!.split("\n");
    expect(statusLines).toHaveLength(GIT_SNAPSHOT_STATUS_LIMIT + 1);
    expect(statusLines.at(-2)).toBe("M src/file-39.ts");
    expect(statusLines.at(-1)).toBe("… 7 more");
    const commits = text.split("Recent commits:\n")[1]!.split("\n");
    expect(commits).toHaveLength(GIT_SNAPSHOT_COMMIT_LIMIT);
    expect(commits[0]!.length).toBeLessThan(200);
    expect(text).not.toContain("2026-11-12");
  });

  it("builds worktree configuration as a coding-private tool service", async () => {
    const manager = {} as never;
    const service = createCodingToolService({
      isSubAgent: false,
      settings: {
        get: () => ({ worktree: { branchPrefix: "feature/" } }),
        getForScope: () => ({
          localEnvironment: { setupScripts: { default: "bun install" } },
        }),
      },
      resolveSandbox: async () => createOffBackend(),
      readShellEnv: (cwd) => ({ ACTIVE_CWD: cwd ?? "" }),
      getSessionManager: () => manager,
    });

    expect(service.readWorktreeBranchPrefix("/repo")).toBe("feature/");
    expect(service.readWorktreeSetupScripts("/repo")).toEqual({ default: "bun install" });
    expect(await service.resolveWorktreeSetupSandbox("/repo")).toMatchObject({ name: "off" });
    expect(service.readWorktreeSetupShellEnv("/repo")).toEqual({ ACTIVE_CWD: "/repo" });
    expect(service.getSessionManager()).toBe(manager);
  });

  it("sets up a worktree with the project's script and variables once it is trusted", async () => {
    const root = mkdtempSync(join(tmpdir(), "coding-trust-"));
    dirs.push(root);
    const restoreHome = setTestHome(join(root, "home"));
    const [project, worktree] = [join(root, "project"), join(root, "worktree")];
    mkdirSync(join(project, ".code-shell"), { recursive: true });
    writeFileSync(
      join(project, ".code-shell", "settings.json"),
      JSON.stringify({ localEnvironment: { setupScripts: { default: "bun install" } } }),
    );
    const engines: Engine[] = [];
    try {
      const credentials = new CredentialStore(worktree);
      for (const scope of ["user", "project"] as const)
        credentials.save(scope, {
          id: scope,
          type: "token",
          label: scope,
          secret: `fixture-${scope}-value`,
          exposeAsEnv: `${scope.toUpperCase()}_VALUE`,
        });
      const setup = async (projectTrusted: boolean) => {
        const engine = new Engine({
          llm: { provider: "openai", model: "test", apiKey: "test" },
          composition: compileComposition({ modules: [createCodingModule()] }),
          cwd: project,
          settingsScope: "full",
          projectTrusted,
        });
        engines.push(engine);
        await engine.ready();
        const service = codingToolService(engine.buildToolContext())!;
        return {
          scripts: service.readWorktreeSetupScripts(project),
          env: service.readWorktreeSetupShellEnv(worktree),
        };
      };
      expect(await setup(false)).toEqual({
        scripts: undefined,
        env: { USER_VALUE: "fixture-user-value" },
      });
      expect(await setup(true)).toEqual({
        scripts: { default: "bun install" },
        env: { USER_VALUE: "fixture-user-value", PROJECT_VALUE: "fixture-project-value" },
      });
    } finally {
      for (const engine of engines) await engine.dispose();
      restoreHome();
    }
  });

  it("contributes notebook and commit artifact detection", async () => {
    const refs: RunArtifactRef[] = [];
    const tracker = new ArtifactTracker({
      runId: "coding-artifacts",
      detectors: [codingArtifactDetector],
      store: {
        appendArtifactRef: async (ref: RunArtifactRef) => {
          refs.push(ref);
        },
      } as RunStore,
    });

    await tracker.onStreamEvent({
      type: "tool_use_start",
      toolCall: { id: "notebook", toolName: "NotebookEdit", args: { file_path: "lab.ipynb" } },
    });
    await tracker.onStreamEvent({
      type: "tool_result",
      result: { id: "notebook", toolName: "NotebookEdit", result: "ok", isError: false },
    });
    await tracker.onStreamEvent({
      type: "tool_use_start",
      toolCall: { id: "commit", toolName: "Bash", args: { command: "git commit -m done" } },
    });
    await tracker.onStreamEvent({
      type: "tool_result",
      result: { id: "commit", toolName: "Bash", result: "ok", isError: false },
    });

    expect(refs.map((ref) => ref.locator)).toEqual(["lab.ipynb", "git:HEAD"]);
  });
});
