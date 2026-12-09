import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { deleteSessionDir } from "@cjhyy/code-shell-server/storage";
import { FOCUS_QUESTION_PREFIX } from "../../shared/focus-log.js";

/** No organize question runs this long (180 s, then its stop), in this instance or another. */
export const LEFTOVER_QUESTION_AGE_MS = 15 * 60_000;

/** The prefix, then a random UUID. */
function isQuestionSession(name: string): boolean {
  return (
    name.startsWith(FOCUS_QUESTION_PREFIX) &&
    /^[a-f0-9-]{36}$/.test(name.slice(FOCUS_QUESTION_PREFIX.length))
  );
}

/**
 * A hidden organize question is removed once its runtime stops. A quit, a
 * crash or a failed stop leaves its Session behind, with the session excerpts
 * it was asked about: removed at the next start, by the instance that owns
 * the store.
 */
export async function removeLeftoverFocusQuestions(
  root: string = sessionsRoot(),
  now: number = Date.now(),
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!isQuestionSession(name)) continue;
    try {
      const info = await stat(join(root, name));
      if (!info.isDirectory() || now - info.mtimeMs < LEFTOVER_QUESTION_AGE_MS) continue;
      await deleteSessionDir(name, root);
      removed.push(name);
    } catch {
      // Left for the next start.
    }
  }
  return removed;
}
