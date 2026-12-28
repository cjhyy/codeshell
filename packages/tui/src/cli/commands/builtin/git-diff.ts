import { execFileSync } from "node:child_process";
import { HARDENED_GIT_OPTIONS, repositoryGitSync } from "@cjhyy/code-shell-core/internal";

/** For `git diff`: the change itself, not what a program makes of it. */
export const PLAIN_DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

/**
 * Read the repository in `cwd` for a command the user typed. A terminal that
 * keeps no trust decisions treats every project as trusted, so the options that
 * turn off a repository's own programs are always given here.
 */
export function readGit(cwd: string, args: string[], timeout = 10_000): string {
  const git = repositoryGitSync(cwd, [...HARDENED_GIT_OPTIONS, ...args]);
  const options = { cwd, env: git.env, encoding: "utf-8", timeout } as const;
  return execFileSync(git.file, git.args, options).trim();
}

/**
 * Run `git` with an argv array (no shell), so a user-supplied `file` argument
 * can never be interpreted as shell syntax. The `/diff` command used to build
 * a shell string with execSync and interpolate raw user input — a command
 * injection (review-2026-05-30). Here `file` is a single literal pathspec
 * passed as its own argv element; git treats it as a path, nothing more.
 *
 * Errors (not a repo, git missing, unmatched pathspec) are swallowed and
 * surface as an empty string — matching the command's "Not a git repository
 * or git not available." fallback at the call site.
 */
function runGit(cwd: string, args: string[]): string {
  try {
    return readGit(cwd, args);
  } catch {
    return "";
  }
}

/** `git diff --stat HEAD [-- file]`. */
export function gitDiffStat(cwd: string, file: string): string {
  const args = [...PLAIN_DIFF, "--stat", "HEAD"];
  if (file) args.push("--", file);
  return runGit(cwd, args);
}

/** `git diff HEAD --no-color [-- file]`. */
export function gitDiff(cwd: string, file: string): string {
  const args = [...PLAIN_DIFF, "HEAD"];
  if (file) args.push("--", file);
  return runGit(cwd, args);
}
