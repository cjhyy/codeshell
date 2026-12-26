import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  createCodingModule,
  createWorktree,
  removeWorktree,
} from "@cjhyy/code-shell-capability-coding";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trim();
}

describe("SessionManager workspace resume resolution", () => {
  let testRoot: string;
  let repo: string;
  let sessions: string;
  let sm: SessionManager;

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), "cs-ws-resume-"));
    repo = join(testRoot, "repo");
    sessions = join(testRoot, "sessions");
    mkdirSync(repo, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    sm = new SessionManager(sessions, createCodingModule().engine?.sessionWorkspace);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t.t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "f.txt"), "x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  test("isolates a native child from an active parent checkout and resumes only its own branch", async () => {
    const capability = createCodingModule().engine!.sessionWorkspace!;
    const parent = await createWorktree(repo, "parent", "parent-1", { checkoutOnly: true });
    git(parent.worktreePath, ["commit", "--allow-empty", "-qm", "parent-only commit"]);
    writeFileSync(join(parent.worktreePath, "f.txt"), "unsaved parent edit\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, ".worktreeinclude"), "ignored.txt\n");
    writeFileSync(join(repo, "ignored.txt"), "private parent copy\n");

    const worktree = await capability.subAgentWorktree!.create(parent.worktreePath, "child-01");
    expect(git(worktree.root, ["rev-parse", "HEAD"])).toBe(
      git(parent.worktreePath, ["rev-parse", "HEAD"]),
    );
    expect(readFileSync(join(worktree.root, "f.txt"), "utf8")).toBe("x\n");
    expect(existsSync(join(worktree.root, "node_modules"))).toBe(false);
    expect(existsSync(join(worktree.root, "ignored.txt"))).toBe(false);
    writeFileSync(join(worktree.root, "f.txt"), "child edit\n");
    expect(readFileSync(join(parent.worktreePath, "f.txt"), "utf8")).toBe("unsaved parent edit\n");
    expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("x\n");
    sm.create(worktree.root, "m", "p", "child-01", "parent", "subagent", "work", false, {
      version: 1,
      parentSessionId: "parent",
      agentType: null,
      description: "work in isolation",
      maxTurns: 1,
      readOnlySession: false,
      worktree,
    });

    const restarted = new SessionManager(sessions, capability);
    expect(restarted.readSubAgentContinuation("child-01")?.worktree).toEqual(worktree);
    await expect(restarted.resolveSessionWorkspaceForResume("child-01")).resolves.toMatchObject({
      ok: true,
      cwd: worktree.root,
      workspace: { kind: "worktree", worktree: { branch: worktree.branch } },
    });
    expect(() => restarted.setSessionWorkspace("child-01", { root: repo, kind: "main" })).toThrow(
      "bound to its own worktree",
    );
    git(worktree.root, ["switch", "--detach", "-q"]);
    await expect(restarted.resolveSessionWorkspaceForResume("child-01")).resolves.toMatchObject({
      ok: false,
      reason: "subagent_worktree_unavailable",
    });
    git(worktree.root, ["switch", "-q", worktree.branch]);
    await expect(restarted.resolveSessionWorkspaceForResume("child-01")).resolves.toMatchObject({
      ok: true,
      cwd: worktree.root,
    });
    git(repo, ["worktree", "remove", "--force", worktree.root]);
    git(repo, ["branch", "-D", worktree.branch]);
    await expect(restarted.resolveSessionWorkspaceForResume("child-01")).resolves.toMatchObject({
      ok: false,
      reason: "subagent_worktree_unavailable",
    });
    expect(restarted.getSessionWorkspace("child-01")?.root).toBe(worktree.root);
  });

  test("removes only a native child worktree that was never changed", async () => {
    const capability = createCodingModule().engine!.sessionWorkspace!.subAgentWorktree!;
    const unused = await capability.create(repo, "unused01");
    expect(await capability.discardUnused!(repo, unused)).toBe(true);
    expect(existsSync(unused.root)).toBe(false);
    expect(git(repo, ["branch", "--list", unused.branch])).toBe("");

    const edited = await capability.create(repo, "edited01");
    writeFileSync(join(edited.root, "new.txt"), "untracked\n");
    expect(await capability.discardUnused!(repo, edited)).toBe(false);
    expect(existsSync(join(edited.root, "new.txt"))).toBe(true);

    const committed = await capability.create(repo, "commit01");
    git(committed.root, ["commit", "--allow-empty", "-qm", "child work"]);
    expect(await capability.discardUnused!(repo, committed)).toBe(false);
    expect(git(repo, ["branch", "--list", committed.branch])).toContain(committed.branch);
  }, 30_000);

  test("restores cwd to the persisted worktree when the directory exists", async () => {
    sm.create(repo, "m", "p", "resume-ok");
    const wt = await createWorktree(repo, "resume-ok", "resume-ok");
    sm.setSessionWorkspace("resume-ok", {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    });

    const resolved = await sm.resolveSessionWorkspaceForResume("resume-ok");

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.cwd).toBe(wt.worktreePath);
    const expectedWorkspace = sm.getSessionWorkspace("resume-ok");
    expect(expectedWorkspace).toBeDefined();
    if (!expectedWorkspace) throw new Error("expected persisted workspace");
    expect(resolved.workspace).toEqual(expectedWorkspace);
    removeWorktree(wt.worktreePath, true, { force: true });
  });

  test("blocks resume with a recreate message when the worktree dir is gone but branch exists", async () => {
    sm.create(repo, "m", "p", "resume-recreate");
    const wt = await createWorktree(repo, "resume-recreate", "resume-recreate");
    sm.setSessionWorkspace("resume-recreate", {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    });
    removeWorktree(wt.worktreePath, false);

    const resolved = await sm.resolveSessionWorkspaceForResume("resume-recreate");

    expect(resolved.ok).toBe(false);
    expect(resolved.reason).toBe("worktree_missing_branch_exists");
    expect(resolved.message).toContain(wt.worktreePath);
    expect(resolved.message).toContain(wt.worktreeBranch);
    expect(sm.getSessionWorkspace("resume-recreate")!.kind).toBe("worktree");
  });

  test("does not accept a regular file at the persisted worktree path", async () => {
    sm.create(repo, "m", "p", "resume-file");
    const wt = await createWorktree(repo, "resume-file", "resume-file");
    sm.setSessionWorkspace("resume-file", {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    });
    removeWorktree(wt.worktreePath, false);
    writeFileSync(wt.worktreePath, "not a directory\n");

    const resolved = await sm.resolveSessionWorkspaceForResume("resume-file");

    expect(resolved.ok).toBe(false);
    expect(resolved.reason).toBe("worktree_missing_branch_exists");
    expect(resolved.message).toContain("not a valid git worktree");
    expect(resolved.message).toContain(wt.worktreePath);
    expect(sm.getSessionWorkspace("resume-file")!.kind).toBe("worktree");
  });

  test("falls back to main with a clear message when the worktree dir and branch are gone", async () => {
    sm.create(repo, "m", "p", "resume-main");
    const wt = await createWorktree(repo, "resume-main", "resume-main");
    sm.setSessionWorkspace("resume-main", {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    });
    removeWorktree(wt.worktreePath, true, { force: true });

    const resolved = await sm.resolveSessionWorkspaceForResume("resume-main");

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.cwd).toBe(repo);
    expect(resolved.workspace).toEqual({ root: repo, kind: "main" });
    const message = resolved.message;
    expect(message).toBeDefined();
    if (!message) throw new Error("expected resume fallback message");
    expect(message).toContain("fell back to main");
    expect(message).toContain(wt.worktreeBranch);
    expect(sm.getSessionWorkspace("resume-main")).toEqual({ root: repo, kind: "main" });
  });
});
