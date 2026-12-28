/**
 * How a window holds the guest of a local HTML page, driven from
 * panel-app-main.test.ts (the isolated Electron-mock process) so this file adds
 * no module mock. Real: the window shell and the preview grants. Replaced:
 * Electron's window and guest.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HTML_PREVIEW_OFFLINE_PARTITION,
  HTML_PREVIEW_PARTITION,
} from "../src/shared/html-preview.js";

const WINDOW = 61;

export function registerLocalPageGuestScenarios(): void {
  let folder = "";
  let nextGuest = 6100;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-page-guest-")));
    writeFileSync(join(folder, "page.html"), "<p>page</p>");
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** Open the page the way a window's `<webview>` does; null when the window refuses it. */
  async function attach(partition: string, { allowNetwork = false, owner = WINDOW } = {}) {
    const { createBrowserWindowShell } = await import("../src/main/shell/browser-windows.js");
    const { createHtmlPreview } = await import("../src/main/html-preview-protocol.js");
    const sent: unknown[][] = [];
    const contents = Object.assign(new EventEmitter(), {
      id: WINDOW,
      send: (...args: unknown[]) => void sent.push(args),
    });
    createBrowserWindowShell({
      mainWindows: new Set(),
      panelAppBridge: { registerGuest() {} },
      appRendererNavigation: { bind() {}, assertSender() {} },
      mainDirectory: "/app/main",
    } as never).hardenWebviewGuests({
      id: 6,
      webContents: contents,
      isDestroyed: () => false,
    } as never);

    const src = (await createHtmlPreview(owner, join(folder, "page.html"), allowNetwork))!;
    const webPreferences: Electron.WebPreferences = { partition: "elsewhere", preload: "/a.cjs" };
    let refused = false;
    const event = { preventDefault: () => void (refused = true) };
    contents.emit("will-attach-webview", event, webPreferences, { src, partition });
    if (refused) return null;

    let openWindow: (details: { url: string }) => { action: string } = () => ({ action: "allow" });
    let webRtcPolicy: string | undefined;
    const guest = Object.assign(new EventEmitter(), {
      id: nextGuest++,
      getURL: () => src,
      setWindowOpenHandler: (handler: typeof openWindow) => void (openWindow = handler),
      setWebRTCIPHandlingPolicy: (policy: string) => void (webRtcPolicy = policy),
      executeJavaScriptInIsolatedWorld: async () => undefined,
    });
    contents.emit("did-attach-webview", {}, guest);
    return {
      webPreferences,
      webRtcPolicy,
      src,
      sent,
      openWindow: (url: string) => openWindow({ url }).action,
      /** Whether the page may go to `url` itself. */
      goTo(url: string) {
        let stopped = false;
        guest.emit("will-navigate", { preventDefault: () => void (stopped = true) }, url);
        return !stopped;
      },
    };
  }

  test("an offline page cannot send an address to the window it is shown in", async () => {
    const page = (await attach(HTML_PREVIEW_OFFLINE_PARTITION))!;
    expect(page.openWindow("https://example.test/?q=read")).toBe("deny");
    expect(page.goTo("https://example.test/?q=read")).toBe(false);
    expect(page.sent).toEqual([]);
    expect(page.goTo(new URL("other.html", page.src).href)).toBe(true);
    expect(page.webPreferences).toMatchObject({
      partition: HTML_PREVIEW_OFFLINE_PARTITION,
      sandbox: true,
      additionalArguments: ["--blink-settings=dnsPrefetchingEnabled=false"],
    });
    expect(page.webPreferences.preload).toBeUndefined();
    expect(page.webRtcPolicy).toBe("disable_non_proxied_udp");
  });

  test("a page that may use the network opens its web links in the window", async () => {
    const page = (await attach(HTML_PREVIEW_PARTITION, { allowNetwork: true }))!;
    expect(page.openWindow("https://example.test/a")).toBe("deny");
    expect(page.goTo("https://example.test/b")).toBe(false);
    expect(page.sent).toEqual(
      ["https://example.test/a", "https://example.test/b"].map((url) => [
        "html-preview:open-url",
        { preview: page.src, url },
      ]),
    );
    expect(page.webPreferences.partition).toBe(HTML_PREVIEW_PARTITION);
    expect(page.webPreferences.additionalArguments).toBeUndefined();
    expect(page.webRtcPolicy).toBeUndefined();
  });

  test("a page opens only in a preview partition, and only in the window it was opened for", async () => {
    for (const partition of ["persist:browser", ""]) expect(await attach(partition)).toBeNull();
    for (const partition of [HTML_PREVIEW_PARTITION, HTML_PREVIEW_OFFLINE_PARTITION])
      expect(await attach(partition, { owner: WINDOW + 1 })).toBeNull();
  });
}
