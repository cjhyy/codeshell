import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backgroundJobRegistry } from "@cjhyy/code-shell-core/extension";
import { backgroundJobRegistry } from "@cjhyy/code-shell-core/internal";
import { ExternalAgentSessionStore } from "../cc-orchestrator/external-agent-session-store.js";
import { driveAgentJobsTool, makeDriveAgentTool } from "./drive-agent.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
}

function createRepo(prefix: string): { root: string; repo: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "tracked.txt"), "tracked\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return { root, repo };
}

async function waitForTerminal(jobId: string): Promise<void> {
  // Completion observation has a legitimate four-second total budget.
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const status = backgroundJobRegistry.get(jobId)?.status;
    if (status && status !== "running" && status !== "cancelling") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${jobId}`);
}

afterEach(() => {
  backgroundJobRegistry.reset();
});

describe("DriveAgent worktree isolation lifecycle", () => {
  test("retains the exact delivery of a completed background worktree after detaching", async () => {
    const { root, repo } = createRepo("drive-wt-delivery-");
    try {
      const baseRef = git(repo, ["rev-parse", "HEAD"]);
      let headRef = "";
      const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
      const tool = makeDriveAgentTool(
        async ({ cwd }) => {
          writeFileSync(join(cwd, "tracked.txt"), "delivered\n");
          git(cwd, ["commit", "-qam", "implementation"]);
          writeFileSync(join(cwd, "README.md"), "last commit\n");
          git(cwd, ["add", "."]);
          git(cwd, ["commit", "-qm", "docs"]);
          headRef = git(cwd, ["rev-parse", "HEAD"]);
          return {
            sessionId: "drive-child",
            finalText: "done",
            isError: false,
            exitCode: 0,
            lines: [],
          };
        },
        undefined,
        { sessionStore: store },
      );
      await tool({ prompt: "fixture", cwd: repo, isolation: "worktree", cleanup: "detach" }, {
        cwd: repo,
        sessionId: "drive-owner",
      } as any);
      const job = backgroundJobRegistry.listForSession("drive-owner")[0]!;
      await waitForTerminal(job.jobId);
      expect(existsSync(job.worktreePath!)).toBe(false);
      const saved = backgroundJobRegistry.readDelivery("drive-owner", job.jobId, job.startedAt);
      expect(saved).toMatchObject({
        repositoryRoot: realpathSync(repo),
        baseRef,
        headRef,
        hasUncommittedChanges: false,
      });
      expect(git(repo, ["diff", `${saved!.baseRef}..${saved!.headRef}`])).toContain("delivered");
      expect(
        backgroundJobRegistry.readDelivery("other-owner", job.jobId, job.startedAt),
      ).toBeUndefined();
      expect(
        backgroundJobRegistry.readDelivery("drive-owner", job.jobId, job.startedAt + 1),
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["default", "bypassPermissions"])(
    "cleanup respects an active foreground %s run",
    async (permissionMode) => {
      const { root, repo } = createRepo("drive-wt-active-foreground-");
      const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let run: Promise<string> | undefined;
      try {
        const seed = makeDriveAgentTool(
          async () => ({
            sessionId: "seed",
            finalText: "done",
            isError: false,
            exitCode: 0,
            lines: [],
          }),
          undefined,
          { sessionStore: store },
        );
        await seed({ prompt: "fixture", cwd: repo, isolation: "worktree", cleanup: "keep" }, {
          cwd: repo,
          sessionId: "seed-owner",
        } as any);
        const job = backgroundJobRegistry.listForSession("seed-owner")[0]!;
        await waitForTerminal(job.jobId);
        const active = makeDriveAgentTool(
          async () => {
            started();
            await gate;
            return {
              sessionId: "active",
              finalText: "done",
              isError: false,
              exitCode: 0,
              lines: [],
            };
          },
          undefined,
          { sessionStore: store },
        );
        run = active(
          {
            prompt: "fixture",
            cwd: job.worktreePath,
            isolation: "current",
            background: false,
            permissionMode,
          },
          { cwd: job.worktreePath, sessionId: "active-owner" } as any,
        );
        await ready;
        expect(
          await driveAgentJobsTool({ action: "cleanup", jobId: job.jobId, cleanup: "discard" }),
        ).toContain("in use by foreground");
        expect(existsSync(job.worktreePath!)).toBe(true);
        release();
        await run;
        expect(
          await driveAgentJobsTool({ action: "cleanup", jobId: job.jobId, cleanup: "discard" }),
        ).not.toContain("Error:");
        expect(existsSync(job.worktreePath!)).toBe(false);
      } finally {
        release();
        await run;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("explicit worktree isolation copies includes, preserves changes, and persists the binding", async () => {
    const { root, repo } = createRepo("drive-wt-explicit-");
    try {
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
      git(repo, ["add", ".gitignore", ".worktreeinclude"]);
      git(repo, ["commit", "-q", "-m", "include policy"]);
      writeFileSync(join(repo, ".env"), "TOKEN=test\n");
      const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
      let runnerCwd = "";
      const tool = makeDriveAgentTool(
        async (options) => {
          runnerCwd = options.cwd;
          expect(existsSync(join(options.cwd, ".env"))).toBe(true);
          writeFileSync(join(options.cwd, "agent-result.txt"), "done\n");
          return {
            sessionId: "external-explicit",
            finalText: "finished",
            isError: false,
            exitCode: 0,
            lines: [],
          };
        },
        undefined,
        { sessionStore: store },
      );

      const output = await tool(
        {
          prompt: "edit in isolation",
          cwd: repo,
          isolation: "worktree",
          baseRef: "head",
          cleanup: "auto",
          background: false,
        },
        { cwd: repo, sessionId: "codeshell-explicit" } as any,
      );

      expect(runnerCwd).not.toBe(repo);
      expect(existsSync(runnerCwd)).toBe(true);
      expect(output).toContain("[worktree lifecycle]");
      expect(output).toContain("Worktree kept");
      expect(store.get("claude", "external-explicit")).toMatchObject({
        codeShellSessionId: "codeshell-explicit",
        cwd: runnerCwd,
        workspaceRoot: realpathSync(repo),
        worktreePath: runnerCwd,
        isolation: "worktree",
      });
      expect(git(runnerCwd, ["worktree", "list", "--porcelain"])).not.toContain("locked");
      const branch = git(runnerCwd, ["branch", "--show-current"]);
      git(repo, ["worktree", "remove", runnerCwd, "--force"]);
      git(repo, ["branch", "-D", branch]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test("a clean isolated run whose worktree is discarded stays resumable from the workspace root", async () => {
    const { root, repo } = createRepo("drive-wt-clean-resume-");
    try {
      const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
      const seenCwds: string[] = [];
      const tool = makeDriveAgentTool(
        async (options) => {
          seenCwds.push(options.cwd);
          // Clean run: touch nothing, so auto cleanup discards the worktree.
          return {
            sessionId: "external-clean",
            finalText: "nothing to do",
            isError: false,
            exitCode: 0,
            lines: [],
          };
        },
        undefined,
        { sessionStore: store },
      );

      const firstOutput = await tool(
        {
          prompt: "inspect only",
          cwd: repo,
          isolation: "worktree",
          cleanup: "auto",
          background: false,
        },
        { cwd: repo, sessionId: "codeshell-clean" } as any,
      );
      const worktreeCwd = seenCwds[0]!;

      // Clean auto run must discard the worktree directory + branch.
      expect(worktreeCwd).not.toBe(repo);
      expect(existsSync(worktreeCwd)).toBe(false);
      expect(firstOutput).toContain("removed");

      // The binding must NOT point cwd at the deleted worktree path, or resume
      // would be rejected. It should rebind to the (still-present) workspace
      // root as a non-isolated run and drop the dead worktree metadata.
      const binding = store.get("claude", "external-clean");
      expect(binding).toBeDefined();
      expect(binding!.cwd).toBe(realpathSync(repo));
      expect(binding!.isolation).toBe("current");
      expect(binding!.worktreePath).toBeUndefined();

      // Resuming the clean session now succeeds and runs from the workspace root.
      const resumeOutput = await tool(
        {
          prompt: "follow-up",
          resumeSessionId: "external-clean",
          cwd: repo,
          background: false,
        },
        { cwd: repo, sessionId: "codeshell-clean" } as any,
      );
      expect(resumeOutput).not.toContain("cannot resume");
      expect(resumeOutput).not.toContain("no longer exists");
      expect(seenCwds[1]).toBe(realpathSync(repo));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test("a parallel writable run is automatically moved to a unique worktree", async () => {
    const { root, repo } = createRepo("drive-wt-parallel-");
    try {
      const tool = makeDriveAgentTool(
        (options) =>
          new Promise((resolve) => {
            options.signal?.addEventListener(
              "abort",
              () =>
                resolve({
                  sessionId: `external-${options.cwd}`,
                  finalText: "cancelled",
                  isError: true,
                  exitCode: null,
                  lines: [],
                }),
              { once: true },
            );
          }),
      );

      await tool({ prompt: "first writer", cwd: repo }, {
        cwd: repo,
        sessionId: "parallel",
      } as any);
      const secondOutput = await tool({ prompt: "second writer", cwd: repo }, {
        cwd: repo,
        sessionId: "parallel",
      } as any);
      const jobs = backgroundJobRegistry.listRunningForSession("parallel");

      expect(jobs).toHaveLength(2);
      expect(jobs[0]).toMatchObject({ isolation: "none", launchCwd: realpathSync(repo) });
      expect(jobs[1]?.isolation).toBe("worktree");
      expect(jobs[1]?.worktreePath).toBeDefined();
      expect(jobs[1]?.worktreePath).not.toBe(repo);
      expect(secondOutput).toContain("Isolation worktree:");
      expect(secondOutput).not.toContain("Concurrent writable agents");

      // Once the direct writer exits, the still-running isolated writer must
      // keep the source checkout busy. A third writer targeting the main repo
      // therefore gets a second distinct worktree instead of silently falling
      // back to the main checkout.
      await driveAgentJobsTool({ action: "cancel", jobId: jobs[0]!.jobId });
      await waitForTerminal(jobs[0]!.jobId);
      const thirdOutput = await tool({ prompt: "third writer", cwd: repo }, {
        cwd: repo,
        sessionId: "parallel",
      } as any);
      const isolated = backgroundJobRegistry
        .listRunningForSession("parallel")
        .filter((job) => job.isolation === "worktree");
      expect(isolated).toHaveLength(2);
      expect(new Set(isolated.map((job) => job.worktreePath)).size).toBe(2);
      expect(thirdOutput).toContain("Isolation worktree:");

      for (const job of isolated) {
        await driveAgentJobsTool({ action: "cancel", jobId: job.jobId });
        await waitForTerminal(job.jobId);
      }
      expect(existsSync(jobs[1]!.worktreePath!)).toBe(false);
      expect(backgroundJobRegistry.get(jobs[1]!.jobId)?.worktreeLifecycle).toBe("discarded");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test("DriveAgentJobs cleanup discards a retained terminal worktree", async () => {
    const { root, repo } = createRepo("drive-wt-cleanup-");
    try {
      const tool = makeDriveAgentTool(async (options) => {
        writeFileSync(join(options.cwd, "dirty.txt"), "dirty\n");
        return {
          sessionId: "external-cleanup",
          finalText: "done",
          isError: false,
          exitCode: 0,
          lines: [],
        };
      });
      const started = await tool(
        { prompt: "retain this", cwd: repo, isolation: "worktree", cleanup: "keep" },
        { cwd: repo, sessionId: "cleanup-session" } as any,
      );
      expect(started).toContain("jobId");
      const jobId = backgroundJobRegistry.listForSession("cleanup-session")[0]?.jobId;
      expect(jobId).toBeDefined();
      await waitForTerminal(jobId!);
      const job = backgroundJobRegistry.get(jobId!);
      expect(job?.worktreeLifecycle).toBe("kept");
      expect(existsSync(job!.worktreePath!)).toBe(true);

      const cleanup = await driveAgentJobsTool({
        action: "cleanup",
        jobId,
        cleanup: "discard",
      });

      expect(cleanup).toContain("deleted");
      expect(existsSync(job!.worktreePath!)).toBe(false);
      expect(backgroundJobRegistry.get(jobId!)?.worktreeLifecycle).toBe("discarded");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test.each([
    ["hidden untracked work", "auto"],
    ["hidden untracked work", "detach"],
    ["an ignored file", "auto"],
    ["an ignored file", "detach"],
    ["an unreadable status", "auto"],
    ["an unreadable status", "detach"],
    ["a commit on a detached HEAD", "auto"],
    ["a commit on a detached HEAD", "detach"],
    ["another branch", "auto"],
  ] as const)("keeps a worktree with %s under cleanup:%s", async (work, cleanup) => {
    const { root, repo } = createRepo("drive-wt-unproven-");
    try {
      writeFileSync(join(repo, ".gitignore"), "*.db\n");
      git(repo, ["add", ".gitignore"]);
      git(repo, ["commit", "-q", "-m", "ignore databases"]);
      if (work === "hidden untracked work")
        git(repo, ["config", "status.showUntrackedFiles", "no"]);
      const tool = makeDriveAgentTool(async ({ cwd }) => {
        if (work === "another branch") git(cwd, ["switch", "-q", "-c", "worktree/chosen"]);
        else if (work === "a commit on a detached HEAD") {
          git(cwd, ["checkout", "-q", "--detach"]);
          git(cwd, ["commit", "-q", "--allow-empty", "-m", "on no branch"]);
        } else {
          writeFileSync(join(cwd, work === "an ignored file" ? "local.db" : "result.txt"), "x\n");
          if (work === "an unreadable status")
            writeFileSync(join(git(cwd, ["rev-parse", "--absolute-git-dir"]), "index"), "broken");
        }
        return { sessionId: "external", finalText: "done", isError: false, exitCode: 0, lines: [] };
      });
      await tool({ prompt: "fixture", cwd: repo, isolation: "worktree", cleanup }, {
        cwd: repo,
        sessionId: "unproven",
      } as any);
      const { jobId } = backgroundJobRegistry.listForSession("unproven")[0]!;
      await waitForTerminal(jobId);
      const job = backgroundJobRegistry.get(jobId)!;
      expect(job.worktreeLifecycle).toBe("kept");
      expect(existsSync(job.worktreePath!)).toBe(true);
      const cleanupJob = (action: string) =>
        driveAgentJobsTool({ action: "cleanup", jobId, cleanup: action });
      if (work !== "another branch") {
        const refused = await cleanupJob("detach");
        expect(refused).toContain("Error");
        if (work === "an ignored file") expect(refused).toContain("local.db");
        expect(existsSync(job.worktreePath!)).toBe(true);
      }
      // An explicit discard is still honoured, and takes only the job's branch.
      expect(await cleanupJob("discard")).toContain("deleted");
      expect(existsSync(job.worktreePath!)).toBe(false);
      expect(git(repo, ["branch", "--list", "worktree/*"])).toBe(
        work === "another branch" ? "worktree/chosen" : "",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("names the ignored files it keeps, and discards a worktree with nothing of its own", async () => {
    const { root, repo } = createRepo("drive-wt-ignored-");
    try {
      writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n.env\ndata/\n");
      writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-q", "-m", "ignore policy"]);
      writeFileSync(join(repo, ".env"), "MODE=test\n");
      const run = async (work: (cwd: string) => void) => {
        let path = "";
        const tool = makeDriveAgentTool(async ({ cwd }) => {
          path = cwd;
          for (const dir of ["node_modules", "dist"]) {
            mkdirSync(join(cwd, dir));
            writeFileSync(join(cwd, dir, "generated.js"), "generated\n");
          }
          work(cwd);
          return {
            sessionId: "external",
            finalText: "done",
            isError: false,
            exitCode: 0,
            lines: [],
          };
        });
        const output = await tool(
          { prompt: "fixture", cwd: repo, isolation: "worktree", background: false },
          { cwd: repo, sessionId: "ignored-owner" } as any,
        );
        return { path, output };
      };

      // Dependencies, build output and an unchanged copy of the main checkout's file.
      const unchanged = await run(() => {});
      expect(unchanged.output).toContain("removed");
      expect(existsSync(unchanged.path)).toBe(false);

      const worked = await run((cwd) => {
        writeFileSync(join(cwd, ".env"), "MODE=changed\n");
        mkdirSync(join(cwd, "data"));
        writeFileSync(join(cwd, "data", "result.csv"), "1\n");
      });
      expect(worked.output).toContain("Worktree kept");
      expect(worked.output).toContain(".env, data/");
      expect(worked.output).not.toContain("node_modules");
      expect(existsSync(join(worked.path, "data", "result.csv"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("session-less handoff finalizes the worktree only after the run settles", async () => {
    // Regression: the failure branch called abort() then synchronously removed
    // the worktree. Aborting only *starts* async teardown (SIGTERM, 500ms grace,
    // SIGKILL), so the CLI was still alive and holding the worktree — the
    // removal raced a live process and git's index.lock.
    const { root, repo } = createRepo("drive-wt-nosession-");
    try {
      let worktreeCwd: string | undefined;
      let worktreeExistedAtSettle: boolean | undefined;
      const tool = makeDriveAgentTool(
        (options: any) =>
          new Promise((_resolve, reject) => {
            worktreeCwd = options.cwd;
            options.signal?.addEventListener?.("abort", () => {
              // Stand in for the driver's async process-tree teardown: the run
              // settles a turn later, and the worktree must still be intact.
              setTimeout(() => {
                worktreeExistedAtSettle = existsSync(options.cwd);
                reject(Object.assign(new Error("Agent run aborted"), { name: "AbortError" }));
              }, 20);
            });
          }),
        undefined,
        { foregroundHandoffMs: 5 },
      );

      const out = await tool(
        { prompt: "no session", cwd: repo, isolation: "worktree", background: false } as any,
        { cwd: repo } as any,
      );

      expect(out).toContain("result notification would be dropped");
      expect(worktreeCwd).toBeDefined();
      // Give the deferred settlement + finalization time to run.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(worktreeExistedAtSettle).toBe(true);
      // And it must still be cleaned up eventually — deferred, not skipped.
      expect(existsSync(worktreeCwd!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test("session-less handoff survives a run that rejects after the abort", async () => {
    // The deferred finalization below subscribes to `run`, so a rejecting run
    // must be consumed there. Bun fails a test on an unhandled rejection, so
    // this test failing with "Agent run aborted" means the handler is missing.
    const { root, repo } = createRepo("drive-wt-reject-");
    try {
      let worktreeCwd: string | undefined;
      const tool = makeDriveAgentTool(
        (options: any) =>
          new Promise((_resolve, reject) => {
            worktreeCwd = options.cwd;
            options.signal?.addEventListener?.("abort", () => {
              setTimeout(() => {
                reject(Object.assign(new Error("Agent run aborted"), { name: "AbortError" }));
              }, 20);
            });
          }),
        undefined,
        { foregroundHandoffMs: 5 },
      );

      const out = await tool(
        { prompt: "no session", cwd: repo, isolation: "worktree", background: false } as any,
        { cwd: repo } as any,
      );

      expect(out).toContain("result notification would be dropped");
      // Let the deferred rejection land; an unconsumed one fails this test.
      await new Promise((resolve) => setTimeout(resolve, 300));
      // A rejected run must still get its worktree cleaned up.
      expect(worktreeCwd).toBeDefined();
      expect(existsSync(worktreeCwd!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(root, ".worktrees"), { recursive: true, force: true });
    }
  });

  test.each(["default", "acceptEdits"] as const)(
    "resolves worktree additionalReadDirs with permission mode %s",
    async (permissionMode) => {
      const { root, repo } = createRepo("drive-wt-readdirs-");
      try {
        mkdirSync(join(repo, "logs"));
        writeFileSync(join(repo, "logs", "app.log"), "line\n");
        git(repo, ["add", "logs/app.log"]);
        git(repo, ["commit", "-qm", "Add fixture logs"]);
        const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
        let runnerCwd = "";
        let seenDirectories: string[] | undefined;
        const tool = makeDriveAgentTool(
          async (options) => {
            runnerCwd = realpathSync(options.cwd);
            seenDirectories = options.additionalReadDirs;
            return {
              sessionId: "external-readdirs",
              finalText: "finished",
              isError: false,
              exitCode: 0,
              lines: [],
            };
          },
          undefined,
          { sessionStore: store },
        );

        const args = {
          prompt: "read the workspace logs",
          cwd: repo,
          isolation: "worktree",
          cleanup: "auto",
          background: false,
          permissionMode,
          additionalReadDirs: ["logs"],
        };
        const context = { cwd: repo, sessionId: "codeshell-readdirs" };
        const output = await tool(args, context);
        expect(output).toContain("finished");
        expect(runnerCwd).not.toBe(realpathSync(repo));
        const expectedRoot = permissionMode === "default" ? realpathSync(repo) : runnerCwd;
        expect(seenDirectories).toEqual([join(expectedRoot, "logs")]);
        // The clean run's worktree is auto-discarded by cleanup:"auto".
        expect(existsSync(runnerCwd)).toBe(false);
        if (permissionMode === "acceptEdits") {
          const outside = await tool(
            { ...args, additionalReadDirs: [join(repo, "logs")] },
            context,
          );
          expect(outside).toContain("refusing to widen a writable DriveAgent run");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(join(root, ".worktrees"), { recursive: true, force: true });
      }
    },
  );
});

describe("completion capture before worktree finalization", () => {
  for (const throws of [false, true])
    for (const failed of [false, true])
      test(`failed=${failed}: probe precedes cleanup and ${throws ? "throw still completes" : "metadata reaches record and notification"}`, async () => {
        const { root, repo } = createRepo("drive-provenance-");
        const { notificationQueue } = await import("@cjhyy/code-shell-core/extension");
        const { probeExternalChangedFiles } =
          await import("../cc-orchestrator/external-change-provenance.js");
        const sessionId = "provenance-completion";
        let worktree = "";
        let probed = false;
        const records: any[] = [];
        try {
          const tool = makeDriveAgentTool(
            async (options) => {
              worktree = options.cwd;
              writeFileSync(join(worktree, "tracked.txt"), "completion bytes\n");
              git(worktree, ["add", "tracked.txt"]);
              git(worktree, ["commit", "-qm", "agent"]);
              return {
                sessionId: "fixture-external",
                finalText: "done",
                isError: failed,
                exitCode: failed ? 1 : 0,
                lines: [],
              };
            },
            undefined,
            {
              sessionStore: new ExternalAgentSessionStore(join(root, "sessions.json")),
              readChangedFiles: () => ["tracked.txt"],
              probeChangedFiles: async (cwd, files, opts) => {
                expect(existsSync(cwd)).toBe(true);
                probed = true;
                if (throws) throw Error("injected probe failure");
                return probeExternalChangedFiles(cwd, files, opts);
              },
            },
          );
          await tool({ prompt: "fixture", cwd: repo, isolation: "worktree", cleanup: "discard" }, {
            cwd: repo,
            sessionId,
            recordExternalFileChanges: (record) => records.push(record),
          } as any);
          const job = backgroundJobRegistry.listForSession(sessionId)[0]!;
          await waitForTerminal(job.jobId);
          expect(probed).toBe(true);
          expect(existsSync(worktree)).toBe(false);
          expect(backgroundJobRegistry.get(job.jobId)?.status).toBe(
            failed ? "failed" : "completed",
          );
          const event = notificationQueue.getSnapshot(sessionId)[0];
          expect(event?.changedFiles).toEqual(["tracked.txt"]);
          if (!throws) {
            expect(records[0]?.provenance?.files[0]).toMatchObject({
              presence: "present",
              versionStatus: "recorded",
            });
            expect(event?.changedFilesProvenance).toEqual(records[0].provenance);
          }
        } finally {
          notificationQueue.reset(sessionId);
          rmSync(root, { recursive: true, force: true });
          rmSync(join(root, ".worktrees"), { recursive: true, force: true });
        }
      });
});

test("detach remembers a renamed branch and resumes on its next checkout", async () => {
  const { root, repo } = createRepo("drive-rename-");
  try {
    const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
    const runs: string[] = [];
    const tool = makeDriveAgentTool(
      async ({ cwd }) => {
        if (!runs.length) {
          git(cwd, ["branch", "-m", "feature/pr"]);
          writeFileSync(join(cwd, "tracked.txt"), "changed");
          git(cwd, ["commit", "-qam", "work"]);
        }
        runs.push(cwd);
        return { sessionId: "renamed", finalText: "done", isError: false, exitCode: 0, lines: [] };
      },
      undefined,
      { sessionStore: store },
    );
    const ctx = { cwd: repo, sessionId: "owner", toolCallId: "c", streamCallback() {} } as never;
    await tool(
      {
        prompt: "p",
        background: false,
        isolation: "worktree",
        cleanup: "detach",
        permissionMode: "acceptEdits",
      },
      ctx,
    );
    expect(existsSync(runs[0]!)).toBe(false);
    const checkout = join(repo, ".worktrees/again");
    git(repo, ["worktree", "add", "-q", checkout, "feature/pr"]);
    await tool(
      {
        prompt: "p",
        background: false,
        resumeSessionId: "renamed",
        cwd: checkout,
        permissionMode: "acceptEdits",
      },
      ctx,
    );
    expect(store.get("claude", "renamed")?.worktreeBranch).toBe("feature/pr");
    expect(runs).toHaveLength(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
