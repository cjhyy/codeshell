import type { BrowserBridge } from "@cjhyy/code-shell-core";
import type { BrowserActionRequest } from "../main/browser-driver/automation-host.js";

/** Encode the BrowserBridge contract over a host-owned, target-scoped transport. */
export function browserActionBridge(
  send: <T>(request: BrowserActionRequest) => Promise<T>,
  activityId?: string,
  options?: { schedulerOwnsHandoff: true },
): BrowserBridge {
  const call = <T>(request: BrowserActionRequest) =>
    send<T>(activityId ? { ...request, activityId } : request);
  return {
    forActivity: (id) => browserActionBridge(send, id, options),
    requestHumanTakeover: (takeoverId, reason) =>
      call({ action: "requestTakeover", takeoverId, reason }),
    takeoverStatus: options?.schedulerOwnsHandoff
      ? undefined
      : (takeoverId, timeoutMs, cancelTakeover) =>
          call({ action: "takeoverStatus", takeoverId, timeoutMs, cancelTakeover }),
    resumeControl: () => call({ action: "resumeControl" }),
    requestPanelAccess: () => call({ action: "requestPanelAccess" }),
    inspect: (inspect) => call({ action: "inspect", inspect }),
    snapshot: () => call({ action: "snapshot" }),
    click: (ref, downloadId) => call({ action: "click", ref, ...(downloadId && { downloadId }) }),
    type: (ref, text) => call({ action: "type", ref, text }),
    upload: (ref) => call({ action: "upload", ref }),
    download: (ref, downloadId) =>
      call({ action: "download", ref, ...(downloadId && { downloadId }) }),
    downloadStatus: (downloadId, timeoutMs, cancelDownload) =>
      call({ action: "downloadStatus", downloadId, timeoutMs, cancelDownload }),
    insertText: (ref, text) => call({ action: "insertText", ref, text }),
    navigate: (url, options) => call({ action: "navigate", url, show: options?.show }),
    scroll: (dir, amount) => call({ action: "scroll", dir, amount }),
    readContent: (options) =>
      call({ action: "readContent", cursor: options?.cursor, maxChars: options?.maxChars }),
    extractLinks: () => call({ action: "extractLinks" }),
    waitForLoad: (timeoutMs, condition) => call({ action: "waitForLoad", timeoutMs, condition }),
    hover: (ref) => call({ action: "hover", ref }),
    selectOption: (ref, value) => call({ action: "selectOption", ref, value }),
    respondToDialog: (ref, accept, text) => call({ action: "respondToDialog", ref, accept, text }),
    pressKey: (key, ref) => call({ action: "pressKey", key, ref }),
    fetchImages: (refs) => call({ action: "fetchImages", refs }),
    screenshot: (ref) => call({ action: "screenshot", ref }),
    listTabs: () => call({ action: "listTabs" }),
    switchTab: (tabId) => call({ action: "switchTab", tabId }),
  };
}
