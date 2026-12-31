import {
  DELIVERY_PAGE_SIZE,
  type ReviewDeliveryPage,
  type ReviewGitTarget,
} from "../shared/review.js";
import type { Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import {
  describeIgnoredFiles,
  isManagedWorktreeBranch,
  isRegenerableDirectory,
  readWorktreeFiles,
  WORKTREE_REMOVE_ARGS,
  type WorktreeFiles,
} from "@cjhyy/code-shell-capability-coding/git";
import {
  canonicalKey,
  canonicalPath,
  repositoryGit,
  RepositoryProgramsError,
} from "@cjhyy/code-shell-core/internal";

const execFileAsync = promisify(execFile);

export interface GitStatusEntry {
  /** XY status code per git porcelain v1 (e.g. " M", "??", "A ", "MM"). */
  code: string;
  path: string;
}

export interface GitStatus {
  branch: string | null;
  entries: GitStatusEntry[];
  clean: boolean;
  /** Not read: the folder's own Git configuration runs programs, and it is not trusted. */
  needsTrust?: boolean;
}

export interface GitBranches {
  isRepo: boolean;
  current: string | null;
  branches: string[];
}

export type StaleWorktreeSkipReason =
  | "dirty"
  | "ignored_files"
  | "unmerged_commits"
  | "base_unknown"
  | "inspect_failed"
  | "remove_failed"
  | "branch_delete_failed";

export interface StaleWorktreeCleanupSkipped {
  path: string;
  branch: string;
  reason: StaleWorktreeSkipReason;
  detail?: string;
}

export interface StaleWorktreeCleanupResult {
  removed: string[];
  skipped: StaleWorktreeCleanupSkipped[];
}

const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;

/** `trusted` decides for a folder that has no decision of its own to look up. */
async function gitRun(cwd: string, args: string[], trusted?: boolean): Promise<string> {
  // Status and diff are polled by multiple windows. An optional index refresh
  // can otherwise take index.lock while an actual stash or switch needs it.
  const command =
    args[0] === "status" || args[0] === "diff" ? ["--no-optional-locks", ...args] : args;
  const git = await repositoryGit(cwd, command, trusted);
  const { stdout } = await execFileAsync(git.file, git.args, {
    cwd,
    env: git.env,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    windowsHide: true,
  });
  return stdout;
}

/** Resolve a mounted directory to its canonical Git toplevel. A normal
 * non-repository directory returns null; execution failures remain observable
 * so Review can isolate and label them instead of silently dropping a repo. */
export async function getGitRepositoryRoot(cwd: string): Promise<string | null> {
  try {
    const root = (await gitRun(cwd, ["rev-parse", "--show-toplevel"])).trim();
    return root ? canonicalPath(root) : null;
  } catch (error) {
    const detail = gitErrorDetail(error);
    if (/not a git repository/i.test(detail)) return null;
    throw new Error(detail || "failed to resolve Git repository root", { cause: error });
  }
}

function gitErrorDetail(error: unknown): string {
  const candidate = error as { stderr?: unknown; message?: unknown };
  const stderr =
    typeof candidate?.stderr === "string"
      ? candidate.stderr
      : Buffer.isBuffer(candidate?.stderr)
        ? candidate.stderr.toString("utf8")
        : "";
  if (stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

/** Scan each diagnostic once, including when a helper emits a long error. */
function missingHeadRevision(detail: string): boolean {
  for (const [line] of detail.matchAll(/[^\r\n\u2028\u2029]+/g)) {
    if (/ambiguous argument 'HEAD'/i.test(line)) return true;
    const revision = /(?:bad|unknown) revision/i.exec(line);
    if (revision && /HEAD/i.test(line.slice(revision.index + revision[0].length))) return true;
  }
  return false;
}

export async function getGitStatus(cwd: string): Promise<GitStatus> {
  let branch: string | null;
  try {
    branch = (await gitRun(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {
    branch = null;
  }
  let raw: string;
  try {
    raw = await gitRun(cwd, ["status", "--porcelain=v1"]);
  } catch (error) {
    if (error instanceof RepositoryProgramsError)
      return { branch, entries: [], clean: false, needsTrust: true };
    // In a repository a failed status is unknown, not clean.
    return { branch, entries: [], clean: branch === null };
  }
  const entries: GitStatusEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const p = line.slice(3).trim();
    entries.push({ code, path: p });
  }
  return { branch, entries, clean: entries.length === 0 };
}

/** Review-only status variant: keep branch probing best-effort, but surface a
 * repository-local status failure so fan-in can label it without affecting
 * successful repositories. The legacy getGitStatus contract remains unchanged. */
export async function getGitStatusForReview(cwd: string, trusted?: boolean): Promise<GitStatus> {
  let branch: string | null;
  try {
    branch = (await gitRun(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {
    branch = null;
  }
  const raw = await gitRun(cwd, ["status", "--porcelain=v1"], trusted);
  const entries: GitStatusEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    entries.push({ code: line.slice(0, 2), path: line.slice(3).trim() });
  }
  return { branch, entries, clean: entries.length === 0 };
}

/** The base branch to diff against for "branch" review scope: main/master if
 *  present, else the upstream tracking branch, else empty (caller skips). */
export async function getGitBranchBase(cwd: string): Promise<string> {
  for (const cand of ["main", "master"]) {
    try {
      await gitRun(cwd, ["rev-parse", "--verify", `${cand}`]);
      return cand;
    } catch {
      // try next
    }
  }
  try {
    return (
      await gitRun(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    ).trim();
  } catch {
    return "";
  }
}

export async function getGitHead(cwd: string): Promise<Pick<GitBranches, "isRepo" | "current">> {
  // Distinguish "not a repo" from "fresh repo with no commits". The
  // abbrev-ref query fails on the latter too, so check is-inside-work-tree
  // first — that way a freshly init'd repo doesn't falsely report
  // isRepo: false.
  try {
    const inside = (await gitRun(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") return { isRepo: false, current: null };
  } catch {
    return { isRepo: false, current: null };
  }

  let current: string | null;
  try {
    current = (await gitRun(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {
    // No commits yet — keep isRepo: true with null current.
    current = null;
  }

  return { isRepo: true, current };
}

export async function getGitBranches(cwd: string): Promise<GitBranches> {
  const head = await getGitHead(cwd);
  if (!head.isRepo) return { ...head, branches: [] };

  let raw: string;
  try {
    raw = await gitRun(cwd, ["branch", "--format=%(refname:short)"]);
  } catch {
    raw = "";
  }
  const branches = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));

  return { ...head, branches };
}

async function switchLocalBranch(cwd: string, branch: string): Promise<GitBranches> {
  try {
    await gitRun(cwd, ["switch", "--no-overwrite-ignore", branch]);
  } catch (error) {
    // Preserve Git's list of local files for the branch picker.
    throw new Error(gitErrorDetail(error), { cause: error });
  }
  return getGitBranches(cwd);
}

export async function switchGitBranch(
  cwd: string,
  branch: string,
  beforeChange?: () => Promise<void>,
): Promise<GitBranches> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch is required");

  const before = await getGitBranches(cwd);
  if (!before.isRepo) throw new Error("Not a Git repository");
  if (!before.branches.includes(trimmed)) throw new Error(`Local branch not found: ${trimmed}`);

  await beforeChange?.();
  return switchLocalBranch(cwd, trimmed);
}

export async function stashAndSwitchGitBranch(
  cwd: string,
  branch: string,
  beforeChange?: () => Promise<void>,
): Promise<GitBranches> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch is required");

  const before = await getGitBranches(cwd);
  if (!before.isRepo) throw new Error("Not a Git repository");
  if (!before.branches.includes(trimmed)) throw new Error(`Local branch not found: ${trimmed}`);

  await beforeChange?.();
  const label = "CodeShell auto-stash before switching to " + trimmed + " " + randomUUID();
  await gitRun(cwd, ["stash", "push", "-u", "-m", label]);
  try {
    return await switchLocalBranch(cwd, trimmed);
  } catch (error) {
    let oid: string | undefined;
    try {
      // No changes may have been stashed, or another process may have
      // pushed a newer entry. Never pop someone else's work.
      const entries = await gitRun(cwd, ["stash", "list", "--format=%H %s"]);
      const own = entries.split("\n").find((line) => line.endsWith(label));
      if (!own) throw Error("stash not found", { cause: error });
      oid = own.split(" ")[0]!;
      if ((await getGitHead(cwd)).current !== before.current)
        throw Error("branch changed", { cause: error });
      await gitRun(cwd, ["stash", "apply", "--index", oid]);
    } catch {
      throw new Error(
        errorDetail(error) +
          "\n未能确认改动已恢复，请检查工作区和 git stash list。 " +
          (oid ?? label),
        { cause: error },
      );
    }
    // Git drops by reflog position. Another worktree can push between a tip
    // check and a drop, so keep the backup and identify it by its immutable ID.
    throw new Error(errorDetail(error) + "\n已恢复改动，暂存副本仍保留在 git stash list。 " + oid, {
      cause: error,
    });
  }
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolveCleanupBaseRef(
  root: string,
  rootBranch: string | null,
): Promise<string | null> {
  const candidates = [rootBranch, "main", "master", "origin/main", "origin/master"].filter(
    (ref): ref is string => !!ref,
  );
  const seen = new Set<string>();
  for (const ref of candidates) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    try {
      await gitRun(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function checkStaleWorktreeDeletion(
  root: string,
  wtPath: string,
  branch: string,
  rootBranch: string | null,
): Promise<{ ok: true } | { ok: false; reason: StaleWorktreeSkipReason; detail?: string }> {
  let files: WorktreeFiles;
  try {
    files = await readWorktreeFiles(wtPath);
  } catch (error) {
    return { ok: false, reason: "inspect_failed", detail: errorDetail(error) };
  }
  if (files.uncommitted) {
    return { ok: false, reason: "dirty" };
  }
  if (files.ignored.length > 0) {
    return { ok: false, reason: "ignored_files", detail: describeIgnoredFiles(files.ignored) };
  }

  const baseRef = await resolveCleanupBaseRef(root, rootBranch);
  if (!baseRef) {
    return { ok: false, reason: "base_unknown" };
  }

  let rawAhead: string;
  try {
    rawAhead = await gitRun(root, ["rev-list", "--count", `${baseRef}..${branch}`]);
  } catch (error) {
    return { ok: false, reason: "inspect_failed", detail: errorDetail(error) };
  }
  const ahead = Number.parseInt(rawAhead.trim() || "0", 10);
  if (!Number.isFinite(ahead)) {
    return { ok: false, reason: "inspect_failed", detail: `invalid ahead count: ${rawAhead}` };
  }
  if (ahead > 0) {
    return { ok: false, reason: "unmerged_commits", detail: `${ahead} commit(s)` };
  }

  return { ok: true };
}

/** Whether anything below the directory changed at or after `cutoff`. */
async function changedSince(directory: string, cutoff: number): Promise<boolean> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if ((await fs.lstat(entryPath)).mtimeMs >= cutoff) return true;
    if (!entry.isDirectory() || isRegenerableDirectory(entry.name)) continue;
    if (await changedSince(entryPath, cutoff)) return true;
  }
  return false;
}

/**
 * Remove all worktrees under <repo>/../.worktrees/ in which nothing changed
 * for `graceMinutes` and no Session works. Removes both the worktree and
 * its `<prefix>...` local branch (best-effort).
 *
 * Returns removed paths plus candidates kept for safety. Errors on
 * individual worktrees are swallowed — we always try the rest. The caller
 * decides scheduling (startup + periodic timer).
 */
export async function cleanupStaleWorktrees(
  repoRoot: string,
  graceMinutes: number,
  branchPrefix: string | undefined,
  /** The directories that Sessions work in at this moment. */
  workspacesInUse: () => string[],
): Promise<StaleWorktreeCleanupResult> {
  const result: StaleWorktreeCleanupResult = { removed: [], skipped: [] };
  if (!Number.isFinite(graceMinutes) || graceMinutes < 1) return result;
  let root: string;
  try {
    root = (await gitRun(repoRoot, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return result;
  }
  const worktreesDir = path.resolve(root, "..", ".worktrees");
  let entries: string[];
  try {
    entries = await fs.readdir(worktreesDir);
  } catch {
    return result;
  }

  const cutoff = Date.now() - graceMinutes * 60_000;
  let rootBranch: string | null;
  try {
    rootBranch = (await gitRun(root, ["branch", "--show-current"])).trim() || null;
  } catch {
    rootBranch = null;
  }

  const inUse = (wtPath: string, workspaces: string[]) => {
    const key = canonicalKey(wtPath);
    return workspaces.some((used) => used === key || used.startsWith(key + path.sep));
  };
  let workspaces: string[] | undefined;

  for (const name of entries) {
    const wtPath = path.join(worktreesDir, name);
    let mtime: number;
    try {
      const st = await fs.stat(wtPath);
      if (!st.isDirectory()) continue;
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    if (mtime >= cutoff) continue;

    // Capture and classify the branch before removing anything. Detached HEAD
    // and external/non-managed worktrees are left completely untouched.
    let branch: string;
    try {
      branch = (await gitRun(wtPath, ["branch", "--show-current"])).trim();
    } catch {
      branch = "";
    }
    if (!branch || !isManagedWorktreeBranch(branch, branchPrefix)) continue;
    if (rootBranch && branch === rootBranch) {
      continue;
    }

    // Still worked on, so not a candidate. The time checked above belongs to the
    // top directory and says nothing about the files further down.
    try {
      workspaces ??= workspacesInUse().map(canonicalKey);
      if (inUse(wtPath, workspaces) || (await changedSince(wtPath, cutoff))) continue;
    } catch (error) {
      result.skipped.push({
        path: wtPath,
        branch,
        reason: "inspect_failed",
        detail: errorDetail(error),
      });
      continue;
    }

    const guard = await checkStaleWorktreeDeletion(root, wtPath, branch, rootBranch);
    if (!guard.ok) {
      result.skipped.push({
        path: wtPath,
        branch,
        reason: guard.reason,
        detail: guard.detail,
      });
      continue;
    }

    try {
      // The checks take a while. A Session may have moved in since the first look.
      if (inUse(wtPath, workspacesInUse().map(canonicalKey))) continue;
      await gitRun(root, [...WORKTREE_REMOVE_ARGS, wtPath]);
      result.removed.push(wtPath);
    } catch (error) {
      result.skipped.push({
        path: wtPath,
        branch,
        reason: "remove_failed",
        detail: errorDetail(error),
      });
      continue;
    }

    if (!rootBranch || branch !== rootBranch) {
      try {
        await gitRun(root, ["branch", "-d", branch]);
      } catch (error) {
        const detail = errorDetail(error);
        console.warn("[worktree-cleanup] branch delete failed", {
          root,
          path: wtPath,
          branch,
          detail,
        });
        result.skipped.push({
          path: wtPath,
          branch,
          reason: "branch_delete_failed",
          detail,
        });
      }
    }
  }

  return result;
}

/**
 * Unified diff for the working tree (vs HEAD). If `file` is provided,
 * limits to that path. Falls back to staged-only if working tree is
 * clean but index has changes.
 */
/**
 * Which uncommitted changes to diff:
 *   unstaged — worktree vs index (`git diff`)
 *   staged   — index vs HEAD (`git diff --cached`)
 *   all      — worktree vs HEAD, staged + unstaged combined (`git diff HEAD`)
 * The review panel's 未暂存 / 已暂存 / 全部未提交 scopes map to these. Default
 * "all" so legacy callers get the most complete diff.
 */
export type GitDiffMode = "unstaged" | "staged" | "all";

export async function getGitDiff(
  cwd: string,
  file?: string | string[],
  mode: GitDiffMode = "all",
): Promise<string> {
  if (Array.isArray(file)) {
    const chunks = await Promise.all(file.map((f) => getGitDiffForFile(cwd, f, mode)));
    return chunks.filter((chunk) => chunk.trim()).join("\n");
  }
  if (file) return getGitDiffForFile(cwd, file, mode);

  const base = ["diff", "--no-color", "--unified=3"];
  // The git args differ PER MODE — that's the whole point of the scope chips.
  // staged → --cached (index vs HEAD); all → HEAD (worktree vs HEAD);
  // unstaged → bare diff (worktree vs index).
  const args =
    mode === "staged" ? [...base, "--cached"] : mode === "all" ? [...base, "HEAD"] : base;
  try {
    return await gitRun(cwd, args);
  } catch {
    return "";
  }
}

/** Review includes untracked files and unborn repositories. Incomplete snapshots
 * fail visibly so a size limit or unreadable path cannot look like a clean repo.
 * Keep this separate from the legacy inspector's best-effort diff contract. */
export async function getGitDiffForReview(
  cwd: string,
  mode: GitDiffMode = "all",
  trusted?: boolean,
): Promise<string> {
  const maxFiles = 512;
  const maxFileBytes = 2 * 1024 * 1024;
  const maxContentBytes = 8 * 1024 * 1024;
  const maxDiffBytes = 8 * 1024 * 1024;
  const run = async (args: string[]): Promise<string> => {
    const git = await repositoryGit(cwd, ["--no-optional-locks", ...args], trusted);
    try {
      const { stdout } = await execFileAsync(git.file, git.args, {
        cwd,
        env: git.env,
        maxBuffer: maxDiffBytes,
        timeout: 30_000,
        windowsHide: true,
      });
      return stdout;
    } catch (error) {
      if ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("Review diff exceeds the 8 MiB size limit", { cause: error });
      }
      throw error;
    }
  };
  if (await run(["ls-files", "--unmerged", "-z"])) {
    throw new Error("Resolve merge conflicts before reviewing uncommitted changes");
  }
  const base = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=3",
  ];
  const args =
    mode === "staged"
      ? [...base, "--cached", "--"]
      : mode === "all"
        ? [...base, "HEAD", "--"]
        : [...base, "--"];
  let trackedDiff: string;
  let unborn = false;
  try {
    trackedDiff = await run(args);
  } catch (error) {
    if (mode !== "all" || !missingHeadRevision(gitErrorDetail(error))) throw error;
    // Only an absent branch ref is unborn. A broken ref or missing object must
    // remain observable rather than being mistaken for a fresh repository.
    const headRef = (await run(["symbolic-ref", "--quiet", "HEAD"])).trim();
    try {
      await run(["show-ref", "--verify", "--quiet", headRef]);
    } catch (refError) {
      if ((refError as { code?: unknown }).code !== 1) throw error;
      unborn = true;
    }
    if (!unborn) throw error;
    trackedDiff = "";
  }

  let diffBytes = Buffer.byteLength(trackedDiff);
  let fileCount = (trackedDiff.match(/^diff --git /gm) ?? []).length;
  const assertDiffLimits = () => {
    if (fileCount > maxFiles) throw new Error(`Review diff exceeds the ${maxFiles} file limit`);
    if (diffBytes > maxDiffBytes) throw new Error("Review diff exceeds the 8 MiB size limit");
  };
  assertDiffLimits();
  if (mode === "staged") return trackedDiff;

  // NUL separators preserve spaces, Unicode, tabs, and newlines in filenames.
  const untracked = (await run(["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean);
  const tracked = unborn
    ? (await run(["ls-files", "--cached", "-z"])).split("\0").filter(Boolean)
    : [];
  const additions = [...new Set([...tracked, ...untracked])];
  fileCount += additions.length;
  assertDiffLimits();
  if (!additions.length) return trackedDiff;

  const root = await fs.realpath(cwd);
  const trackedPaths = new Set(tracked);
  const { constants } = await import("node:fs");
  const chunks = [trackedDiff];
  let contentBytes = 0;
  // A bounded read also protects against a file growing after lstat. Reuse the
  // buffer while processing sequentially to bound Main-process memory and I/O.
  const readBuffer = Buffer.alloc(maxFileBytes + 1);
  const quotePath = (value: string): string =>
    '"' +
    [...Buffer.from(value)]
      .map((byte) =>
        byte === 34 || byte === 92
          ? `\\${String.fromCharCode(byte)}`
          : byte < 32 || byte >= 127
            ? `\\${byte.toString(8).padStart(3, "0")}`
            : String.fromCharCode(byte),
      )
      .join("") +
    '"';

  for (const file of additions) {
    try {
      const absolute = path.resolve(root, file);
      const relative = path.relative(root, absolute);
      if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        throw new Error("path escapes the repository");
      }
      // Do not follow a symlink in any containing directory. Git ordinarily
      // lists the link itself, but the worktree may change during collection.
      const parent = path.dirname(absolute);
      let stat: Stats;
      try {
        stat = await fs.lstat(absolute);
      } catch (error) {
        // Against an empty tree, a staged addition removed from the worktree
        // has no final content. Missing untracked files remain an error.
        if (trackedPaths.has(file) && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if ((await fs.realpath(parent)) !== parent) {
        throw new Error("parent directory is a symbolic link");
      }
      if (stat.size > maxFileBytes) throw new Error("file exceeds the 2 MiB content limit");
      let content: Buffer;
      let fileMode: string;
      if (stat.isSymbolicLink()) {
        content = await fs.readlink(absolute, { encoding: "buffer" });
        fileMode = "120000";
      } else if (stat.isFile()) {
        const handle = await fs.open(
          absolute,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
            throw new Error("file changed while collecting the review diff");
          }
          let length = 0;
          while (length < readBuffer.length) {
            const { bytesRead } = await handle.read(
              readBuffer,
              length,
              readBuffer.length - length,
              null,
            );
            if (!bytesRead) break;
            length += bytesRead;
          }
          content = readBuffer.subarray(0, length);
        } finally {
          await handle.close();
        }
        fileMode = stat.mode & 0o111 ? "100755" : "100644";
      } else {
        throw new Error("unsupported file type; review requires a regular file or symbolic link");
      }
      if (content.length > maxFileBytes) throw new Error("file exceeds the 2 MiB content limit");
      contentBytes += content.length;
      if (contentBytes > maxContentBytes)
        throw new Error("new file content exceeds the 8 MiB limit");

      const oldPath = quotePath(`a/${file}`);
      const newPath = quotePath(`b/${file}`);
      const patch = [`diff --git ${oldPath} ${newPath}`, `new file mode ${fileMode}`];
      let text: string | undefined;
      if (!content.includes(0)) {
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
        } catch {
          // Invalid UTF-8 is binary content, just like a NUL-containing file.
        }
      }
      if (text === undefined) {
        patch.push(`Binary files /dev/null and ${newPath} differ`);
      } else if (text.length) {
        const terminated = text.endsWith("\n");
        let lineCount = terminated ? 0 : 1;
        for (let index = 0; index < text.length; index++) {
          if (text.charCodeAt(index) === 10) lineCount++;
        }
        patch.push("--- /dev/null", `+++ ${newPath}`, `@@ -0,0 +1,${lineCount} @@`);
        patch.push("+" + (terminated ? text.slice(0, -1) : text).replace(/\n/g, "\n+"));
        if (!terminated) patch.push("\\ No newline at end of file");
      }
      const chunk = patch.join("\n") + "\n";
      diffBytes += Buffer.byteLength(chunk) + 1;
      assertDiffLimits();
      chunks.push(chunk);
    } catch (error) {
      throw new Error(
        `Cannot collect Review diff for ${quotePath(file)}: ${gitErrorDetail(error)}`,
        {
          cause: error,
        },
      );
    }
  }
  return chunks.filter(Boolean).join("\n");
}

/**
 * Unified diff for a committed range (e.g. "HEAD~1..HEAD" or "main...HEAD"),
 * optionally limited to one file (TODO 2.3a — committed/branch review scopes).
 */
export async function getGitRangeDiff(
  cwd: string,
  range: string,
  file?: string,
  trusted?: boolean,
): Promise<string> {
  if (typeof range !== "string" || !range) return "";
  const args = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=3",
    range,
    "--",
  ];
  if (file) args.push(file);
  return gitRun(cwd, args, trusted);
}

/** Resolve endpoints alongside the patch. A detached checkout has no branch. */
export async function getReviewCheckout(cwd: string) {
  const branch = (await gitRun(cwd, ["branch", "--show-current"])).trim() || null;
  try {
    const head = (await gitRun(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    return { branch, head };
  } catch (error) {
    if (branch) {
      try {
        await gitRun(cwd, ["show-ref", "--verify", "--quiet", "refs/heads/" + branch]);
      } catch (missing) {
        if ((missing as { code?: number }).code === 1) return { branch, head: "EMPTY" };
      }
    }
    throw error;
  }
}

export async function getReviewCommitTarget(
  cwd: string,
  branch: string | null,
  commit: string,
): Promise<ReviewGitTarget> {
  const [headRef, baseRef = "EMPTY"] = (
    await gitRun(cwd, ["rev-list", "--parents", "-1", commit, "--"])
  )
    .trim()
    .split(" ");
  if (!headRef) throw new Error("Cannot resolve review commit");
  return { branch, baseRef, headRef };
}

export async function getReviewMergeBase(cwd: string, base: string, head: string) {
  if (!base || base.startsWith("-")) throw new Error("No branch base is available for review");
  return (await gitRun(cwd, ["merge-base", base, head])).trim();
}

/** A rename occupies one slot. Both paths must travel together into a page. */
function deliveryFiles(raw: string) {
  const fields = raw.split("\0");
  const files: Array<{ status: string; paths: string[] }> = [];
  for (let i = 0; i < fields.length - 1; ) {
    const status = fields[i++]!;
    const paths = [fields[i++]!];
    if (/^[RC]/.test(status)) paths.push(fields[i++]!);
    if (!status || paths.some((path) => !path)) throw new Error("Incomplete Git file list");
    files.push({ status, paths });
  }
  return files;
}

/** Resolve the entire manifest first. A large archive can exceed the patch
 * budget even when the user wants to see only a few source files. */
export async function getTaskGitRangeDiff(
  cwd: string,
  baseRef: string,
  headRef: string,
  page?: ReviewDeliveryPage,
  trusted?: boolean,
) {
  for (const ref of [baseRef, headRef]) {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(ref)) throw new Error("Invalid delivery commit");
    try {
      await gitRun(cwd, ["cat-file", "-e", `${ref}^{commit}`]);
    } catch {
      throw new Error(
        `The task's recorded commits are no longer in ${cwd}. Its branch was probably ` +
          "deleted and Git has since removed the commits, so this delivery can no longer be reviewed.",
      );
    }
  }
  const range = `${baseRef}..${headRef}`;
  const flags = ["diff", "--find-renames", "--no-ext-diff", "--no-textconv", "--no-relative"];
  const manifest = [...flags, "--name-status", "-z", range, "--"];
  const patch = [
    ...flags,
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=3",
    range,
    "--",
  ];
  const files = deliveryFiles(await gitRun(cwd, manifest, trusted));
  const totalFiles = files.length;
  if (!page) return { diff: await gitRun(cwd, patch, trusted), totalFiles };

  const selected = files.filter(({ status, paths }) => {
    const matches = status === "D" && paths[0]!.includes(page.path);
    return page.filter === "all" || (page.filter === "only" ? matches : !matches);
  });
  const batch = selected.slice(page.offset, page.offset + (page.single ? 1 : DELIVERY_PAGE_SIZE));
  const counts = {
    offset: page.offset,
    shown: batch.length,
    matches: selected.length,
    deletions: files.filter((file) => file.status === "D").length,
  };
  if (!batch.length) return { totalFiles, page: counts, diff: "" };
  // The renderer supplies only a filter. Use paths from Git, with literal
  // semantics, and check for directory matches or changed rename detection.
  let bytes = 0;
  async function readBatch(group: typeof batch): Promise<string> {
    const names = group.flatMap((file) => file.paths);
    const paths = names.map((path) => ":(top,literal)" + path);
    let actual = deliveryFiles(await gitRun(cwd, [...manifest, ...paths], trusted));
    if (actual.length > group.length) {
      // A file at one endpoint can be a directory at the other. Its literal
      // path selects all descendants. If only some belong on this page,
      // read the parent separately, preserving manifest order and rename pairs.
      const hasChildren = (name: string) => names.some((other) => other.startsWith(name + "/"));
      const parent = group.findIndex((file) => file.paths.some(hasChildren));
      if (parent >= 0 && group.length > 1) {
        const split = parent === 0 ? 1 : parent;
        return (await readBatch(group.slice(0, split))) + (await readBatch(group.slice(split)));
      }
      for (const name of names) {
        if (!hasChildren(name)) paths.push(":(exclude,top,literal)" + name + "/");
      }
      actual = deliveryFiles(await gitRun(cwd, [...manifest, ...paths], trusted));
    }
    if (JSON.stringify(actual) !== JSON.stringify(group))
      throw new Error("Git returned different file identities for this page");
    const diff = await gitRun(cwd, [...patch, ...paths], trusted);
    // Git prints a type transition as a deletion followed by an addition.
    const sections = group.length + group.filter((file) => file.status === "T").length;
    if ((diff.match(/^diff --git /gm) ?? []).length !== sections)
      throw new Error("Incomplete Git patch for this page");
    bytes += Buffer.byteLength(diff);
    if (bytes > MAX_GIT_OUTPUT_BYTES)
      throw new Error("This page exceeds the 32 MiB Git patch limit");
    return diff;
  }
  try {
    return { totalFiles, page: counts, diff: await readBatch(batch) };
  } catch (error) {
    // A failed page must not erase counts or prevent access to later files.
    const pageError =
      (error as { code?: string }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ? "This page exceeds the 32 MiB Git patch limit"
        : gitErrorDetail(error);
    return { totalFiles, page: { ...counts, shown: 0 }, diff: "", pageError };
  }
}

/** A selected commit's own patch, including a root commit's additions. The
 * first-parent view keeps merge commits consistent with ordinary commit review. */
export async function getGitCommitDiff(cwd: string, commit = "HEAD"): Promise<string> {
  return gitRun(cwd, [
    "show",
    "--format=",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=3",
    "--root",
    "--first-parent",
    commit,
    "--",
  ]);
}

/** One recent commit, for the review panel's 提交 submenu. */
export interface GitCommit {
  hash: string;
  /** Abbreviated hash for display. */
  shortHash: string;
  subject: string;
  /** Relative author date, e.g. "2 小时前" → git's own "2 hours ago". */
  relativeDate: string;
}

/**
 * The most recent commits (default 20) for the 提交 submenu. Selecting one
 * diffs `<hash>^..<hash>` (that commit's own change). Uses NUL/RS separators so
 * subjects with any character parse cleanly.
 */
export async function getGitRecentCommits(cwd: string, limit = 20): Promise<GitCommit[]> {
  const n = Math.max(1, Math.min(100, Math.floor(limit)));
  try {
    // %x1f = unit separator (between fields), %x1e = record separator (between commits).
    const raw = await gitRun(cwd, [
      "log",
      `-${n}`,
      "--no-color",
      "--pretty=format:%H%x1f%h%x1f%s%x1f%ar%x1e",
    ]);
    return raw
      .split("\x1e")
      .map((rec) => rec.replace(/^\n/, ""))
      .filter((rec) => rec.trim())
      .map((rec) => {
        const [hash, shortHash, subject, relativeDate] = rec.split("\x1f");
        return {
          hash: hash ?? "",
          shortHash: shortHash ?? "",
          subject: subject ?? "",
          relativeDate: relativeDate ?? "",
        };
      })
      .filter((c) => c.hash);
  } catch {
    return [];
  }
}

async function getGitDiffForFile(
  cwd: string,
  file: string,
  mode: GitDiffMode = "all",
): Promise<string> {
  const base = ["diff", "--no-color", "--unified=3"];
  const args =
    mode === "staged"
      ? [...base, "--cached", "--", file]
      : mode === "all"
        ? [...base, "HEAD", "--", file]
        : [...base, "--", file];
  try {
    const out = await gitRun(cwd, args);
    if (out.trim()) return out;
  } catch {
    // fall through
  }
  // Untracked files have no diff in any mode — synthesize one so they still
  // show (unless we're looking only at staged, where an untracked file by
  // definition has nothing).
  if (mode !== "staged" && (await isUntrackedFile(cwd, file))) {
    return syntheticUntrackedDiff(cwd, file);
  }
  return "";
}

async function isUntrackedFile(cwd: string, file: string): Promise<boolean> {
  try {
    await gitRun(cwd, ["ls-files", "--error-unmatch", "--", file]);
    return false;
  } catch {
    // Not tracked. Only show a synthetic diff for files that actually exist.
  }
  const abs = path.resolve(cwd, file);
  const root = path.resolve(cwd);
  if (!abs.startsWith(root + path.sep) && abs !== root) return false;
  try {
    const stat = await fs.stat(abs);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function syntheticUntrackedDiff(cwd: string, file: string): Promise<string> {
  const abs = path.resolve(cwd, file);
  let text: string;
  try {
    text = await fs.readFile(abs, "utf-8");
  } catch {
    return "";
  }
  if (text.includes("\0")) {
    return [
      `diff --git a/${file} b/${file}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${file}`,
      "@@ -0,0 +1 @@",
      "+(binary file)",
      "",
    ].join("\n");
  }
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const count = lines.length === 1 && lines[0] === "" ? 0 : lines.length;
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${count} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

/**
 * Undo (revert) edits to the given paths in the working tree.
 *
 * For tracked files modified vs HEAD: `git restore --source=HEAD -- <path>`
 * — overwrites the working copy with the index-or-HEAD version, which
 * is what the user almost always means by "undo this edit".
 *
 * For untracked / newly-created files, a successful empty listing permits
 * removal of that one file. We never `rm` a
 * tracked file — that would be surprising and easy to recover the
 * wrong direction from.
 *
 * Returns a per-path result so the renderer can surface partial
 * failures rather than aborting the whole batch on one bad apple.
 */
export interface UndoFilesResult {
  path: string;
  ok: boolean;
  action: "restore" | "remove" | "skip";
  error?: string;
}

// A missing parent is valid for a tracked file deleted with its directory.
// Verify its nearest existing ancestor before Git recreates the path.
async function assertUndoParent(root: string, parent: string): Promise<void> {
  for (let current = parent; ; current = path.dirname(current)) {
    try {
      if (path.relative(current, await fs.realpath(current)) !== "") {
        throw Error("refused: undo path contains a redirected directory");
      }
      return;
    } catch (error) {
      if (current === root || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling symlink is not a missing directory.
      const entry = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (entry)
        throw Error("refused: undo path contains an unavailable directory", { cause: error });
    }
  }
}

export async function undoFiles(
  cwd: string,
  paths: string[],
  beforeChange?: () => Promise<void>,
): Promise<UndoFilesResult[]> {
  const root = await fs.realpath(cwd);
  const results: UndoFilesResult[] = [];
  for (const file of paths) {
    let action: UndoFilesResult["action"] = "skip";
    try {
      const rel = path.relative(cwd, path.resolve(cwd, file));
      const components = rel.split(path.sep);
      if (
        !rel ||
        components[0] === ".." ||
        path.isAbsolute(rel) ||
        components.some((part) => part.toLowerCase() === ".git")
      ) {
        throw Error("refused: undo requires a file inside the worktree");
      }
      const absolute = path.join(root, rel);
      const parent = path.dirname(absolute);
      await assertUndoParent(root, parent);
      // No matches mean untracked. A Git failure must leave the file intact.
      const literal = rel.split(path.sep).join("/");
      const tracked = await gitRun(root, ["--literal-pathspecs", "ls-files", "-z", "--", literal]);
      if (tracked && tracked !== literal + "\0") throw Error("refused: undo requires one file");
      const entry = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (entry && !entry.isFile() && !entry.isSymbolicLink())
        throw Error("refused: undo requires a file");
      await assertUndoParent(root, parent);
      await beforeChange?.();
      if (tracked) {
        action = "restore";
        const restore = ["restore", "--source=HEAD", "--worktree", "--", literal];
        await gitRun(root, ["--literal-pathspecs", ...restore]);
      } else {
        action = "remove";
        await fs.unlink(absolute).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      results.push({ path: file, ok: true, action });
    } catch (error) {
      results.push({
        path: file,
        ok: false,
        action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
