import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";

/** Names that hold keys, tokens or a repository's own data wherever they are. */
const PRIVATE_NAMES = new Set([".git", ".ssh", ".aws", ".npmrc", ".netrc"]);

/** Folders directly in `node_modules` that hold the packages its other entries link to. */
const PACKAGE_STORES = new Set([".pnpm", ".bun", ".store"]);

export function isPrivateFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return PRIVATE_NAMES.has(lower) || /^\.env(?:\.|$)/.test(lower);
}

/**
 * What a local HTML page may load, for the Desktop previews and the Hub's:
 * itself and the files below its folder, none of them hidden. `page` is its real
 * path; the answer takes the path of a file below the page's folder.
 *
 * Ask for the path a page requests and again for the real one behind it.
 */
export function pageFiles(page: string, workspace?: string) {
  const alone = isSharedFolder(dirname(page), workspace);
  return (parts: readonly string[], resolvedModule = false) => {
    if (parts.length === 1 && parts[0] === basename(page)) return true;
    return (
      !alone &&
      parts.every(
        (part, index) =>
          !part.startsWith(".") ||
          // Package managers link a visible package name to a private store.
          // Never accept the store itself as a URL supplied by a page.
          (resolvedModule &&
            parts[index - 1] === "node_modules" &&
            PACKAGE_STORES.has(part) &&
            parts[index + 2] === "node_modules" &&
            index + 3 < parts.length),
      )
    );
  };
}

/**
 * A folder that is not kept for a page: a hidden one, one inside `.git`, `.ssh`
 * and the like, the person's home folder, or a folder above it.
 */
function isSharedFolder(folder: string, workspace?: string): boolean {
  // Only an owning workspace can exclude its parents from the hidden-folder check.
  const rel = workspace && relative(workspace, folder);
  const within =
    rel !== undefined && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const parts = (within ? rel : folder).split(sep);
  if (parts.some((part, i) => part.startsWith(".") &&
      !(part === ".code-shell" && parts[i + 1] === "attachments"))) return true;
  if (dirname(folder) === folder) return true;
  return [homedir(), process.env.HOME].some((home) => {
    if (!home) return false;
    let real = home;
    try {
      real = realpathSync(home);
    } catch {
      /* Compare the path as written. */
    }
    const below = relative(folder, real);
    return below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
  });
}
