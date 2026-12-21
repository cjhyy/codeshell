import type { FoldContext } from "./context.js";
import { sessionItemLimits } from "./limits.js";
import type { FoldTurn } from "./types.js";

/** Background paths can be relative to their launch cwd while turn_diff uses
 * absolute paths. Keep the producer's spelling for display, prefer turn_diff. */
function key(path: string, cwd?: string): string {
  const posix = (cwd ?? path).startsWith("/") && !(cwd ?? path).startsWith("//");
  const name = posix ? path : path.replaceAll("\\", "/");
  const root = posix ? cwd : cwd?.replaceAll("\\", "/");
  if (!root || name.startsWith("/") || name[1] === ":") return name;
  const relative = name.startsWith("./") ? name.slice(2) : name;
  return root + (root.endsWith("/") ? "" : "/") + relative;
}

export function updateChanges(c: FoldContext, turn: FoldTurn): void {
  const diff = turn.diffFiles;
  const paths = new Map<string, string>();
  for (const path of diff?.paths ?? []) paths.set(key(path, diff?.cwd), path);
  for (const group of turn.workFiles ?? []) {
    for (const path of group.paths) {
      const id = key(path, group.cwd ?? diff?.cwd);
      if (!paths.has(id)) paths.set(id, path);
    }
  }
  if (!diff && !paths.size) {
    delete turn.stats.changedFiles;
    c.touchStats(turn.turnId);
    return;
  }
  turn.stats.changedFiles = {
    count: paths.size,
    names: Array.from(paths.values()).slice(0, sessionItemLimits.statNames),
    ...(diff ? { added: diff.added, removed: diff.removed } : {}),
  };
  c.touchStats(turn.turnId);
}
