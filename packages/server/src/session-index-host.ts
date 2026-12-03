import { listSessions } from "./sessions-service.js";
import { reconcileSessionHistory } from "./session-history-index.js";
import {
  serveStorageWorker,
  type StorageWorkerHandlers,
} from "@cjhyy/code-shell-core/internal/storage";
import { reconcileSessionIndex } from "./session-index-reconcile.js";

/** Business-commit lane for this data root, shared by every registered domain.
 * Index reconciliation runs on its own lane (`serveSessionIndexMaintenance`). */
export function serveSessionIndexWorker(extra?: StorageWorkerHandlers): Promise<void> {
  return serveStorageWorker(extra);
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
        reconcileSessionIndex(ctx.db, ctx.sessionsRoot, payload);
        await reconcileSessionHistory(ctx.db, ctx.sessionsRoot, payload);
        return true;
      }
      throw new Error("Unknown storage command");
    },
  });
}
