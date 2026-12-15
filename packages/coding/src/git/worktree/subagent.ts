import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createWorktree } from "./crud.js";
import { execGit } from "./git-exec.js";
import {
  currentBranch,
  findMainWorktreeRoot,
  findWorktreeForBranch,
  isGitWorktreeRoot,
} from "./query.js";
import { DEFAULT_WORKTREE_BRANCH_PREFIX, isManagedWorktreeBranch } from "./slug.js";

async function create(cwd: string, agentId: string, signal?: AbortSignal) {
  if (!/^[\w-]{8}$/.test(agentId)) throw new Error("Invalid Agent worktree identity");
  const repositoryRoot = await realpath(await findMainWorktreeRoot(cwd, signal));
  const baseRef = (
    await execGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], 5000, signal)
  ).trim();
  const worktree = await createWorktree(repositoryRoot, "agent", agentId, {
    baseRef,
    // Git creates the ref lock beside the branch. Keep that writable
    // directory private to this child, including when the parent is linked.
    prefix: DEFAULT_WORKTREE_BRANCH_PREFIX + "agent-" + agentId,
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

const statusArgs = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=normal",
  "--ignore-submodules=none",
];

// Status can race a checkout or a new commit. A matching commit alone
// does not prove the child still owns the checked-out branch.
async function stillAt(
  cwd: string,
  worktree: Awaited<ReturnType<typeof create>>,
  head: string,
  signal?: AbortSignal,
) {
  return (
    (await validate(cwd, worktree, signal)) &&
    (
      await execGit(worktree.root, ["rev-parse", "--verify", "HEAD^{commit}"], 5000, signal)
    ).trim() === head
  );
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
  const status = await execGit(worktree.root, statusArgs, 10000, signal);
  if (!(await stillAt(cwd, worktree, headRef, signal))) return undefined;
  return { headRef, hasUncommittedChanges: status.length > 0 };
}

/**
 * A linked worktree keeps its Git metadata in the main repository: its own
 * admin directory (index, HEAD log), the shared object store, and the loose
 * ref and reflog of its branch. A commit writes exactly these, so the child's
 * sandbox allows them and nothing else of the main repository. The branch's
 * directory (not the ref file) is granted because Git writes `<ref>.lock`
 * beside it.
 */
async function commitPaths(
  worktree: Awaited<ReturnType<typeof create>>,
  signal?: AbortSignal,
): Promise<string[]> {
  const gitPath = async (flag: string) =>
    realpath(
      resolve(
        worktree.root,
        (await execGit(worktree.root, ["rev-parse", flag], 5000, signal)).trim(),
      ),
    );
  const [gitDir, commonDir] = await Promise.all([
    gitPath("--git-dir"),
    gitPath("--git-common-dir"),
  ]);
  const branchDir = dirname(worktree.branch);
  return [
    gitDir,
    join(commonDir, "objects"),
    join(commonDir, "refs", "heads", branchDir),
    join(commonDir, "logs", "refs", "heads", branchDir),
  ];
}

/**
 * Remove a child's worktree and branch when the child never changed it: no
 * commit past its base and no working-tree change. Used for a child that
 * stopped before it ran, so nothing can still refer to the checkout. Anything
 * else is kept, and so is a checkout that no longer matches its record.
 */
async function discardUnused(
  cwd: string,
  worktree: Awaited<ReturnType<typeof create>>,
): Promise<boolean> {
  if (!isManagedWorktreeBranch(worktree.branch) || !(await validate(cwd, worktree))) return false;
  const [head, status] = await Promise.all([
    execGit(worktree.root, ["rev-parse", "--verify", "HEAD^{commit}"], 5000),
    // A clean porcelain report normally omits ignored files, which Git
    // would silently remove together with an otherwise unused checkout.
    execGit(worktree.root, [...statusArgs, "--ignored=matching"], 10000),
  ]);
  if (head.trim() !== worktree.baseRef || status.length > 0) return false;
  if (!(await stillAt(cwd, worktree, worktree.baseRef))) return false;
  // Git runs its own status inside remove. Keep that final dirty-tree check,
  // but do not let it invoke a monitor that can switch HEAD after stillAt.
  await execGit(
    worktree.repositoryRoot,
    ["-c", "core.fsmonitor=false", "worktree", "remove", worktree.root],
    30000,
  );
  await execGit(worktree.repositoryRoot, ["branch", "-D", worktree.branch], 10000);
  return true;
}

export const subAgentWorktree = {
  create,
  validate,
  captureDelivery,
  commitPaths,
  discardUnused,
};
