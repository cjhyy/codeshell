import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface LinkedWorktree {
  /** The worktree's own top directory. */
  root: string;
  /** Canonical main checkout of the repository it belongs to. */
  repository: string;
}

/**
 * The linked git worktree containing `dir`, or undefined. The worktree's `.git`
 * file names an admin directory under `<repo>/.git/worktrees/`, and that admin
 * directory's `gitdir` file must point back at the same `.git` file, so a
 * directory cannot claim a repository that does not list it as a worktree.
 */
export function linkedWorktree(dir: string): LinkedWorktree | undefined {
  let root = dir;
  while (true) {
    const dotGit = join(root, ".git");
    const info = entry(dotGit);
    if (info) {
      if (!info.isFile()) return undefined;
      try {
        const match = /^gitdir:\s*(.+?)\s*$/u.exec(readFileSync(dotGit, "utf8"));
        if (!match) return undefined;
        const adminDir = realpathSync(resolve(root, match[1]!));
        const commonDir = realpathSync(
          resolve(adminDir, readFileSync(join(adminDir, "commondir"), "utf8").trim()),
        );
        if (basename(commonDir) !== ".git" || dirname(adminDir) !== join(commonDir, "worktrees")) {
          return undefined;
        }
        // worktree.useRelativePaths writes this relative to the admin dir.
        const backPointer = readFileSync(join(adminDir, "gitdir"), "utf8").trim();
        if (realpathSync(resolve(adminDir, backPointer)) !== realpathSync(dotGit)) {
          return undefined;
        }
        return { root, repository: dirname(commonDir) };
      } catch {
        return undefined;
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
