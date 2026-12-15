import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createWorktree } from "./crud.js";
import { execGit } from "./git-exec.js";
import { findMainWorktreeRoot, listWorktreesFast } from "./query.js";
import { DEFAULT_WORKTREE_BRANCH_PREFIX } from "./slug.js";
import { subAgentWorktree } from "./subagent.js";

async function identity(path: string) {
  const st = await lstat(path, { bigint: true });
  if (!st.isDirectory() || (await realpath(path)) !== path)
    throw new Error("Task directory changed");
  return [st.dev, st.ino].join(":");
}
const head = async (root: string, signal: AbortSignal) =>
  (await execGit(root, ["rev-parse", "--verify", "HEAD^{commit}"], 5000, signal)).trim();

/** A new checkout, never a caller-selected directory. Its range says nothing
 * about commands run elsewhere or authorship of individual commits. */
export async function createShellWorkspace(
  cwd: string,
  attempt: Readonly<{ sessionId: string; shellId: string; workRef: string; startedAt: number }>,
  signal: AbortSignal,
) {
  const owner = createHash("sha256")
    .update(
      JSON.stringify([attempt.sessionId, attempt.shellId, attempt.workRef, attempt.startedAt]),
    )
    .digest("hex");
  const reason = "codeshell-shell-" + owner;
  const repositoryRoot = await realpath(await findMainWorktreeRoot(cwd, signal));
  const repository = await identity(repositoryRoot);
  const common = join(repositoryRoot, ".git");
  const store = await identity(common);
  const baseRef = await head(cwd, signal);
  const created = await createWorktree(repositoryRoot, "shell-" + owner.slice(8, 24), owner, {
    baseRef,
    // commitPaths grants write access to the ref's parent for .lock files.
    // Do not share that directory with other tasks.
    prefix: DEFAULT_WORKTREE_BRANCH_PREFIX + "shell-" + owner.slice(24, 40),
    checkoutOnly: true,
    lockReason: reason,
    signal,
  });
  const root = created.worktreePath;
  const branch = created.worktreeBranch;
  const tree = { root, repositoryRoot, branch, baseRef };
  const ownsLock = async (check?: AbortSignal) => {
    const entries = await listWorktreesFast(repositoryRoot, { signal: check });
    return entries.find((entry) => entry.path === root)?.taskLock === reason;
  };
  let releasing: Promise<void> | undefined;
  const release = () => (releasing ??= unlock());
  async function unlock() {
    if (
      (await identity(repositoryRoot)) === repository &&
      (await identity(common)) === store &&
      (await ownsLock())
    )
      await execGit(repositoryRoot, ["worktree", "unlock", root], 5000);
  }
  try {
    const checkout = await identity(root);
    const writableRoots = await subAgentWorktree.commitPaths(tree, signal);
    const admin = writableRoots[0]!;
    const metadata = await identity(admin);
    async function verify(check: AbortSignal) {
      const [entries, repoId, storeId, rootId, adminId, gitDir] = await Promise.all([
        listWorktreesFast(repositoryRoot, { signal: check }),
        identity(repositoryRoot),
        identity(common),
        identity(root),
        identity(admin),
        execGit(root, ["rev-parse", "--absolute-git-dir"], 5000, check),
      ]);
      const owners = entries.filter((entry) => entry.branch === branch);
      if (
        owners.length !== 1 ||
        owners[0]?.path !== root ||
        owners[0].taskLock !== reason ||
        repoId !== repository ||
        storeId !== store ||
        rootId !== checkout ||
        adminId !== metadata ||
        gitDir.trim() !== admin ||
        !(await subAgentWorktree.validate(cwd, tree, check))
      )
        throw new Error("Task checkout or owner changed");
    }
    const status = (check: AbortSignal) =>
      execGit(
        root,
        [
          "--no-optional-locks",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        10000,
        check,
      );
    async function snapshot(check: AbortSignal, authorize: () => Promise<void>) {
      await verify(check);
      const now = await head(root, check);
      const before = await status(check);
      await execGit(root, ["merge-base", "--is-ancestor", baseRef, now], 5000, check);
      // The Host round trip is asynchronous. The same reservation and refs
      // must still exist after it, before we issue either start or finish.
      await authorize();
      await verify(check);
      if (
        (await status(check)) !== before ||
        (await head(root, check)) !== now ||
        !(await ownsLock(check))
      )
        throw new Error("Task checkout changed during capture");
      return { headRef: now, hasUncommittedChanges: before.length !== 0 };
    }
    return {
      root,
      writableRoots,
      release,
      async verifyStart(check: AbortSignal, authorize: () => Promise<void>) {
        const start = await snapshot(check, authorize);
        if (
          start.headRef !== baseRef ||
          start.hasUncommittedChanges ||
          (await head(cwd, check)) !== baseRef
        )
          throw new Error("Task checkout did not start clean at the selected commit");
      },
      async capture(check: AbortSignal, authorize: () => Promise<void>) {
        const end = await snapshot(check, authorize);
        if (end.headRef === baseRef) return;
        return { ...tree, ...end };
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
