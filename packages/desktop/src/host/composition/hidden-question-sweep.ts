import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { deleteSessionDir } from "@cjhyy/code-shell-server/storage";
import { FOCUS_QUESTION_PREFIX } from "../../shared/focus-log.js";
import { NOTICE_REPLY_QUESTION_PREFIX } from "../../shared/hidden-questions.js";

/** Every kind of hidden question Session Mimi starts on an external runtime. */
export const HIDDEN_QUESTION_PREFIXES: readonly string[] = [
  FOCUS_QUESTION_PREFIX,
  NOTICE_REPLY_QUESTION_PREFIX,
];

/**
 * No hidden question runs this long, in this instance or another: an organize
 * question is stopped after 180 s, a notice reply's after 30 s at most.
 */
export const LEFTOVER_QUESTION_AGE_MS = 15 * 60_000;

/** One of the prefixes, then a random UUID. */
function isQuestionSession(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => name.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(name.slice(prefix.length)),
  );
}

/**
 * A hidden Focus question's Session is removed once its runtime stops; a
 * quit, a crash or a failed stop leaves it behind. A notice reply's Session
 * is never removed after its question. Both hold what they were asked about:
 * removed at the next start, by the instance that owns the store, once older
 * than any question runs.
 */
export async function removeLeftoverHiddenQuestions(
  root: string = sessionsRoot(),
  now: number = Date.now(),
  prefixes: readonly string[] = HIDDEN_QUESTION_PREFIXES,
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
    if (!isQuestionSession(name, prefixes)) continue;
    try {
      // A link is never followed or removed: removing a Session moves its receipts first.
      const info = await lstat(join(root, name));
      if (!info.isDirectory() || now - info.mtimeMs < LEFTOVER_QUESTION_AGE_MS) continue;
      await deleteSessionDir(name, root);
      removed.push(name);
    } catch {
      // Left for the next start.
    }
  }
  return removed;
}
