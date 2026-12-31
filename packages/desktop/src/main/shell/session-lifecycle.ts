import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import { isQuickChatAddress } from "../../shared/desktop-agent-methods.js";
import { forgetComputerUseSession } from "../computer-use/service.js";
import { dialog, ipcMain, session } from "electron";
import { assertAutomationId } from "../automation-ipc.js";
import type { AgentBridge } from "../agent-bridge.js";
import type { createDesktopHost } from "../desktop-host/main.js";
import type { ExternalRuntimeControl } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { NativeMediaProtocol } from "../hosted-media-protocol.js";
import type { RendererBrowserSessionAccess } from "../renderer-browser-session-access.js";
import { partitionForSession } from "../browser-driver/active-guest.js";
import { builtInBrowserHandoffGrants, forgetBrowserRun } from "../browser-runtime/index.js";
import { cookieCredentialAutoRefresh } from "../cookie-credential-auto-refresh.js";
import { isBrowserPartition } from "../../shared/browser-partition.js";
import { assertDesktopSessionId } from "../session-validation.js";
import { dlog } from "../desktop-logger.js";

/** Serialize deletion across windows and retire each native and durable owner before reusing an id. */
export function registerSessionLifecycle({
  desktopHost,
  deletingBrowserSessions,
  rendererBrowserSessionAccess,
  mediaPreviewService,
  bridge,
  external,
  deleted,
}: {
  desktopHost: Pick<
    ReturnType<typeof createDesktopHost>,
    "setStreamView" | "setDeleting" | "callBusiness" | "documentSignal" | "automation"
  >;
  deletingBrowserSessions: Set<string>;
  rendererBrowserSessionAccess: Pick<RendererBrowserSessionAccess, "forgetSession">;
  mediaPreviewService: Pick<NativeMediaProtocol, "releaseSession">;
  bridge(): AgentBridge | null;
  external(): Pick<ExternalRuntimeControl, "stop"> | null;
  deleted(id: string): Promise<unknown>;
}) {
  type DeleteOptions = {
    signal?: AbortSignal;
    cancelCronJobId?: string;
    check?: () => Promise<void>;
  };
  const sessionDeletions = new Map<string, Promise<boolean>>();
  function deleteDesktopSession(id: string, options: DeleteOptions = {}): Promise<boolean> {
    const existing = sessionDeletions.get(id);
    if (existing) return existing;
    const pending = reviewAndDelete(id, options).finally(() => sessionDeletions.delete(id));
    sessionDeletions.set(id, pending);
    return pending;
  }

  async function reviewAndDelete(id: string, { signal, cancelCronJobId, check }: DeleteOptions) {
    const review = isHostQuickChatId(id)
      ? undefined
      : await desktopHost.callBusiness("sessions/deletionReview", { sessionId: id }, signal);
    signal?.throwIfAborted();
    if (review?.count) {
      const answer = await dialog.showMessageBox({
        type: "warning",
        buttons: ["取消", "放弃核查并删除"],
        defaultId: 0,
        cancelId: 0,
        message: `此会话有 ${review.count} 条外部写入结果未知，仍要删除吗？`,
        detail: `会话 ${id} 删除后将放弃核查。已经发出的操作可能已生效，删除会话不会撤销这些操作。`,
      });
      if (answer.response !== 1) return false;
    }
    await check?.();
    signal?.throwIfAborted();
    if (cancelCronJobId) await desktopHost.automation.call("cancel", cancelCronJobId, signal);
    signal?.throwIfAborted();
    deletingBrowserSessions.add(id);
    desktopHost.setStreamView(id, false);
    desktopHost.setDeleting(id, true);
    rendererBrowserSessionAccess.forgetSession(id);
    try {
      await deleteDesktopSessionResources(id, review?.revision);
      return true;
    } finally {
      // Invalidate any authorization captured before deletion started, including
      // in-flight durable reads, before allowing this ID to be opened again.
      rendererBrowserSessionAccess.forgetSession(id);
      deletingBrowserSessions.delete(id);
      desktopHost.setDeleting(id, false);
    }
  }

  async function deleteDesktopSessionResources(id: string, revision?: string): Promise<void> {
    mediaPreviewService.releaseSession(id);
    forgetComputerUseSession(id);
    forgetBrowserRun(id);
    builtInBrowserHandoffGrants.clearSession(id);
    const browserPartition = partitionForSession(id);
    const ephemeralBrowserPartition = id.startsWith("qchat-") ? browserPartition : null;
    if (browserPartition && isBrowserPartition(browserPartition)) {
      cookieCredentialAutoRefresh.unbind(session.fromPartition(browserPartition));
    }
    // Reap the session's background shells (if any) before dropping it —
    // explicit delete is the one tab-close path that DOES kill (core §6).
    await bridge()?.closeSession(id);
    // An external runtime is a child process plus a listening port; neither is
    // owned by the worker, so closeSession above does not touch them. Without
    // this a deleted session leaves both alive for the rest of the app's life.
    await external()
      ?.stop(id)
      .catch((error) => {
        dlog("external-runtime", "session.delete.stop_failed", { id, error: String(error) });
      });
    // The external binding is a file inside the Session directory.
    // Managed attachments are removed from the pinned workspace by deleteSessionDir.
    await desktopHost.callBusiness("sessions/deleteFiles", { sessionId: id, revision });
    await deleted(id);
    if (!isHostQuickChatId(id))
      await desktopHost.callBusiness("startup/cleanupAttachments", { sessionId: id });
    // Drop any in-memory snapshot for the deleted session so it can't be
    // replayed into a fresh tab that happens to reuse the id.
    await bridge()?.forgetSession(id);
    if (ephemeralBrowserPartition?.startsWith("browser:qchat:")) {
      const ephemeralSession = session.fromPartition(ephemeralBrowserPartition);
      await Promise.all([ephemeralSession.clearStorageData(), ephemeralSession.clearCache()]).catch(
        (error) => {
          dlog("browser", "quick_chat.partition_cleanup_failed", {
            id,
            partition: ephemeralBrowserPartition,
            error: String(error),
          });
        },
      );
    }
  }

  ipcMain.handle("sessions:delete", async (event, id: string, cancelCronJobId?: string) => {
    const signal = desktopHost.documentSignal(event);
    signal.throwIfAborted();
    if (cancelCronJobId !== undefined) assertAutomationId(cancelCronJobId);
    assertDesktopSessionId(id);
    if (isQuickChatAddress(id)) throw Error("Release the Quick Chat view instead");
    return deleteDesktopSession(id, { signal, cancelCronJobId });
  });

  return async (id: string, check?: () => Promise<void>) => {
    if (!(await deleteDesktopSession(id, { check }))) throw new Error("已取消删除会话");
  };
}
