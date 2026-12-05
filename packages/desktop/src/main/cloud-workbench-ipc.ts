import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import {
  cloudSandboxForkDraft,
  type CloudSandboxForkRequest,
  type CloudSandboxForkDraft,
} from "@cjhyy/code-shell-server/account";
import type { CloudManagementManager } from "./cloud-management-manager.js";

/** Preserve the existing Cloud entry, with explicit owner-checked management requests. */
export function registerCloudWorkbenchIpc(options: {
  ipcMain: Pick<IpcMain, "handle">;
  manager: {
    manage(
      raw: unknown,
      authorized: () => boolean,
      document?: AbortSignal,
    ): ReturnType<CloudManagementManager["manage"]>;
  };
  prepareFork?: (
    draft: CloudSandboxForkDraft,
    event: IpcMainInvokeEvent,
    current: () => void,
    signal?: AbortSignal,
  ) => Promise<CloudSandboxForkRequest>;
  documentSignal?: (event: IpcMainInvokeEvent) => AbortSignal;
  isMainWindow: (contents: WebContents) => boolean;
  openLegacy: (address: unknown) => Promise<{ address: string }>;
}) {
  const allowed = (event: IpcMainInvokeEvent) =>
    !event.sender.isDestroyed() &&
    event.senderFrame === event.sender.mainFrame &&
    options.isMainWindow(event.sender);
  options.ipcMain.handle("cloud:open-workbench", async (event, input: unknown) => {
    if (!allowed(event)) throw new Error("云端入口仅允许从主窗口打开。");
    if (typeof input === "string") return options.openLegacy(input);
    const signal = options.documentSignal?.(event);
    const authorized = () => allowed(event) && !signal?.aborted;
    if (input && typeof input === "object" && "action" in input && input.action === "forkTask") {
      if (!options.prepareFork) throw new Error("Sandbox forks are unavailable");
      const draft = cloudSandboxForkDraft(input);
      const current = () => {
        if (!authorized()) throw new Error("Sandbox fork authority expired");
      };
      current();
      const view = await options.manager.manage(
        {
          action: "list",
          accountOrigin: draft.accountOrigin,
          accountId: draft.accountId,
          cloudOrigin: draft.cloudOrigin,
        },
        authorized,
        signal,
      );
      current();
      if (view.action !== "list" || !view.oneShotTasks)
        throw new Error("Sandbox tasks are unavailable for this Cloud account");
      const request = await options.prepareFork(draft, event, current, signal);
      current();
      return options.manager.manage(request, authorized, signal);
    }
    return options.manager.manage(input, authorized, signal);
  });
}
