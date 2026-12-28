import type { BrowserWindow } from "electron";

type SettingsWindow = Pick<BrowserWindow, "isDestroyed"> & {
  webContents: Pick<BrowserWindow["webContents"], "isDestroyed" | "send">;
};

/** Each workbench document has its own event bus. Invalidate via the existing
 * preload notification, without sharing settings data or project authority. */
export function broadcastSettingsChange(windows: Iterable<SettingsWindow>) {
  const notice = JSON.stringify({ jsonrpc: "2.0", method: "agent/settingsChanged", params: {} });
  for (const window of windows) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    try {
      window.webContents.send("agent:msg", notice);
    } catch {
      // Losing a window during delivery cannot suppress the other listeners.
    }
  }
}
