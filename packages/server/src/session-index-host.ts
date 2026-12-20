import { isAbsolute } from "node:path";
import { assertSessionFileId } from "@cjhyy/code-shell-host/session-files";
import type { createSessionHistoryWorker } from "@cjhyy/code-shell-host/session-v2";
import { listSessions } from "./sessions-service.js";
import { reconcileSessionHistory } from "./session-history-index.js";
import {
  isBusy,
  serveStorageWorker,
  type StorageWorkerHandlers,
} from "@cjhyy/code-shell-core/internal/storage";
import { reconcileSessionIndex } from "./session-index-reconcile.js";
import { projectHistoryCommand } from "./session-history-notifications.js";
import { readHistoryCommand } from "./session-history-read.js";

/**
 * Delete the Host rows (directory and history) of one Quick Chat, or of every
 * Quick Chat when the payload is null. Sent after the Session's files are gone.
 */
export const purgeQuickChatsCommand = "session-v2/purgeQuickChats";

/** Business-commit lane for this data root, shared by every registered domain.
 * Index reconciliation runs on its own lane (`serveSessionIndexMaintenance`). */
export function serveSessionIndexWorker(
  extra?: StorageWorkerHandlers & { createHistory?: typeof createSessionHistoryWorker },
): Promise<void> {
  // 只在业务 worker 入口注入工厂，普通存储入口和维护线程不加载历史索引。
  const createHistory = extra?.createHistory;
  if (!createHistory) return serveStorageWorker(extra);
  let history: ReturnType<typeof createHistory> | undefined;
  return serveStorageWorker({
    initialize(ctx) {
      const directory = (ctx.config as { historyDirectory?: unknown } | undefined)
        ?.historyDirectory;
      if (typeof directory === "string" && isAbsolute(directory))
        history = createHistory(directory, ctx.sessionsRoot);
      return extra.initialize?.(ctx);
    },
    handle(ctx, command, payload) {
      if (command === projectHistoryCommand) {
        if (!ctx.db || !history || typeof payload !== "string") return { status: "unavailable" };
        assertSessionFileId(payload);
        return history.project(payload);
      }
      if (command === purgeQuickChatsCommand) {
        if (payload !== null) assertSessionFileId(payload as string);
        if (history) {
          const target = (payload as string | null) ?? undefined;
          const purged = ctx.db ? history.purgeQuickChats(target) : undefined;
          if (purged?.status !== "ok") throw new Error("Session history is unavailable");
        }
        return extra.handle ? extra.handle(ctx, command, payload) : true;
      }
      if (command === readHistoryCommand) {
        // 与续投共用同一个历史实例。命令在其中整体核对，应答只有状态和普通数据。
        if (!ctx.db || !history) return { status: "unavailable" };
        return history.read(payload as never);
      }
      if (!extra.handle) throw new Error("Unknown storage command");
      return extra.handle(ctx, command, payload);
    },
    close(ctx) {
      history?.close();
      return extra.close?.(ctx);
    },
  });
}

/** Index-maintenance lane: directory scans, reconciliation and fallback
 * listings. Its own writer connection commits in short batches, so business
 * commits never queue behind a scan. */
export function serveSessionIndexMaintenance(): Promise<void> {
  return serveStorageWorker({
    async handle(ctx, command, payload) {
      if (command === "sessions/historyFallback") return listSessions(ctx.sessionsRoot);
      if (command === "sessions/reconcile") {
        if (!ctx.db) return false;
        if (
          payload !== undefined &&
          (!Array.isArray(payload) ||
            payload.length > 512 ||
            !payload.every((id) => typeof id === "string"))
        )
          throw new Error("Invalid dirty session list");
        const db = ctx.db;
        const refresh = async () => {
          reconcileSessionIndex(db, ctx.sessionsRoot, payload);
          await reconcileSessionHistory(db, ctx.sessionsRoot, payload);
        };
        try {
          await refresh();
        } catch (error) {
          // A dirty notification can arrive just as another writer takes the
          // five-second lock. Re-read the source on this maintenance lane
          // before discarding the notification until the next full scan.
          if (!payload || !isBusy(error)) throw error;
          await refresh();
        }
        return true;
      }
      throw new Error("Unknown storage command");
    },
  });
}
