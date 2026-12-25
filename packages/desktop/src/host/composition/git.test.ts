import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { createWorktree } from "@cjhyy/code-shell-capability-coding/git";
import { __setSessionWorkspaceServiceSessionManagerForTests } from "../../main/session-workspace-service.js";
import type { StaleWorktreeCleanupResult } from "../../main/git-services.js";
import { HostBusinessCalls } from "./business-calls.js";
import { gitOperations } from "./git.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const HOUR = 60 * 60_000;

/** Dates everything in the directory to `hours` ago. */
function age(path: string, hours: number): void {
  if (lstatSync(path).isDirectory()) {
    for (const name of readdirSync(path)) age(join(path, name), hours);
  }
  const time = new Date(Date.now() - hours * HOUR);
  lutimesSync(path, time, time);
}

describe("the automatic worktree sweep", () => {
  let root: string;
  let repo: string;
  let sessions: SessionManager;

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env: ENV, encoding: "utf-8" }).trim();
  const sweep = async () =>
    (await new HostBusinessCalls(gitOperations()).run("sweep", "git/sweepTracked", {
      root: repo,
      graceMinutes: 60,
      prefix: "worktree/",
    })) as StaleWorktreeCleanupResult;
  /** A worktree nobody touched since yesterday. */
  const worktree = async (name: string, work: (path: string) => void = () => {}) => {
    const { worktreePath: path, worktreeBranch: branch } = await createWorktree(
      repo,
      name,
      `${name}-session`,
    );
    work(path);
    age(path, 24);
    return { path, branch };
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cs-desktop-sweep-")));
    repo = join(root, "repo");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    sessions = new SessionManager(join(root, "sessions"));
    __setSessionWorkspaceServiceSessionManagerForTests(sessions);
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
    writeFileSync(join(repo, "src", "deep", "file.txt"), "x\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-q", "-m", "init");
  });

  afterEach(() => {
    __setSessionWorkspaceServiceSessionManagerForTests(undefined);
    rmSync(root, { recursive: true, force: true });
  });

  test("keeps and names ignored files, but not dependencies", async () => {
    const installed = await worktree("installed", (path) => {
      mkdirSync(join(path, "node_modules"));
      writeFileSync(join(path, "node_modules", "index.js"), "generated\n");
    });
    const local = await worktree("local", (path) => writeFileSync(join(path, ".env"), "MODE=x\n"));

    expect(await sweep()).toEqual({
      removed: [installed.path],
      skipped: [{ ...local, reason: "ignored_files", detail: expect.stringContaining(": .env") }],
    });
    expect(existsSync(installed.path)).toBe(false);
    expect(existsSync(join(local.path, ".env"))).toBe(true);
  });

  test("leaves a worktree alone while files further down still change", async () => {
    const { path } = await worktree("edited");
    age(join(path, "src", "deep", "file.txt"), 0);
    expect(await sweep()).toEqual({ removed: [], skipped: [] });

    age(path, 24);
    expect(await sweep()).toEqual({ removed: [path], skipped: [] });
  });

  test("leaves a worktree alone while a Session works in it", async () => {
    const { path, branch } = await worktree("occupied");
    sessions.create(repo, "m", "p", "owner");
    const workspace = { root: path, kind: "worktree" as const };
    sessions.setSessionWorkspace("owner", {
      ...workspace,
      worktree: { path, branch, baseRef: "main", createdBy: "codeshell" },
    });
    expect(await sweep()).toEqual({ removed: [], skipped: [] });

    sessions.setSessionWorkspace("owner", { root: repo, kind: "main" });
    // Opened directly, below the top directory.
    sessions.create(join(path, "src"), "m", "p", "below");
    expect(await sweep()).toEqual({ removed: [], skipped: [] });

    sessions.setSessionWorkspace("below", { root: repo, kind: "main" });
    expect(await sweep()).toEqual({ removed: [path], skipped: [] });
  });

  test("a sub-agent holds its worktree only until it has finished", async () => {
    const { path } = await worktree("child");
    const child = sessions.create(path, "m", "p", "child", "parent");
    expect(await sweep()).toEqual({ removed: [], skipped: [] });

    sessions.saveState({ ...child.state, status: "completed" });
    expect(await sweep()).toEqual({ removed: [path], skipped: [] });
  });
});
