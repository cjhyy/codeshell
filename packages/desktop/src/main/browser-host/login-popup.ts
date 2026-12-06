import type { BrowserWindow, WebContents } from "electron";
import { loadBrowserAutomationPolicy } from "../browser-driver/load-policy.js";
import { isDomainAllowed } from "../browser-driver/policy.js";

function allowed(url: string): boolean {
  return /^https?:\/\//i.test(url) && isDomainAllowed(url, loadBrowserAutomationPolicy());
}

/** Let Chromium establish window.opener for a named or explicitly sized popup.
 * Ordinary links still open in the user's browser panel. */
export function registerLoginPopups(
  opener: WebContents,
  options: {
    openLink?: (url: string) => void;
    unattended?: () => void;
    humanOperating?: () => boolean;
  } = {},
): void {
  let child: BrowserWindow | undefined;
  const closeChild = () => {
    if (child && !child.isDestroyed()) child.destroy();
    child = undefined;
  };
  opener.once("destroyed", closeChild);
  opener.on("did-navigate", closeChild);
  opener.setWindowOpenHandler(({ url, frameName, features }) => {
    if (!allowed(url) || !allowed(opener.getURL())) return { action: "deny" };
    const named = !!frameName && !frameName.startsWith("_");
    if (options.openLink && !named && !/(?:^|,)\s*(?:popup|width|height)\b/i.test(features)) {
      options.openLink(url);
      return { action: "deny" };
    }
    if (options.unattended && !options.humanOperating?.()) {
      options.unattended();
      return { action: "deny" };
    }
    if (child && !child.isDestroyed()) return { action: "deny" };
    return {
      action: "allow",
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        show: false,
        frame: true,
        fullscreen: false,
        fullscreenable: false,
        alwaysOnTop: false,
        autoHideMenuBar: true,
        width: 680,
        height: 780,
        webPreferences: {
          session: opener.session,
          preload: "",
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          contextIsolation: true,
          webSecurity: true,
          webviewTag: false,
          allowRunningInsecureContent: false,
        },
      },
    };
  });
  opener.on("did-create-window", (win) => {
    if (child && !child.isDestroyed()) {
      win.destroy();
      return;
    }
    child = win;
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: Electron.Event, url: string) => {
      if (!allowed(url)) event.preventDefault();
    };
    win.webContents.on("will-navigate", guard);
    win.webContents.on("will-redirect", guard);
    win.on("closed", () => {
      if (child === win) child = undefined;
    });
    win.showInactive();
  });
}
