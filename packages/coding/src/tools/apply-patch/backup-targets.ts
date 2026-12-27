/** The files a patch changes, for undo and for the turn's diff. */

import { resolve as resolvePath } from "node:path";
import { followFileLink } from "@cjhyy/code-shell-core/extension";
import { parsePatch } from "./parser.js";
import type { Hunk } from "./types.js";

/** An unparseable patch changes nothing; the tool itself will reject it. */
function parseHunks(patchText: string): Hunk[] {
  try {
    return parsePatch(patchText, "lenient").hunks;
  } catch {
    return [];
  }
}

/**
 * Every file undo has to take back, including the ones the patch creates. A
 * write goes through a symbolic link to the file behind it, while a delete, or
 * moving away from it, removes the link itself.
 */
export function patchBackupTargets(patchText: string, cwd: string): string[] {
  const targets = parseHunks(patchText).flatMap((hunk) => {
    const source = resolvePath(cwd, hunk.path);
    if (hunk.kind === "delete") return [source];
    if (hunk.kind === "update" && hunk.movePath)
      return [source, followFileLink(resolvePath(cwd, hunk.movePath))];
    return [followFileLink(source)];
  });
  return [...new Set(targets)];
}

/**
 * Every filesystem destination an ApplyPatch can change. Absent paths are
 * included: additions and move destinations must be captured before execution
 * to distinguish creation from overwrite.
 * Moves are represented by their source and destination; the tracker compares
 * each path's real before/after state rather than inferring a rename from text.
 */
export function patchDiffTargets(patchText: string, cwd: string): string[] {
  const out: string[] = [];
  for (const hunk of parseHunks(patchText)) {
    out.push(resolvePath(cwd, hunk.path));
    if (hunk.kind === "update" && hunk.movePath) {
      out.push(resolvePath(cwd, hunk.movePath));
    }
  }
  return [...new Set(out)];
}
