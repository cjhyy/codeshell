import {
  copyFileSync,
  constants,
  realpathSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  buildSandboxEnv,
  defaultShellBinary,
  mergeShellEnv,
  safeSpawnShell,
  type SandboxBackend,
} from "@cjhyy/code-shell-core/extension";
import {
  execGit,
  execGitSync,
  gitErrorMessage,
  gitOutput,
  WORKTREE_REMOVE_ARGS,
} from "./git-exec.js";
import { describeIgnoredFiles, readWorktreeFilesSync } from "./local-files.js";
import {
  assertBranchNotCheckedOut,
  currentBranch,
  findGitRoot,
  listWorktreesFast,
} from "./query.js";
import { applyPrefix, isManagedWorktreeBranch, validateWorktreeSlug } from "./slug.js";

export interface WorktreeSession {
  originalCwd: string;
  worktreePath: string;
  worktreeName: string;
  worktreeBranch: string;
  originalBranch?: string;
  /** Immutable commit used to create the branch. Safe for later ahead checks. */
  baseRef?: string;
  /** User-facing ref selector (`head`, `fresh`, or an explicit ref). */
  baseRefLabel?: string;
  /** Gitignored files copied from `.worktreeinclude` / DriveAgent include patterns. */
  includedFiles?: string[];
  sessionId: string;
  createdAt: number;
}

/** Per-platform setup/cleanup scripts (a project's localEnvironment). */
export interface PlatformScripts {
  default?: string;
  macos?: string;
  linux?: string;
  windows?: string;
}

export interface CreateWorktreeOptions {
  prefix?: string;
  signal?: AbortSignal;
  /** Create only the Git checkout, without shared dependencies or ignored files. */
  checkoutOnly?: boolean;
  /** Reserve a fresh task checkout atomically with creation. */
  lockReason?: string;
  /** `head`, `fresh` (local origin/HEAD), or an explicit git ref. */
  baseRef?: string;
  /** Extra gitignore-style patterns, combined with a root `.worktreeinclude`. */
  include?: string[];
}

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

/** What one `createWorktree` call created. Its branch is the proof of ownership. */
export type CreatedWorktree = Required<
  Pick<WorktreeSession, "worktreePath" | "worktreeBranch" | "baseRef">
>;

/**
 * Undo one `createWorktree` call, and nothing else. Call it only once that
 * call created `worktreeBranch`: git refuses to create a branch twice, so a
 * checkout registered on this branch at this path can only be ours. Any other
 * directory or registration at the path belongs to someone else and stays.
 *
 * A checkout that already holds commits is kept too. Never runs `git worktree
 * prune`, which would also drop unrelated worktrees whose directory is away.
 *
 * Returns why something was kept, or undefined when everything was undone.
 */
export async function cleanupAbortedWorktree(
  gitRoot: string,
  created: CreatedWorktree,
): Promise<string | undefined> {
  const { worktreePath, worktreeBranch, baseRef } = created;
  const registered = async () => {
    const entries = await listWorktreesFast(gitRoot);
    // The main checkout is always listed; an empty list means git failed.
    if (entries.length === 0) throw new Error("cannot list worktrees");
    return entries.find((entry) => entry.branch === worktreeBranch);
  };
  const remove = () => execGit(gitRoot, ["worktree", "remove", worktreePath, "--force"], 30_000);
  try {
    const entry = await registered();
    if (entry) {
      if (canonicalChild(entry.path) !== canonicalChild(worktreePath)) {
        return `branch ${worktreeBranch} is checked out at ${entry.path}`;
      }
      if (!baseRef.startsWith(entry.head)) {
        return `${worktreePath} (branch ${worktreeBranch}) was kept because it has new commits`;
      }
      try {
        await remove();
      } catch (error) {
        // An interrupted `worktree add` may have unwound itself meanwhile, or
        // left a checkout too incomplete for git to remove. A lock is someone
        // else's claim, so git's refusal stands.
        if (await registered()) {
          if (await isWorktreeLocked(gitRoot, worktreePath)) throw error;
          await rm(worktreePath, { recursive: true, force: true });
          await remove();
        }
      }
    }
    // Compare-and-delete: a branch that moved since creation is kept.
    await execGit(gitRoot, ["update-ref", "-d", `refs/heads/${worktreeBranch}`, baseRef], 10_000);
    return undefined;
  } catch (error) {
    return `${worktreePath} or branch ${worktreeBranch} was kept: ${gitErrorMessage(error)}`;
  }
}

