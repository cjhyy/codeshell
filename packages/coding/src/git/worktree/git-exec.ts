import { execFile, execFileSync } from "node:child_process";
import { killChildTree, repositoryGit, repositoryGitSync } from "@cjhyy/code-shell-core/extension";

/**
 * `git status` for deciding whether a checkout holds work. The explicit flags
 * override status.showUntrackedFiles and every submodule ignore setting, which
 * would otherwise hide files that a removal deletes. If the command fails the
 * state is unknown, which callers must not treat as clean.
 */
export const WORKTREE_STATUS_ARGS = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=normal",
  "--ignore-submodules=none",
];

/**
 * `git worktree remove` without --force; append the path. Git repeats the
 * status check right before deleting, but that inner check obeys the user's
 * showUntrackedFiles setting and file monitor unless both are overridden here.
 */
export const WORKTREE_REMOVE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "status.showUntrackedFiles=normal",
  "worktree",
  "remove",
];

/** File lists of a large repository exceed Node's default of 1 MB. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** How long an interrupted command may take to stop before the caller goes on. */
const INTERRUPTED_EXIT_MS = 2000;

/**
 * `untilExit` holds back the rejection of an interrupted command until git and
 * its helpers are gone, for a caller that then cleans up what they were writing.
 */
export async function execGit(
  cwd: string,
  args: string[],
  timeout = 10000,
  signal?: AbortSignal,
  untilExit = false,
): Promise<string> {
  const git = await repositoryGit(cwd, args);
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    let settled = false;
    const options = { cwd, env: git.env, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf-8" } as const;
    const child = execFile(git.file, git.args, options, (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        Object.assign(error, { stdout, stderr });
        reject(error);
      } else {
        resolve(stdout);
      }
    });
    const terminate = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChildTree(child, 1000);
      if (!untilExit || child.pid === undefined) return reject(error);
      // Killing git does not stop a checkout it started; that one still holds
      // the output streams, so "close" is the moment nothing writes any more.
      const limit = setTimeout(() => reject(error), INTERRUPTED_EXIT_MS);
      child.once("close", () => {
        clearTimeout(limit);
        reject(error);
      });
    };
    const onAbort = () =>
      terminate(
        signal?.reason ?? Object.assign(new Error("Git command aborted"), { name: "AbortError" }),
      );
    const timer = setTimeout(() => {
      terminate(
        Object.assign(new Error(`Git command timed out after ${timeout}ms`), {
          code: "ETIMEDOUT",
        }),
      );
    }, timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function execGitSync(cwd: string, args: string[], timeout = 10000): string {
  const git = repositoryGitSync(cwd, args);
  return execFileSync(git.file, git.args, {
    cwd,
    env: git.env,
    encoding: "utf-8",
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout,
  });
}

export async function gitOutput(
  cwd: string,
  args: string[],
  timeout = 10000,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    return await execGit(cwd, args, timeout, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

export function gitOutputSync(cwd: string, args: string[], timeout = 10000): string | undefined {
  try {
    return execGitSync(cwd, args, timeout);
  } catch {
    return undefined;
  }
}

export function gitErrorMessage(err: unknown): string {
  const stderr = (err as { stderr?: Buffer | string }).stderr;
  if (Buffer.isBuffer(stderr)) {
    const msg = stderr.toString("utf-8").trim();
    if (msg) return msg;
  }
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return err instanceof Error ? err.message : String(err);
}

export function normalizeBranchName(branch: string): string {
  return branch.replace(/^refs\/heads\//, "");
}
