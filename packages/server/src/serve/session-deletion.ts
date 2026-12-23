import { randomUUID } from "node:crypto";
import { cleanupSessionAttachments } from "../attachment-service.js";
import { SessionRequestError, type HubSessionRemoval } from "../hub/session-management.js";
import { deleteSessionDir } from "../sessions-service.js";
import type { WorkerBridgeCore } from "../worker-bridge-core.js";

export function createHubSessionDeletion(
  bridge: Pick<WorkerBridgeCore, "hasLiveWorker" | "request">,
  sessionRoot: string,
  workspace: string,
  busy: (sessionId: string) => boolean,
  deleteParent?: (id: string, remove: () => Promise<void>) => Promise<void>,
  deleteSession?: (id: string, remove: () => Promise<void>) => Promise<void>,
) {
  const deleting = new Set<string>();
  const preparations = new Map<string, number>();

  function prepareRun(sessionId: unknown): (() => void) | undefined {
    if (typeof sessionId !== "string") return;
    preparations.set(sessionId, (preparations.get(sessionId) ?? 0) + 1);
    return () => {
      const count = preparations.get(sessionId) ?? 1;
      if (count === 1) preparations.delete(sessionId);
      else preparations.set(sessionId, count - 1);
    };
  }

  function requireIdle(sessionId: string) {
    if (preparations.has(sessionId) || busy(sessionId))
      throw new SessionRequestError(409, "请等待当前会话操作完成后再删除。");
  }

  const remove: HubSessionRemoval = async (sessionId, withCurrentSession) => {
    if (deleting.has(sessionId)) throw new SessionRequestError(409, "会话正在删除。");
    requireIdle(sessionId);
    deleting.add(sessionId);
    try {
      await withCurrentSession(async () => {
        requireIdle(sessionId);
        if (!bridge.hasLiveWorker()) return;
        const outcome = await bridge.request(
          "agent/closeSession",
          { sessionId },
          {
            id: `hub-delete-${randomUUID()}`,
            timeoutMs: 30_000,
            failFast: true,
            consume: true,
            settleOnExit: true,
            meta: { origin: "host", producer: "hub-session-delete" },
          },
        );
        if (outcome.status !== "result" || (outcome.result as { ok?: unknown } | null)?.ok !== true)
          throw new SessionRequestError(503, "暂时无法关闭会话，请重试。");
      });
      const removeFiles = () => withCurrentSession(async () => {
        requireIdle(sessionId);
        // Keep the deletion fence until attachment cleanup has run. A later
        // database failure may be recovered without the original state file.
        const unlink = async () => {
          await deleteSessionDir(sessionId, sessionRoot);
          await cleanupSessionAttachments(workspace, sessionId);
        };
        if (deleteSession) await deleteSession(sessionId, unlink);
        else await unlink();
      });
      if (deleteParent) {
        await withCurrentSession(async () => {
          requireIdle(sessionId);
          await deleteParent(sessionId, removeFiles);
        });
      } else await removeFiles();
    } finally {
      deleting.delete(sessionId);
    }
  };

  return { remove, prepareRun, isDeleting: (sessionId: string) => deleting.has(sessionId) };
}