/**
 * A killed `git worktree add` unregisters itself, but the checkout it started
 * can write some more files, which would block the same name for good. Only for
 * a path that did not exist before that command. A registered worktree, or a
 * directory with its own `.git`, belongs to someone else and stays.
 */
async function removeInterruptedCheckout(gitRoot: string, worktreePath: string): Promise<void> {
  const entries = await listWorktreesFast(gitRoot);
  if (entries.length === 0 || entries.some((entry) => entry.path === worktreePath)) return;
  if (lstatSync(join(worktreePath, ".git"), { throwIfNoEntry: false })) return;
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
}

/** Git records real paths; the last component may not exist any more. */
function canonicalChild(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Pick the setup/cleanup script for the running platform, falling back to
 * `default`. Empty/whitespace-only scripts are treated as absent so a project
 * can leave a platform key blank without spawning an empty shell. `platform`
 * defaults to `process.platform` so callers usually omit it; tests pass a
 * fixed value.
 */
export function selectPlatformScript(
  scripts: PlatformScripts | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!scripts) return undefined;
  const key = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
  // A blank platform key shouldn't shadow a real `default` — fall through.
  const platformScript = scripts[key]?.trim() ? scripts[key] : undefined;
  const candidate = platformScript ?? scripts.default;
  const trimmed = candidate?.trim();
  return trimmed ? candidate : undefined;
}

/** Tail of the pending creations per canonical repository root. */
const creationQueues = new Map<string, Promise<void>>();

/**
 * Run one worktree creation at a time per repository. The prechecks and the
 * rollback below assume that an absent branch/path seen by this call stays
 * this call's to create; two concurrent identical requests would otherwise
 * both pass the prechecks, and the loser's rollback would force-remove the
 * winner's worktree, branch and uncommitted files.
 */
async function withRepositoryCreationLock<T>(gitRoot: string, run: () => Promise<T>): Promise<T> {
  const previous = creationQueues.get(gitRoot) ?? Promise.resolve();
  let release!: () => void;
  const tail = previous.then(
    () => new Promise<void>((resolveRelease) => (release = resolveRelease)),
  );
  creationQueues.set(gitRoot, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (creationQueues.get(gitRoot) === tail) creationQueues.delete(gitRoot);
  }
}

/**
 * Create an isolated git worktree for an agent session.
 */
export async function createWorktree(
  cwd: string,
  slug: string,
  sessionId: string,
  opts: CreateWorktreeOptions = {},
): Promise<WorktreeSession> {
  validateWorktreeSlug(slug);
  throwIfAborted(opts.signal);

  const gitRoot = await findGitRoot(cwd);
  throwIfAborted(opts.signal);
  return await withRepositoryCreationLock(gitRoot, () =>
    createWorktreeLocked(cwd, gitRoot, slug, sessionId, opts),
  );
}

