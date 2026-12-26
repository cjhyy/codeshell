/** A package in its staging directory, before it is installed: the author's files plus ours. */

import { mkdir, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { dirname, join, parse, sep } from "node:path";
import { isSkippedByTreeDigest } from "../pluginTreeDigest.js";
import { PluginInstallError } from "./types.js";

/** What the operating system allows when it resolves a path. */
const MAX_LINK_HOPS = 40;

/** Elsewhere than on Windows, a backslash is part of a name. */
const LINK_SEPARATOR = sep === "\\" ? /[\\/]/ : "/";

/**
 * Refuse a package with a link that leads out of it. Links between its own
 * files are fine, also when the target does not exist yet.
 *
 * Must run before anything else reads or writes the tree, because the converters
 * and loaders follow whatever is there, and again when our own files are in: one
 * can take the place of a link that another link goes through.
 */
export async function assertLinksStayInside(root: string): Promise<void> {
  const visit = async (dir: string[]): Promise<void> => {
    for (const entry of await readdir(join(root, ...dir), { withFileTypes: true })) {
      const path = [...dir, entry.name];
      if (entry.isSymbolicLink()) {
        if (await linkStaysInside(root, path)) continue;
        throw new PluginInstallError(
          `plugin contains a link that leaves the package: ${path.join("/")}`,
        );
      }
      // Git's own directory holds no package content, but can hold the user's hook links.
      if (entry.isDirectory() && path.join("/") !== ".git") await visit(path);
    }
  };
  await visit([]);
}

/** Resolve a link the way the operating system does, link by link, without leaving `root`. */
async function linkStaysInside(root: string, link: string[]): Promise<boolean> {
  const resolved: string[] = [];
  const pending = [...link];
  let hops = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (resolved.pop() === undefined) return false;
      continue;
    }
    // Fails for everything that is not a link, including what does not exist.
    const target = await readlink(join(root, ...resolved, segment)).catch(() => null);
    if (target === null) {
      resolved.push(segment);
      continue;
    }
    // Not `isAbsolute`: Windows also has `C:name`, which is relative to another directory.
    if (parse(target).root || ++hops > MAX_LINK_HOPS) return false;
    pending.unshift(...target.split(LINK_SEPARATOR));
  }
  return true;
}

/**
 * Drop what the version digest skips, so that the digest a user approves covers
 * everything the package brings.
 *
 * `.git` stays: in a clone it is git's, in a local directory the user's.
 */
export async function removeUndigestedFiles(root: string): Promise<void> {
  const visit = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (depth === 0 && entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (isSkippedByTreeDigest(entry.name, depth)) {
        await rm(path, { recursive: true, force: true });
      } else if (entry.isDirectory()) await visit(path, depth + 1);
    }
  };
  await visit(root, 0);
}

/**
 * Write a file of the installer's own into a staged package. Whatever the
 * package ships under that name is replaced, so a link there is never followed.
 */
export async function writeStagedFile(
  root: string,
  path: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await rm(file, { recursive: true, force: true });
  await writeFile(file, content, { flag: "wx", mode });
}
