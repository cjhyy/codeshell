/**
 * Files that can run code later or widen an agent's own permissions. The file tools
 * ask before they write one, and a sandboxed command cannot write them at all: a
 * sandbox that its own commands could switch off would protect nothing.
 */

/**
 * Directory names that are protected wherever they appear below the workspace root (or
 * anywhere in an outside path). Union of Codex's read-only workspace paths and Claude
 * Code's protected paths, plus CodeShell's own config dir. A `.git` worktree pointer
 * FILE is matched by the same name.
 */
export const PROTECTED_DIR_NAMES: readonly string[] = [
  ".git",
  ".husky",
  ".code-shell",
  ".claude",
  ".codex",
  ".agents",
  ".vscode",
  ".idea",
  ".devcontainer",
  ".cargo",
  ".mvn",
];

/** Exact basenames protected anywhere: git/agent/package config, shell rc files. */
export const PROTECTED_FILE_NAMES: readonly string[] = [
  ".gitmodules",
  ".gitconfig",
  ".mcp.json",
  ".claude.json",
  ".yarnrc",
  ".yarnrc.yml",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".profile",
];

/**
 * Commits, branches and merges write all over `.git`, so a command may do that too.
 * These entries of a Git directory are the ones that name programs for Git to run, or
 * another directory to read such names from.
 */
export const GIT_CONTROL_FILES: readonly string[] = [
  "config",
  "config.worktree",
  "commondir",
  "info/attributes",
];
export const GIT_CONTROL_DIR = "hooks";

/** What tools and scripts keep in a project's `.code-shell`: data that nothing runs. */
export const CODE_SHELL_DATA_DIRS: readonly string[] = [
  "attachments",
  "uploads",
  "generated_images",
  "generated_videos",
  "artifacts",
];

/** Case pairs, and the two other letters that a default macOS volume folds as well. */
function foldCase(name: string): string {
  return name.toUpperCase().toLowerCase();
}

const DIR_NAMES = new Set(PROTECTED_DIR_NAMES);
const FILE_NAMES = new Set(PROTECTED_FILE_NAMES);

export function isProtectedDirName(name: string): boolean {
  return DIR_NAMES.has(foldCase(name));
}

export function isProtectedFileName(name: string): boolean {
  return FILE_NAMES.has(foldCase(name));
}
