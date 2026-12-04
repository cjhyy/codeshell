import { realpath } from "node:fs/promises";
import { createWorktree } from "./crud.js";
import { execGit } from "./git-exec.js";
import {
  currentBranch,
  findMainWorktreeRoot,
  findWorktreeForBranch,
  isGitWorktreeRoot,
} from "./query.js";

async function create(cwd: string, agentId: string, signal?: AbortSignal) {
  if (!/^[\w-]{8}$/.test(agentId)) throw new Error("Invalid Agent worktree identity");
  const repositoryRoot = await realpath(await findMainWorktreeRoot(cwd, signal));
  const baseRef = (
    await execGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], 5000, signal)
  ).trim();
  const worktree = await createWorktree(repositoryRoot, "agent", agentId, {
    baseRef,
    checkoutOnly: true,
    signal,
  });
  return {
    root: worktree.worktreePath,
    repositoryRoot,
    branch: worktree.worktreeBranch,
    baseRef,
  };
}

async function validate(
  cwd: string,
  worktree: Awaited<ReturnType<typeof create>>,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const repositoryRoot = await realpath(await findMainWorktreeRoot(cwd, signal));
    if (
      repositoryRoot !== worktree.repositoryRoot ||
      worktree.root === repositoryRoot ||
      (await realpath(worktree.root)) !== worktree.root ||
      !(await isGitWorktreeRoot(worktree.root, signal))
    ) {
      return false;
    }
    return (
      (await findWorktreeForBranch(repositoryRoot, worktree.branch, signal)) === worktree.root &&
      (await realpath(await findMainWorktreeRoot(worktree.root, signal))) === repositoryRoot &&
      (await currentBranch(worktree.root, signal)) === worktree.branch
    );
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function captureDelivery(
  cwd: string,
  worktree: Awaited<ReturnType<typeof create>>,
  signal: AbortSignal,
) {
  if (!(await validate(cwd, worktree, signal))) return undefined;
  const headRef = (
    await execGit(worktree.root, ["rev-parse", "--verify", "HEAD^{commit}"], 5000, signal)
  ).trim();
  const status = await execGit(
    worktree.root,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z"],
    10000,
    signal,
  );
  return { headRef, hasUncommittedChanges: status.length > 0 };
}

export const subAgentWorktree = { create, validate, captureDelivery };
