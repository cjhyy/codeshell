import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const THREAD_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

/**
 * Whether Codex certainly holds no saved copy of a thread. Its answer to `thread/resume` cannot
 * tell: a missing thread is refused with the same code as any other invalid request. Anything
 * that leaves doubt (no Codex home here, an unreadable directory, a link, a file without an id
 * in its name) is false.
 */
export async function codexThreadIsGone(
  threadId: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const codexHome = resolve(cwd, env.CODEX_HOME || join(home, ".codex"));
  try {
    const kept = await readdir(codexHome);
    for (const directory of ["sessions", "archived_sessions"]) {
      if (!kept.includes(directory)) continue;
      const entries = await readdir(join(codexHome, directory), {
        recursive: true,
        withFileTypes: true,
      });
      for (const entry of entries) {
        const saved = entry.name.includes(".jsonl");
        if (
          entry.isSymbolicLink() ||
          entry.name.includes(threadId) ||
          (saved && !THREAD_ID.test(entry.name))
        )
          return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
