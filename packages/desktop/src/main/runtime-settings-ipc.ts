import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import {
  parseRuntimeSettingsRequest,
  RUNTIME_SETTINGS_CHANGED,
  RUNTIME_SETTINGS_IPC,
} from "../shared/runtime-settings.js";

export function registerRuntimeSettingsIpc(
  ipcMain: Pick<IpcMain, "handle">,
  windows: ReadonlySet<BrowserWindow>,
  assertAppDocument: (event: IpcMainInvokeEvent) => void,
  host: { callBusiness: CallShellBusiness; documentSignal(event: IpcMainInvokeEvent): AbortSignal },
): () => void {
  const catalogChanged = () => {
    for (const window of windows) {
      if (!window.isDestroyed()) window.webContents.send(RUNTIME_SETTINGS_CHANGED);
    }
  };
  ipcMain.handle(RUNTIME_SETTINGS_IPC, async (event, raw: unknown) => {
    assertAppDocument(event);
    if (
      event.sender.isDestroyed() ||
      event.senderFrame !== event.sender.mainFrame ||
      ![...windows].some((window) => !window.isDestroyed() && window.webContents === event.sender)
    )
      throw new Error("External runtime settings require a local workbench window");
    const request = parseRuntimeSettingsRequest(raw);
    const signal = host.documentSignal(event);
    signal.throwIfAborted();
    try {
      const snapshot = await host.callBusiness("external-runtime/settings", request, signal);
      signal.throwIfAborted();
      return snapshot;
    } finally {
      if (request.action !== "list") catalogChanged();
    }
  });
  return catalogChanged;
}
