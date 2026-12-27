import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { lockSync } from "@cjhyy/code-shell-core/internal";
import { hubSqliteUnavailable } from "./hub-session-input.js";

/** One Hub per data directory, for as long as it runs. A start already ends what
 * an earlier Hub left open, so a second one is refused before it touches anything. */
export async function withHubDataDirectory<T extends { close(): Promise<void> }>(
  dataDir: string,
  start: () => Promise<T>,
): Promise<T> {
  // A standalone Hub without SQLite could show history but never send from
  // Web. Refuse before touching its data directory, with the fix in the error.
  const sqliteUnavailable = hubSqliteUnavailable();
  if (sqliteUnavailable) throw new Error(sqliteUnavailable);
  let unlock: (() => void) | undefined;
  const release = () => {
    const held = unlock;
    unlock = undefined;
    held?.();
  };
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    unlock = lockSync(join(dataDir, "hub-host"), {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: 0,
      // Running work is worth more than a lease that is already gone.
      onCompromised: () => (unlock = undefined),
    });
    const server = await start();
    // Every caller gets the one shutdown, which ends with the directory released.
    let closing: Promise<void> | undefined;
    return { ...server, close: () => (closing ??= server.close().finally(release)) };
  } catch (error) {
    release();
    if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
    throw new Error(
      `这个数据目录正被另一个 Hub 使用：${dataDir}。请先停止那个 Hub，或用 --data-dir 换一个目录。` +
        "如果它刚刚异常退出，请等约 30 秒再启动。",
      { cause: error },
    );
  }
}
