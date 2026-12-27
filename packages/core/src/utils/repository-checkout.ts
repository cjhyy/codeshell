import { lstatSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { readBoundedRegularFile } from "./bounded-file.js";

function readGitPath(file: string): string {
  return readBoundedRegularFile(file, 64 * 1024).toString("utf8");
}

export interface RepositoryCheckout {
  /** The worktree's own top directory. */
  root: string;
  /** Canonical main checkout of the repository it belongs to. */
  repository: string;
}

/**
 * The Git checkout containing `dir`, or undefined. The worktree's `.git`
 * file names an admin directory under `<repo>/.git/worktrees/`, and that admin
 * directory's `gitdir` file must point back at the same `.git` file, so a
 * directory cannot claim a repository that does not list it as a worktree.
 */
export function repositoryCheckout(dir: string): RepositoryCheckout | undefined {
  let root = dir;
  while (true) {
    const dotGit = join(root, ".git");
    const info = entry(dotGit);
    if (info) {
      const local = { root, repository: root };
      if (!info.isFile()) return local;
      try {
        const match = /^gitdir:\s*(.+?)\s*$/u.exec(readGitPath(dotGit));
        if (!match) return local;
        const adminDir = realpathSync(resolve(root, match[1]!));
        const commonDir = realpathSync(
          resolve(adminDir, readGitPath(join(adminDir, "commondir")).trim()),
        );
        if (basename(commonDir) !== ".git" || dirname(adminDir) !== join(commonDir, "worktrees")) {
          return local;
        }
        // worktree.useRelativePaths writes this relative to the admin dir.
        const backPointer = readGitPath(join(adminDir, "gitdir")).trim();
        if (realpathSync(resolve(adminDir, backPointer)) !== realpathSync(dotGit)) {
          return local;
        }
        return { root, repository: dirname(commonDir) };
      } catch {
        return local;
      }
    }
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
}

function entry(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}
