import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { localFileExists, readLocalFilePreview } from "./local-file-preview-service.js";
import { createHtmlPreview, releaseHtmlPreviewOwner } from "./html-preview-protocol.js";

export function registerLocalFilePreviewIpc(
  ipcMain: Pick<IpcMain, "handle">,
  isMainWindow: (sender: WebContents) => boolean,
  /** Browser popouts open local pages too, but read nothing else. */
  isBrowserPopout: (sender: WebContents) => boolean = () => false,
): void {
  const isAllowed = (event: IpcMainInvokeEvent): boolean =>
    event.senderFrame === event.sender.mainFrame && isMainWindow(event.sender);
  const trackedOwners = new WeakSet<WebContents>();

  ipcMain.handle("fsLocal:exists", async (event, path: unknown) => {
    if (!isAllowed(event)) return false;
    return localFileExists(path);
  });
  // `{ html: true }` mints a rendered-preview origin for an explicitly opened
  // .html file instead of reading it (one route keeps the IPC budget flat).
  ipcMain.handle("fsLocal:readPreview", async (event, path: unknown, options: unknown) => {
    const html =
      options !== null &&
      typeof options === "object" &&
      (options as { html?: unknown }).html === true;
    const popout =
      html && event.senderFrame === event.sender.mainFrame && isBrowserPopout(event.sender);
    if (!isAllowed(event) && !popout)
      throw new Error("Local file previews require the Desktop main window");
    if (html) {
      const sender = event.sender;
      if (!trackedOwners.has(sender)) {
        trackedOwners.add(sender);
        sender.once("destroyed", () => releaseHtmlPreviewOwner(sender.id));
      }
      const url = await createHtmlPreview(sender.id, path);
      return url
        ? { path: String(path), text: null, reason: "binary", size: 0, htmlPreviewUrl: url }
        : { path: String(path), text: null, reason: "missing", size: 0 };
    }
    return readLocalFilePreview(path);
  });
}
