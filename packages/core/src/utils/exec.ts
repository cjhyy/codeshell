/**
 * Cross-platform executable resolution.
 *
 * Node's `child_process.spawn`/`execFile` on Windows do NOT walk PATHEXT for a
 * bare command name unless `shell:true` — so `execFile("git", …)` finds
 * `git.exe` but NOT a `git.cmd`/`gh.cmd` shim (common for tools installed via
 * scoop/npm/chocolatey). On POSIX a bare name in PATH works fine.
 *
 * `resolveExecutable` does an explicit PATH × PATHEXT lookup on Windows and
 * returns the first match. A missing bare name must never reach the OS on
 * Windows, where the implicit search may run a program from the project.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";

/**
 * The names to probe for `command` on the current platform: the bare name on
 * POSIX (or when it already has an extension), plus each PATHEXT variant
 * (command.exe / .cmd / .bat …) on Windows.
 */
export function commandCandidateNames(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform !== "win32" || extname(command)) return [command];
  const pathext = (env.PATHEXT || env.PathExt || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  return [command, ...pathext.map((ext) => `${command}${ext}`)];
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Apply at process start (libuv checks the parent) and in filtered child environments. */
export function skipCurrentDirectoryForPrograms(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform === "win32") env.NoDefaultCurrentDirectoryInExePath = "1";
}

/** Resolve at invocation time. Different children can have different PATHs. */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32") return command;
  const trimmed = command.trim();
  // Explicit paths are intentional, including paths relative to the child's cwd.
  if (trimmed.includes("/") || trimmed.includes("\\")) return trimmed;
  const result = findExecutable(trimmed, env);
  if (result) return result;
  throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
}

/** Probe for an installed program without starting it. */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const hasSep = trimmed.includes("/") || trimmed.includes("\\") || isAbsolute(trimmed);
  if (hasSep) {
    for (const name of commandCandidateNames(trimmed, env)) {
      if (isExecutableFile(name)) return name;
    }
    return null;
  }
  const windows = process.platform === "win32";
  const path = env.PATH ?? (windows ? env.Path ?? env.path : undefined);
  for (const entry of (path ?? "").split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.+)"$/, "$1") : entry;
    if (!dir || (windows && !isAbsolute(dir))) continue;
    for (const name of commandCandidateNames(trimmed, env)) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

// ─── git executable: optional user override + availability probe ───────────
//
// codeshell shells out to `git` for marketplace clones, worktrees, and diffs.
// A GUI launch may not inherit the user's PATH (classic Windows/macOS issue),
// so we let the user point us at a git binary explicitly via the `git.path`
// setting — mirrors VS Code's `git.path`. The desktop host reads that setting
// and calls setGitPathOverride() at startup / on settings change.

let gitPathOverride: string | null = null;

/** Set (or clear, with null/"") the user-configured git binary path. */
export function setGitPathOverride(path: string | null | undefined): void {
  gitPathOverride = path && path.trim() ? path.trim() : null;
}

/**
 * The git command to spawn: the user override if set, else `git` resolved
 * through PATH×PATHEXT. On Windows a missing program raises ENOENT before spawn.
 */
export function resolveGit(env: NodeJS.ProcessEnv = process.env): string {
  if (gitPathOverride) return resolveExecutable(gitPathOverride, env);
  return resolveExecutable("git", env);
}

/** Is a usable git binary available (override path, or git on PATH)? */
export function isGitAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return findExecutable(gitPathOverride ?? "git", env) !== null;
}

/**
 * The RESOLVED absolute path of the usable git binary (override path, or git
 * found on PATH), or null if none. Lets the settings UI auto-fill the git.path
 * field after a successful detection instead of only reporting available:true
 * with no path (the "检测到了但没回填 path" complaint). Returns the real path so
 * the user can see/keep exactly what was found.
 */
export function resolveGitPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return findExecutable(gitPathOverride ?? "git", env);
}
