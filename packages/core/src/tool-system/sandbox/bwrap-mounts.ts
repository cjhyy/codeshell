import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import {
  CODE_SHELL_DATA_DIRS,
  GIT_CONTROL_DIR,
  GIT_CONTROL_FILES,
  isProtectedDirName,
  isProtectedFileName,
  PROTECTED_DIR_NAMES,
} from "../protected-names.js";
import { submoduleGitDirs, worktreeLinks } from "./protected-paths.js";

/** Directories visited per workspace root, nearest first, to find protected files. */
const MAX_VISITS = 5_000;

/**
 * bubblewrap can only mount over what exists. A protected directory that a workspace root
 * lacks is therefore created empty for as long as commands run that could create it.
 */
const placeholders = new Map<string, number>();

function holdPlaceholder(path: string): boolean {
  const users = placeholders.get(path) ?? 0;
  if (users === 0) {
    try {
      mkdirSync(path);
    } catch {
      return false;
    }
  }
  placeholders.set(path, users + 1);
  return true;
}

function releasePlaceholder(path: string): void {
  const users = (placeholders.get(path) ?? 1) - 1;
  if (users > 0) {
    placeholders.set(path, users);
    return;
  }
  placeholders.delete(path);
  try {
    rmdirSync(path);
  } catch {
    // Someone has put a file there since; it is an ordinary directory now.
  }
}

/** Mounts for the writable roots, without the files there that decide what runs later. */
export function bwrapWriteMounts(
  writableRoots: readonly string[],
  workspaceRoots: readonly string[],
): { args: string[]; release: () => void } {
  const args: string[] = [];
  const held: string[] = [];
  /** A mount of its own also keeps a directory from being moved away. */
  const writable = (path: string) => args.push("--bind-try", path, path);
  const readOnly = (path: string) => args.push("--ro-bind-try", path, path);
  const readOnlyIfThere = (paths: string[]) =>
    paths.filter((path) => existsSync(path)).forEach(readOnly);

  const hold = (path: string) => {
    const free = placeholders.has(path) || !lstatSync(path, { throwIfNoEntry: false });
    if (free && holdPlaceholder(path)) held.push(path);
  };

  const protectGitDir = (dir: string) => {
    writable(dir);
    hold(join(dir, GIT_CONTROL_DIR));
    readOnlyIfThere([...GIT_CONTROL_FILES, GIT_CONTROL_DIR].map((name) => join(dir, name)));
  };
  const protectRepository = (root: string) => {
    const dir = join(root, ".git");
    // Not a repository yet, and a command may not make it one.
    if (!existsSync(join(dir, "config"))) {
      readOnly(dir);
      return;
    }
    protectGitDir(dir);
    if (existsSync(join(dir, "modules"))) {
      writable(join(dir, "modules"));
      submoduleGitDirs(root).forEach(protectGitDir);
    }
    for (const name of listDirs(join(dir, "worktrees"))) {
      const state = join(dir, "worktrees", name);
      writable(state);
      readOnlyIfThere(worktreeLinks(state));
    }
  };

  const protectWorkspace = (root: string) => {
    for (const name of PROTECTED_DIR_NAMES) hold(join(root, name));
    const pending = [root];
    for (let visits = 0; pending.length > 0 && visits < MAX_VISITS; visits++) {
      const dir = pending.shift()!;
      for (const entry of listEntries(dir)) {
        const path = join(dir, entry.name);
        if (entry.name === ".git" && entry.isDirectory()) {
          protectRepository(dir);
        } else if (isProtectedDirName(entry.name) || isProtectedFileName(entry.name)) {
          if (entry.isSymbolicLink()) {
            // Nothing can be mounted over a link, only over what it leads to.
            const target = realTarget(path);
            if (target && isInside(target, root)) readOnly(target);
            continue;
          }
          readOnly(path);
          if (entry.name === ".code-shell") {
            for (const name of CODE_SHELL_DATA_DIRS)
              if (existsSync(join(path, name))) writable(join(path, name));
          } else if (entry.name === ".claude") {
            // Claude Code keeps worktrees here; they are ordinary checkouts.
            for (const name of listDirs(join(path, "worktrees"))) {
              writable(join(path, "worktrees", name));
              pending.push(join(path, "worktrees", name));
            }
          }
        } else if (entry.isDirectory() && entry.name !== "node_modules") {
          pending.push(path);
        }
      }
    }
  };

  const isWritable = (path: string) => writableRoots.some((root) => isInside(path, root));
  const workspaces = new Set(workspaceRoots.filter(isWritable));
  // A wider root comes first, so that a path the user lists on its own stays writable.
  const roots = [...new Set([...writableRoots, ...workspaces])];
  for (const root of roots.sort((a, b) => a.length - b.length)) {
    if (!workspaces.has(root)) {
      writable(root);
      readOnlyIfThere(worktreeLinks(root));
      continue;
    }
    const above = [root];
    while (above[0] !== dirname(above[0]!) && isWritable(dirname(above[0]!)))
      above.unshift(dirname(above[0]!));
    above.forEach(writable);
    protectWorkspace(root);
  }
  return { args, release: () => held.splice(0).forEach(releasePlaceholder) };
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function listEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listDirs(dir: string): string[] {
  return listEntries(dir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function realTarget(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}
