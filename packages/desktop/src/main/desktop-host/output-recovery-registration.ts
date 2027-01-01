import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import type { SessionDirectoryService } from "@cjhyy/code-shell-host/session-v2";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";

/**
 * Private Main pipe only. Prepare and settle require the output-history write
 * fence Main holds for this exact recovery; no client supplies these fields.
 */
export function outputRecoveryRegistrations(deps: {
  storage: Promise<StateStorage>;
  historyFence: Pick<OutputHistoryFence, "owns">;
  directory: Pick<SessionDirectoryService, "refresh" | "announce">;
  hostId(): string | Promise<string>;
  invalidate(sessionId: string): void;
}) {
  const { storage, historyFence, directory } = deps;
  return async (params: unknown) => {
    const { action, sessionId, token, projectId, planId } = (params ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof sessionId !== "string") throw new Error("Invalid output recovery registration");
    const db = await storage;
    if (action === "repair") return directory.refresh([sessionId]);
    if (action === "pending")
      return (await db.request<boolean>("session-v2/recoveryRebindPending", sessionId)) === true;
    if (
      typeof token !== "string" ||
      !historyFence.owns(sessionId, token) ||
      (projectId !== null && typeof projectId !== "string")
    )
      throw new Error("Output recovery fence is not held");
    const project = projectId ?? unassignedSessionProject;
    if (action === "prepare") {
      if (typeof planId !== "string") throw new Error("Invalid output recovery registration");
      return db.request("session-v2/prepareRecoveryRebind", [sessionId, project, planId]);
    }
    if (action !== "settle") throw new Error("Invalid output recovery registration");
    const result = await db.request<string>("session-v2/settleRecoveryRebind", [
      sessionId,
      project,
    ]);
    if (!historyFence.owns(sessionId, token)) throw new Error("Output recovery fence is not held");
    if (result === "rebound") {
      // Old views, cursors and live state all belong to the replaced identity.
      deps.invalidate(sessionId);
      directory.announce(await deps.hostId(), project, sessionId);
    }
    return result;
  };
}
