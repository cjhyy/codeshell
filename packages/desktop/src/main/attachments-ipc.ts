import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import type { DesktopHostIdentity } from "../shared/desktop-host-protocol.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import { requireRendererProjectPath } from "./renderer-project-path.js";

export interface AttachmentsIpcDeps {
  host: {
    callBusiness: CallShellBusiness;
    documentSignal(event: IpcMainInvokeEvent): AbortSignal;
    workbenchIdentity(event: IpcMainInvokeEvent): DesktopHostIdentity;
  };
}

/** Only Host may resolve a managed child's workspace and authorize a write. */
export function registerAttachmentsIpc({ host }: AttachmentsIpcDeps) {
  async function destination(event: IpcMainInvokeEvent, sessionId: string, cwd: string) {
    return isHostQuickChatId(sessionId)
      ? { cwd, caller: host.workbenchIdentity(event) }
      : { cwd: await requireRendererProjectPath(cwd) };
  }

  ipcMain.handle(
    "attachments:stageImageDataUrl",
    async (
      event,
      payload: {
        cwd?: string;
        sessionId?: string;
        name?: string;
        mime?: string;
        dataUrl?: string;
        origin?: string;
      },
    ) => {
      const signal = host.documentSignal(event);
      if (!payload || typeof payload !== "object") {
        throw new Error("attachments:stageImageDataUrl requires payload");
      }
      if (typeof payload.cwd !== "string")
        throw new Error("attachments:stageImageDataUrl requires cwd");
      if (typeof payload.sessionId !== "string") {
        throw new Error("attachments:stageImageDataUrl requires sessionId");
      }
      if (typeof payload.dataUrl !== "string") {
        throw new Error("attachments:stageImageDataUrl requires dataUrl");
      }
      const target = await destination(event, payload.sessionId, payload.cwd);
      if (payload.dataUrl.length > Math.ceil((10 * 1024 * 1024 * 4) / 3) + 1_024) {
        throw new Error("attachments:stageImageDataUrl exceeds the encoded size limit");
      }
      const origin =
        payload.origin === "paste" ||
        payload.origin === "os-drop" ||
        payload.origin === "file-panel" ||
        payload.origin === "picker" ||
        payload.origin === "mention" ||
        payload.origin === "generated" ||
        payload.origin === "tool"
          ? payload.origin
          : "paste";
      return host.callBusiness(
        "attachments/stage",
        {
          ...target,
          sessionId: payload.sessionId,
          name: payload.name,
          mime: payload.mime,
          dataUrl: payload.dataUrl,
          origin,
        },
        signal,
      );
    },
  );
  ipcMain.handle(
    "attachments:cleanup",
    async (event, payload: { cwd?: string; sessionId?: string; now?: number }) => {
      const signal = host.documentSignal(event);
      if (!payload || typeof payload.cwd !== "string") {
        throw new Error("attachments:cleanup requires cwd");
      }
      const cwd = await requireRendererProjectPath(payload.cwd);
      return host.callBusiness(
        "attachments/cleanup",
        {
          cwd,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
        },
        signal,
      );
    },
  );
  ipcMain.handle(
    "attachments:inspect",
    async (event, payload: { cwd?: string; sessionId?: string }) => {
      const signal = host.documentSignal(event);
      if (!payload || typeof payload.cwd !== "string") {
        throw new Error("attachments:inspect requires cwd");
      }
      const cwd = await requireRendererProjectPath(payload.cwd);
      return host.callBusiness(
        "attachments/inspect",
        {
          cwd,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
        },
        signal,
      );
    },
  );
  ipcMain.handle(
    "attachments:markSent",
    async (
      event,
      payload: {
        cwd?: string;
        sessionId?: string;
        attachments?: InputAttachmentMeta[];
      },
    ) => {
      const signal = host.documentSignal(event);
      if (!payload || typeof payload.cwd !== "string" || typeof payload.sessionId !== "string") {
        throw new Error("attachments:markSent requires cwd and sessionId");
      }
      const target = await destination(event, payload.sessionId, payload.cwd);
      const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
      if (attachments.length > 32) throw new Error("too many attachments to mark sent");
      await host.callBusiness(
        "attachments/markSent",
        { ...target, sessionId: payload.sessionId, attachments },
        signal,
      );
      return { ok: true } as const;
    },
  );
}