async function createWorktreeLocked(
  cwd: string,
  gitRoot: string,
  slug: string,
  sessionId: string,
  opts: CreateWorktreeOptions,
): Promise<WorktreeSession> {
  throwIfAborted(opts.signal);
  const branchName = applyPrefix(opts.prefix, slug, sessionId);
  const worktreesDir = resolve(gitRoot, "..", ".worktrees");
  // Git records real paths. A symlinked parent kept here would make every later
  // comparison miss: the lock, the rollback and who else uses the worktree.
  const worktreePath = canonicalChild(join(worktreesDir, `${slug}-${sessionId.slice(0, 8)}`));
  await assertBranchNotCheckedOut(gitRoot, branchName);
  if (await gitRefExists(gitRoot, `refs/heads/${branchName}`)) {
    throw new Error(`branch ${branchName} already exists`);
  }
  // `git worktree add` accepts an existing empty directory; a rollback puts it back.
  const worktreePathPreexisted = existsSync(worktreePath);
  if (opts.checkoutOnly || opts.lockReason) {
    const parent = lstatSync(worktreesDir, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error("Unsafe worktree parent");
    if (lstatSync(worktreePath, { throwIfNoEntry: false }))
      throw new Error("Task checkout already exists");
  }
  throwIfAborted(opts.signal);

  const originalBranch = await currentBranch(gitRoot);
  throwIfAborted(opts.signal);
  const resolvedBase = await resolveWorktreeBase(
    gitRoot,
    opts.baseRef,
    originalBranch,
    opts.signal,
  );
  throwIfAborted(opts.signal);

  // Create the branch on its own first. This fails if the branch exists, even
  // when another process created it since the check above, so from here on the
  // branch is ours and tells a rollback which checkout is ours.
  await execGit(gitRoot, ["branch", "--no-track", branchName, resolvedBase.commit], 10_000);
  let interrupted = false;
  // The argv form keeps branchName/worktreePath as literal positional
  // arguments even if a future caller bypasses validateWorktreeSlug.
  try {
    await execGit(
      gitRoot,
      [
        "worktree",
        "add",
        ...(opts.lockReason ? ["--lock", "--reason", opts.lockReason] : []),
        worktreePath,
        branchName,
      ],
      30_000,
      opts.signal,
      true,
    ).catch((error) => {
      interrupted = opts.signal?.aborted === true || error?.code === "ETIMEDOUT";
      throw error;
    });
    throwIfAborted(opts.signal);

    let includedFiles: string[] = [];
    if (!opts.checkoutOnly) {
      // Symlink large directories to avoid disk bloat.
      symlinkLargeDirectories(gitRoot, worktreePath);
      throwIfAborted(opts.signal);
      includedFiles = copyWorktreeIncludes(gitRoot, worktreePath, opts.include);
    }
    throwIfAborted(opts.signal);

    return {
      originalCwd: cwd,
      worktreePath,
      worktreeName: slug,
      worktreeBranch: branchName,
      originalBranch,
      baseRef: resolvedBase.commit,
      baseRefLabel: resolvedBase.label,
      ...(includedFiles.length > 0 ? { includedFiles } : {}),
      sessionId,
      createdAt: Date.now(),
    };
  } catch (error) {
    if (opts.lockReason) {
      // Git can report a failing post-checkout hook after registering the
      // locked tree. No lease was returned, so unwind this reservation here
      // without removing the branch, checkout or files created by the hook.
      const registered = (await listWorktreesFast(gitRoot)).find(
        (entry) => entry.path === worktreePath && entry.branch === branchName,
      );
      if (registered?.taskLock === opts.lockReason)
        await execGit(gitRoot, ["worktree", "unlock", worktreePath], 5000);
      throw error;
    }
    // Native task checkouts may already contain hook edits or a commit.
    // Only discardUnused can prove a returned child checkout is disposable.
    if (opts.checkoutOnly) throw error;
    // A failed include copy is just as incomplete as an aborted checkout. Do
    // not leave a half-configured worktree/branch behind for an agent to use.
    const kept = await cleanupAbortedWorktree(gitRoot, {
      worktreePath,
      worktreeBranch: branchName,
      baseRef: resolvedBase.commit,
    });
    if (kept) throw new Error(`${gitErrorMessage(error)} (${kept})`, { cause: error });
    if (worktreePathPreexisted) mkdirSync(worktreePath, { recursive: true });
    else if (interrupted) await removeInterruptedCheckout(gitRoot, worktreePath);
    throw error;
  }
}

interface ResolvedWorktreeBase {
  label: string;
  commit: string;
}

/** Resolve a stable commit before creating the branch. `fresh` intentionally
 * uses the locally-known remote default ref and never performs implicit
 * network I/O; callers that need the newest remote state should fetch first. */
async function resolveWorktreeBase(
  gitRoot: string,
  requested: string | undefined,
  originalBranch: string | undefined,
  signal?: AbortSignal,
): Promise<ResolvedWorktreeBase> {
  const selector = requested?.trim() || "head";
  let label = selector;
  if (selector.toLowerCase() === "head") {
    label = "HEAD";
  } else if (selector.toLowerCase() === "fresh") {
    const remoteHead = (
      await gitOutput(gitRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    )?.trim();
    const originalRemote = originalBranch ? `origin/${originalBranch}` : undefined;
    label =
      remoteHead ||
      (originalRemote && (await gitRefExists(gitRoot, originalRemote)) ? originalRemote : "HEAD");
  }
  signal?.throwIfAborted();
  const commit = (
    await execGit(gitRoot, ["rev-parse", "--verify", `${label}^{commit}`], 10_000, signal)
  ).trim();
  if (!commit) throw new Error(`Unable to resolve worktree base ref: ${selector}`);
  return { label: selector.toLowerCase() === "fresh" ? `${selector} (${label})` : label, commit };
}

async function gitRefExists(gitRoot: string, ref: string): Promise<boolean> {
  return !!(await gitOutput(gitRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]));
}

/** Copy gitignored configuration selected by `.worktreeinclude` and explicit
 * patterns. Only regular files reported by `git ls-files --ignored` are copied,
 * so patterns cannot escape the repository or overwrite tracked checkout data. */
export function copyWorktreeIncludes(
  sourceRoot: string,
  worktreePath: string,
  explicitPatterns: readonly string[] | undefined,
): string[] {
  const includeFile = join(sourceRoot, ".worktreeinclude");
  const filePatterns = existsSync(includeFile)
    ? parseWorktreeInclude(readFileSync(includeFile, "utf8"))
    : [];
  const patterns = [...filePatterns, ...(explicitPatterns ?? [])]
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  if (patterns.length === 0) return [];
  for (const pattern of patterns) validateIncludePattern(pattern);

  const ignored = execGitSync(
    sourceRoot,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
    15_000,
  )
    .split("\0")
    .filter(Boolean)
    .map(normalizeGitPath);
  const included: string[] = [];
  for (const file of ignored) {
    if (!matchesIncludePatterns(file, patterns)) continue;
    const source = resolve(sourceRoot, file);
    const target = resolve(worktreePath, file);
    if (!isContainedPath(sourceRoot, source) || !isContainedPath(worktreePath, target)) continue;
    const info = lstatSync(source);
    if (!info.isFile()) continue;
    if (!isContainedPath(realpathSync(sourceRoot), realpathSync(source))) continue;
    // Never traverse an existing symlink (including a dependency shortcut), or
    // overwrite a tracked checkout entry selected from a different base ref.
    let parent = resolve(worktreePath);
    for (const part of [
      "",
      ...relative(worktreePath, dirname(target)).split(sep).filter(Boolean),
    ]) {
      parent = part ? join(parent, part) : parent;
      try {
        mkdirSync(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const directory = lstatSync(parent);
      if (!directory.isDirectory() || directory.isSymbolicLink()) {
        throw new Error(`worktree include destination is not a real directory: ${parent}`);
      }
    }
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    included.push(file);
  }
  return included;
}

function parseWorktreeInclude(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function validateIncludePattern(raw: string): void {
  const pattern = raw.startsWith("!") ? raw.slice(1) : raw;
  if (!pattern || isAbsolute(pattern) || pattern.split(/[\\/]+/).includes("..")) {
    throw new Error(`Invalid worktree include pattern: ${raw}`);
  }
}

/** Ordered gitignore-style subset: `*`, `?`, `**`, leading `/`, directory
 * suffixes, basename-only matches, and `!` negation. */
function matchesIncludePatterns(path: string, patterns: readonly string[]): boolean {
  let included = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = normalizeGitPath(negated ? raw.slice(1) : raw);
    if (globMatches(path, pattern)) included = !negated;
  }
  return included;
}

function globMatches(path: string, rawPattern: string): boolean {
  const anchored = rawPattern.startsWith("/");
  let pattern = anchored ? rawPattern.slice(1) : rawPattern;
  const directory = pattern.endsWith("/");
  if (directory) pattern += "**";
  const hasSlash = pattern.includes("/");
  const body = globToRegExp(pattern);
  const prefix = anchored || hasSlash ? "^" : "(?:^|/)";
  const suffix = directory ? "(?:/.*)?$" : "$";
  return new RegExp(`${prefix}${body}${suffix}`).test(path);
}

function globToRegExp(pattern: string): string {
  let out = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        while (pattern[index + 1] === "*") index += 1;
        out += ".*";
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return out;
}

function normalizeGitPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface WorktreeSetupResult {
  /** True if no setup script was configured for this platform (nothing ran). */
  skipped: boolean;
  /** True if a script ran and exited 0. */
  ok: boolean;
  /** Combined stdout/stderr, for surfacing to the user on failure. */
  output: string;
  /** Exit code when a script ran; undefined when skipped. */
  exitCode?: number | null;
}

/**
 * Run a project's `localEnvironment.setupScripts` once, in the freshly-created
 * worktree's root, right after `git worktree add`.
 */
export async function runWorktreeSetup(
  worktreePath: string,
  script: string | undefined,
  opts: {
    sandbox?: SandboxBackend;
    shellEnv?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<WorktreeSetupResult> {
  const trimmed = script?.trim();
  if (!trimmed) return { skipped: true, ok: true, output: "" };

  const shell = defaultShellBinary();
  const backend = opts.sandbox;
  const baseEnv = backend && backend.name !== "off" ? buildSandboxEnv() : { ...process.env };
  const env = mergeShellEnv(baseEnv, opts.shellEnv);

  const result = await safeSpawnShell(trimmed, {
    cwd: worktreePath,
    env,
    timeoutMs: opts.timeoutMs ?? 120_000,
    maxOutputBytes: 1024 * 1024,
    sandbox: backend,
    shell,
    signal: opts.signal,
  });

  const parts: string[] = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push(result.stderr);
  const output = parts.join("\n").trim();

  if (result.aborted) return { skipped: false, ok: false, output: output || "setup aborted" };
  if (result.timedOut) return { skipped: false, ok: false, output: output || "setup timed out" };
  if (result.spawnFailed) {
    return { skipped: false, ok: false, output: result.error ?? "failed to spawn setup script" };
  }
  return { skipped: false, ok: result.exitCode === 0, output, exitCode: result.exitCode };
}

export interface RemoveWorktreeResult {
  /** True once `git worktree remove` completed and the directory is gone. */
  dirRemoved: boolean;
  /** The branch targeted for deletion when removeBranch=true. */
  branch?: string;
  /** True when removeBranch=true and branch deletion completed. */
  branchDeleted?: boolean;
  /** Non-empty when the worktree directory is gone but branch deletion failed. */
  branchError?: string;
}

export interface RemoveWorktreeOptions {
  prefix?: string;
  /** Branch to delete with removeBranch. Defaults to the one checked out. */
  branch?: string;
  /**
   * Delete whatever the worktree holds. Only for a discard someone asked for.
   * Otherwise a checkout with uncommitted or ignored files of its own stays.
   */
  force?: boolean;
  /** Without `force`, the branch is deleted only while it still points here. */
  expectedHead?: string;
}

export interface WorktreeChangeState {
  branch: string;
  /** Commit the state was read at. */
  head: string;
  uncommitted: boolean;
  /** Ignored files and directories that exist only in this worktree. */
  ignoredFiles: string[];
  /** Undefined when there is no base to count from. */
  commitsAhead: number | undefined;
  /** HEAD is on no branch, so its commits would go with the directory. */
  detachedHead: boolean;
  /** False only when the worktree is proven to be exactly as it was created. */
  hasChanges: boolean;
}

/** Inspect both working-tree changes and commits made since the immutable base
 * commit captured at creation time. Throws when git cannot tell. */
export function inspectWorktreeChanges(
  worktreePath: string,
  baseRef: string | undefined,
  expectedBranch: string,
): WorktreeChangeState {
  // Read HEAD first: a commit made during the other reads then fails the
  // expectedHead comparison instead of going unnoticed.
  const head = execGitSync(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], 5000).trim();
  const branch = execGitSync(worktreePath, ["branch", "--show-current"], 5000).trim();
  const { uncommitted, ignored } = readWorktreeFilesSync(worktreePath);
  let commitsAhead: number | undefined;
  if (baseRef) {
    const count = Number(
      execGitSync(worktreePath, ["rev-list", "--count", `${baseRef}..${head}`], 10_000).trim(),
    );
    if (Number.isSafeInteger(count)) commitsAhead = count;
  }
  return {
    head,
    uncommitted,
    ignoredFiles: ignored,
    commitsAhead,
    branch,
    detachedHead: branch === "",
    hasChanges:
      uncommitted || ignored.length > 0 || commitsAhead !== 0 || branch !== expectedBranch,
  };
}

/** Prevent pruning/removal while an external agent owns the worktree. */
export function lockWorktree(worktreePath: string, reason: string): void {
  execGitSync(worktreePath, ["worktree", "lock", "--reason", reason, worktreePath], 10_000);
}

function lockedInList(entries: string, worktreePath: string): boolean {
  const block = entries
    .split(/\r?\n\r?\n/)
    .find((entry) => entry.split(/\r?\n/)[0] === `worktree ${worktreePath}`);
  return block !== undefined && /^locked(?: |$)/m.test(block);
}

async function isWorktreeLocked(gitRoot: string, worktreePath: string): Promise<boolean> {
  const entries = await execGit(gitRoot, ["worktree", "list", "--porcelain"], 10_000);
  return lockedInList(entries, canonicalChild(worktreePath));
}

/** Unlock is idempotent for lifecycle cleanup/keep paths. */
export function unlockWorktree(worktreePath: string): void {
  const entries = execGitSync(worktreePath, ["worktree", "list", "--porcelain"], 10_000);
  if (!lockedInList(entries, worktreePath)) return;
  execGitSync(worktreePath, ["worktree", "unlock", worktreePath], 10_000);
}

/**
 * Remove a worktree and optionally its branch. Without `force` this deletes
 * only what is clean at that moment and throws otherwise.
 */
export function removeWorktree(
  worktreePath: string,
  removeBranch = false,
  opts: RemoveWorktreeOptions = {},
): RemoveWorktreeResult {
  // The MAIN repo root, not the worktree's own toplevel. `git rev-parse
  // --show-toplevel` from inside a worktree returns the worktree path, which
  // is about to be deleted; the branch-delete must run from the main repo,
  // which outlives the worktree. Derive it from the common git dir.
  let mainRoot: string;
  try {
    const commonDir = execGitSync(
      worktreePath,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      5000,
    ).trim();
    mainRoot = dirname(commonDir);
  } catch (err) {
    throw new Error(`failed to inspect worktree ${worktreePath}: ${gitErrorMessage(err)}`, {
      cause: err,
    });
  }

  // Capture the worktree's branch BEFORE removing the worktree — afterwards
  // the directory is gone and `git branch --show-current` in it would fail.
  let branch = "";
  if (removeBranch) {
    if (!opts.force && !opts.expectedHead) {
      throw new Error("deleting a worktree branch needs force or the inspected commit");
    }
    try {
      branch = opts.branch ?? execGitSync(worktreePath, ["branch", "--show-current"], 5000).trim();
    } catch (err) {
      throw new Error(
        `failed to determine branch for worktree ${worktreePath}: ${gitErrorMessage(err)}`,
        { cause: err },
      );
    }
    if (!branch) {
      throw new Error(`failed to determine branch for worktree ${worktreePath}`);
    }
    if (!isManagedWorktreeBranch(branch, opts.prefix)) {
      throw new Error(`refusing to delete non-CodeShell worktree branch ${branch}`);
    }
  }

  try {
    if (!opts.force) {
      // Git itself refuses to delete uncommitted files, but not ignored ones.
      const { ignored } = readWorktreeFilesSync(worktreePath);
      if (ignored.length > 0) throw new Error(`it has ${describeIgnoredFiles(ignored)}`);
    }
    execGitSync(
      mainRoot,
      opts.force
        ? ["worktree", "remove", worktreePath, "--force"]
        : [...WORKTREE_REMOVE_ARGS, worktreePath],
      30000,
    );
  } catch (err) {
    throw new Error(`failed to remove worktree ${worktreePath}: ${gitErrorMessage(err)}`, {
      cause: err,
    });
  }

  if (removeBranch) {
    try {
      execGitSync(
        mainRoot,
        opts.force
          ? ["branch", "-D", branch]
          : ["update-ref", "-d", `refs/heads/${branch}`, opts.expectedHead!],
        10000,
      );
    } catch (err) {
      return {
        dirRemoved: true,
        branch,
        branchDeleted: false,
        branchError: gitErrorMessage(err),
      };
    }
  }
  return removeBranch ? { dirRemoved: true, branch, branchDeleted: true } : { dirRemoved: true };
}

function symlinkLargeDirectories(sourceRoot: string, worktreePath: string): void {
  // Keep root and package node_modules local. Shared workspace links would
  // resolve imports to the original checkout's sources.
  for (const dir of [".venv", "vendor", ".pnpm-store"]) {
    linkDir(join(sourceRoot, dir), join(worktreePath, dir));
  }
}

function dirExists(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function linkDir(source: string, target: string): void {
  // Windows directory symlinks need admin/Developer Mode and throw EPERM for a
  // normal user; NTFS junctions don't and behave the same for our purpose.
  const linkType = process.platform === "win32" ? "junction" : "dir";
  if (dirExists(source) && !existsSync(target)) {
    try {
      symlinkSync(source, target, linkType);
    } catch {
      // Symlink/junction might fail on some systems — non-fatal.
    }
  }
}
