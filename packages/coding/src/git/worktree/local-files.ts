/** What a worktree's directory holds that no commit does, and that goes with it. */
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { execGit, execGitSync, WORKTREE_STATUS_ARGS } from "./git-exec.js";

/**
 * Directories that a package manager, a build or a test run fills and can fill
 * again. Anything else git ignores may exist nowhere else, so names that people
 * also give to results or settings (out, output, data, bin, env) are left off.
 */
const REGENERABLE_DIRECTORIES: ReadonlySet<string> = new Set([
  // Dependencies
  "node_modules",
  "bower_components",
  ".pnpm-store",
  ".venv",
  "venv",
  "vendor",
  "Pods",
  // Build output
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "DerivedData",
  // Caches and reports
  ".cache",
  ".gradle",
  ".parcel-cache",
  ".turbo",
  ".vite",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".nyc_output",
  "coverage",
]);

export function isRegenerableDirectory(name: string): boolean {
  return REGENERABLE_DIRECTORIES.has(name);
}

export interface WorktreeFiles {
  /** Git reports a change or an untracked file. */
  uncommitted: boolean;
  /**
   * Ignored files and directories that exist only in this worktree. Neither a
   * plain `git status` nor `git worktree remove` says a word about them.
   */
  ignored: string[];
}

/**
 * The one check behind every "delete it if it is clean". Rejects when git or the
 * file system cannot tell: an unknown state is not a clean one.
 */
export async function readWorktreeFiles(worktreePath: string): Promise<WorktreeFiles> {
  const check = checkFiles(worktreePath);
  let step = check.next();
  while (!step.done) step = check.next(await execGit(worktreePath, step.value));
  return step.value;
}

export function readWorktreeFilesSync(worktreePath: string): WorktreeFiles {
  const check = checkFiles(worktreePath);
  let step = check.next();
  while (!step.done) step = check.next(execGitSync(worktreePath, step.value));
  return step.value;
}

/** Names the files, for a message that explains why a worktree is kept. */
export function describeIgnoredFiles(files: readonly string[]): string {
  const named = files.slice(0, 10).join(", ");
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `ignored files that exist only there: ${named}${more}`;
}

/** Yields each git command it needs, for a caller that waits and one that cannot. */
function* checkFiles(worktreePath: string): Generator<string[], WorktreeFiles, string> {
  // "matching" names an ignored directory itself instead of the topmost parent
  // that happens to hold nothing else.
  const records = splitRecords(yield [...WORKTREE_STATUS_ARGS, "--ignored=matching"]);
  const ignored = records.filter((record) => record.startsWith("!! ")).map((r) => r.slice(3));
  const uncommitted = ignored.length < records.length;

  // Git lists a directory as a whole only if it tracks nothing in it. One that is
  // listed file by file may be a build/ with scripts, where nothing is output.
  const listedByFile = new Set<string>();
  for (const path of ignored) {
    const directory = regenerableDirectory(path);
    if (directory !== undefined && path !== `${directory}/`) listedByFile.add(directory);
  }
  const sources = listedByFile.size
    ? directoriesWithSources(listedByFile, splitRecords(yield ["ls-files", "-z"]))
    : listedByFile;
  const kept = ignored.filter((path) => {
    const directory = regenerableDirectory(path);
    return directory === undefined || sources.has(directory);
  });
  if (kept.length === 0) return { uncommitted, ignored: kept };

  // A separate Git directory need not live in the main checkout. A bare
  // repository has no main checkout that could hold a second copy.
  const listing = yield ["worktree", "list", "--porcelain", "-z"];
  const [first, kind] = listing.split("\0", 2);
  if (!first?.startsWith("worktree ") || kind === "bare") return { uncommitted, ignored: kept };
  const mainRoot = realpathSync.native(first.slice("worktree ".length));
  if (mainRoot === realpathSync.native(worktreePath)) return { uncommitted, ignored: kept };
  return {
    uncommitted,
    ignored: kept.filter((path) => hasOwnFile(join(worktreePath, path), join(mainRoot, path))),
  };
}

function splitRecords(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** The innermost directory on a path from `git status` that can be generated again. */
function regenerableDirectory(path: string): string | undefined {
  // A directory is listed with a trailing slash, so its own name counts too.
  const parents = path.split("/").slice(0, -1);
  while (parents.length > 0 && !isRegenerableDirectory(parents.at(-1)!)) parents.pop();
  return parents.length > 0 ? parents.join("/") : undefined;
}

/** A tracked .gitkeep or .gitignore only keeps the directory itself. */
function directoriesWithSources(directories: Set<string>, tracked: string[]): Set<string> {
  const sources = new Set<string>();
  for (const file of tracked) {
    if (basename(file).startsWith(".git")) continue;
    for (let parent = dirname(file); parent !== "."; parent = dirname(parent)) {
      if (directories.has(parent)) sources.add(parent);
    }
  }
  return sources;
}

/**
 * Whether the path is or contains a file that the main checkout does not also
 * have. Worktree includes are copied from there, and a link holds no content.
 */
function hasOwnFile(path: string, inMain: string): boolean {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    return readdirSync(path).some((name) => hasOwnFile(join(path, name), join(inMain, name)));
  }
  return info.isFile() && !hidesOwnDirectory(path) && !sameContent(path, inMain);
}

/** A tool's own `*` rule, which stays behind when the tool has removed its files. */
function hidesOwnDirectory(path: string): boolean {
  return basename(path) === ".gitignore" && readFileSync(path, "utf8").trim() === "*";
}

/** False as well when either file cannot be read: then nothing proves a copy. */
function sameContent(path: string, other: string): boolean {
  const files: number[] = [];
  try {
    // A link at any depth can lead straight back into the checkout being removed.
    if (realpathSync.native(other) !== other) return false;
    const info = lstatSync(other);
    if (!info.isFile() || info.size !== statSync(path).size) return false;
    for (const file of [path, other]) files.push(openSync(file, "r"));
    const [left, right] = [Buffer.alloc(64 * 1024), Buffer.alloc(64 * 1024)];
    for (;;) {
      const read = readSync(files[0]!, left);
      if (readSync(files[1]!, right) !== read) return false;
      if (!left.subarray(0, read).equals(right.subarray(0, read))) return false;
      if (read === 0) return true;
    }
  } catch {
    return false;
  } finally {
    for (const file of files) closeSync(file);
  }
}
