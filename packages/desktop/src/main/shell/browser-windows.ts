import { registerLoginPopups } from "../browser-host/login-popup.js";
import { installWebPermissions } from "../browser-host/web-permissions.js";
import { BrowserWindow, ipcMain, session, type WebContents } from "electron";
import {
  HTML_PREVIEW_OFFLINE_PARTITION,
  HTML_PREVIEW_SCHEME,
  isHtmlPreviewPartition,
  isHtmlPreviewPath,
} from "../../shared/html-preview.js";
import {
  htmlPreviewGrantOwner,
  htmlPreviewMayUseNetwork,
  isSameHtmlPreview,
} from "../html-preview-protocol.js";
import { resolve } from "node:path";
import {
  guestRecordForId,
  rememberAttachedGuest,
  registerAttachedGuestMetadata,
  type GuestRecord,
} from "../browser-driver/active-guest.js";
import { BROWSER_PARTITION } from "../credentials-service.js";
import { isProfileBrowserPartition } from "../../shared/browser-profile.js";
import {
  preparedPanelAppPartitionProjectPath,
  validatePanelAppEntryUrl,
} from "../panel-app-protocol.js";
import type { PanelAppBridge } from "../panel-app-bridge.js";
import type { AppRendererNavigation } from "../app-renderer-navigation.js";
import { registerBrowserPopoutIpc } from "../browser-popout-ipc.js";
import { dlog } from "../desktop-logger.js";

export function createBrowserWindowShell({
  mainWindows,
  panelAppBridge,
  appRendererNavigation,
  mainDirectory,
}: {
  mainWindows: Set<BrowserWindow>;
  panelAppBridge: Pick<PanelAppBridge, "registerGuest">;
  appRendererNavigation: Pick<AppRendererNavigation, "bind" | "assertSender">;
  mainDirectory: string;
}) {
  /**
   * Harden the browser-panel <webview> guests hosted in `win`: no node, sandboxed,
   * isolated, web-security on, no renderer-driven popups, http(s)/about only — and
   * pin them to the shared `persist:browser` partition (a SEPARATE session from
   * defaultSession). The partition is what keeps the renderer-CSP `onHeadersReceived`
   * (registered on defaultSession) from touching guest requests, so a guest site's
   * own /_next/static/*.woff2 fonts aren't refused against our `font-src 'self'`.
   * Must run for EVERY window that hosts a BrowserPanel (main + browser popout).
   */
  /**
   * Preview pages may move between files of their own grant. A web link opens
   * in the browser panel, like a web link clicked in chat, unless the page is
   * offline: its address can carry what the page read. Every other scheme
   * (file:, app schemes, javascript:) is dropped.
   */
  function hardenHtmlPreviewGuest(guest: WebContents, win: BrowserWindow): void {
    const openWebLink = (url: string) => {
      if (/^https?:/i.test(url) && htmlPreviewMayUseNetwork(guest.getURL()) && !win.isDestroyed())
        win.webContents.send("html-preview:open-url", { preview: guest.getURL(), url });
    };
    // Electron skips setWindowOpenHandler for target=_blank clicks inside a
    // <webview> (electron/electron#30886). From an isolated world, turn those
    // clicks into ordinary navigations, which will-navigate below routes.
    guest.on("dom-ready", () => {
      void guest
        .executeJavaScriptInIsolatedWorld(1001, [
          {
            code: `document.addEventListener("click", (event) => {
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!anchor || event.defaultPrevented) return;
  const target = (anchor.getAttribute("target") || "").toLowerCase();
  if (target === "" || target === "_self") return;
  event.preventDefault();
  window.location.href = anchor.href;
}, true);`,
          },
        ])
        .catch(() => undefined);
    });
    guest.setWindowOpenHandler(({ url }) => {
      openWebLink(url);
      return { action: "deny" };
    });
    guest.on("will-navigate", (event, url) => {
      if (isSameHtmlPreview(guest.getURL(), url)) return;
      event.preventDefault();
      openWebLink(url);
    });
    guest.on("will-redirect", (event, url) => {
      if (!isSameHtmlPreview(guest.getURL(), url)) event.preventDefault();
    });
  }

  function hardenWebviewGuests(
    win: BrowserWindow,
    popoutSource?: Pick<GuestRecord, "bucket" | "partition">,
  ): void {
    const pendingWebviews: Array<
      | { kind: "browser"; partition: string }
      | { kind: "html-preview"; partition: string }
      | {
          kind: "panel-app";
          partition: string;
          resource: NonNullable<ReturnType<typeof validatePanelAppEntryUrl>>;
        }
    > = [];
    win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      const requestedSrc = String(params.src ?? "");
      if (requestedSrc.startsWith(`${HTML_PREVIEW_SCHEME}:`)) {
        // A rendered local .html page: only a grant this window minted, only in
        // an isolated preview partition, and with no preload at all.
        const partition = String(params.partition ?? "");
        if (
          htmlPreviewGrantOwner(requestedSrc) !== win.webContents.id ||
          !isHtmlPreviewPartition(partition)
        ) {
          event.preventDefault();
          return;
        }
        // Electron filled this in before asking; run the guest where it was checked.
        webPreferences.partition = partition;
        delete webPreferences.preload;
        webPreferences.nodeIntegration = false;
        webPreferences.nodeIntegrationInSubFrames = false;
        webPreferences.contextIsolation = true;
        webPreferences.sandbox = true;
        webPreferences.webSecurity = true;
        // Popups stay enabled only so setWindowOpenHandler sees (and denies) them.
        (params as Record<string, unknown>).allowpopups = true;
        // Looking a name up already tells others something, and no request
        // filter or proxy sees it.
        if (partition === HTML_PREVIEW_OFFLINE_PARTITION)
          webPreferences.additionalArguments = ["--blink-settings=dnsPrefetchingEnabled=false"];
        pendingWebviews.push({ kind: "html-preview", partition });
        return;
      }
      const panelAppResource = validatePanelAppEntryUrl(String(params.src ?? ""));
      if (String(params.src ?? "").startsWith("cspanel:")) {
        if (
          !panelAppResource ||
          !preparedPanelAppPartitionProjectPath(
            panelAppResource.descriptor.hostId,
            String(params.partition ?? ""),
          )
        ) {
          event.preventDefault();
          return;
        }
        webPreferences.preload = resolve(mainDirectory, "..", "preload", "panel-app.cjs");
        webPreferences.nodeIntegration = false;
        webPreferences.nodeIntegrationInSubFrames = false;
        webPreferences.contextIsolation = true;
        webPreferences.sandbox = true;
        webPreferences.webSecurity = true;
        (params as Record<string, unknown>).allowpopups = false;
        pendingWebviews.push({
          kind: "panel-app",
          partition: String(params.partition),
          resource: panelAppResource,
        });
        return;
      }
      // Ignore any renderer/page-supplied preload and pin the audited minimal
      // guest bridge. It runs in Electron's isolated preload world and exposes
      // nothing to page JavaScript; only trusted clicks can sendToHost.
      webPreferences.preload = resolve(mainDirectory, "..", "preload", "browser-guest.cjs");
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
      // Electron only dispatches window.open to our handler when allowpopups is enabled.
      (params as Record<string, unknown>).allowpopups = true;
      // Partition = the profile's cookie jar, shared by panel, task window and Cookie restore.
      // Refuse session-derived jars (nothing else writes them); absent → legacy shared partition.
      const wantPartition = typeof params.partition === "string" ? params.partition : "";
      if (popoutSource && wantPartition !== popoutSource.partition) {
        event.preventDefault();
        return;
      }
      if (wantPartition && !isProfileBrowserPartition(wantPartition)) {
        dlog("browser", "webview_partition_rejected", { partition: wantPartition.slice(0, 200) });
        event.preventDefault();
        return;
      }
      params.partition = wantPartition || BROWSER_PARTITION;
      installWebPermissions(session.fromPartition(params.partition));
      pendingWebviews.push({ kind: "browser", partition: String(params.partition) });
    });
    win.webContents.on("did-attach-webview", (_e, guest) => {
      const attached = pendingWebviews.shift() ?? {
        kind: "browser" as const,
        partition: BROWSER_PARTITION,
      };
      if (attached.kind === "html-preview") {
        hardenHtmlPreviewGuest(guest, win);
        if (attached.partition === HTML_PREVIEW_OFFLINE_PARTITION)
          guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
        // A browser-panel tab showing a local page is one of the conversation's
        // tabs (the renderer registers it like any other); a Files-panel
        // preview never registers and simply expires with its guest.
        rememberAttachedGuest({ guest, windowId: win.id, partition: attached.partition });
        if (popoutSource) {
          registerAttachedGuestMetadata({
            guestId: guest.id,
            windowId: win.id,
            partition: attached.partition,
            bucket: popoutSource.bucket,
            source: "popout",
            active: true,
          });
        }
        return;
      }
      if (attached.kind === "panel-app") {
        const projectPath = preparedPanelAppPartitionProjectPath(
          attached.resource.descriptor.hostId,
          attached.partition,
        );
        if (!projectPath) {
          guest.stop();
          return;
        }
        panelAppBridge.registerGuest(guest, win, attached.resource, projectPath);
        return;
      }
      const partition = attached.partition;
      rememberAttachedGuest({ guest, windowId: win.id, partition });
      if (popoutSource) {
        registerAttachedGuestMetadata({
          guestId: guest.id,
          windowId: win.id,
          partition,
          bucket: popoutSource.bucket,
          source: "popout",
          active: true,
        });
      }
      registerLoginPopups(guest, {
        openLink: (url) => {
          if (win.isDestroyed()) return;
          const bucket = guestRecordForId(guest.id)?.bucket;
          win.webContents.send("browser:open-tab", { url, bucket: bucket ?? undefined });
        },
      });
      guest.on("will-navigate", (ev, url) => {
        if (!/^(https?|about):/i.test(url)) ev.preventDefault();
      });
    });
  }

  /** Tracks the popout browser windows so we can route anchors back to a parent. */
  const popoutParents = new Map<number, number>(); // popout wc id -> parent window id
  const browserAnchorsByParent = new Map<number, unknown[]>();

  /**
   * Open a standalone browser window (the popout). It loads the same renderer
   * with `?popout=browser`, which mounts just the browser panel full-window.
   * Element-pick anchors made in here are forwarded to `parent` so they land in
   * the main window's composer.
   */
  async function createBrowserPopout(
    parent: BrowserWindow,
    initialUrl?: string,
    source?: Pick<GuestRecord, "bucket" | "partition">,
  ): Promise<void> {
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      title: "浏览器",
      webPreferences: {
        preload: resolve(mainDirectory, "..", "preload", "index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: true,
      },
    });
    appRendererNavigation.bind(win.webContents);
    const wcId = win.webContents.id;
    popoutParents.set(wcId, parent.id);
    win.on("closed", () => popoutParents.delete(wcId));
    // Same guest hardening as the main window — the popout hosts a BrowserPanel
    // too, so without this its <webview> guest landed in defaultSession and got
    // our renderer CSP (refusing the site's own fonts). Pins it to persist:browser.
    hardenWebviewGuests(win, source);

    // Diagnose a blank popout: surface load failures + the popout renderer's own
    // console errors into the main log (the popout has no DevTools by default).
    win.webContents.on("did-fail-load", (_e, code, desc, validatedUrl) => {
      dlog("main", "browser-popout.did-fail-load", { code, desc, validatedUrl });
    });
    win.webContents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
      if (level === "warning" || level === "error")
        dlog("main", "browser-popout.console", { level, message, line, sourceId });
    });

    const query: Record<string, string> = { popout: "browser" };
    if (source) Object.assign(query, { bucket: source.bucket, partition: source.partition });
    if (initialUrl) query.url = initialUrl;
    const devUrl = process.env.VITE_DEV_URL;
    try {
      if (devUrl) {
        const u = new URL(devUrl);
        for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
        dlog("main", "browser-popout.loadURL", { url: u.toString() });
        await win.loadURL(u.toString());
      } else {
        dlog("main", "browser-popout.loadFile", { query });
        await win.loadFile(resolve(mainDirectory, "..", "renderer", "index.html"), { query });
      }
      // Seed the freshly-loaded popout with the current anchor snapshot so it
      // echoes annotations made before it was opened (state-down pipe).
      if (!win.isDestroyed()) {
        win.webContents.send("browser:anchors-state", browserAnchorsByParent.get(parent.id) ?? []);
      }
    } catch (e) {
      dlog("main", "browser-popout.load-threw", { error: String(e) });
    }
  }

  // Open the standalone browser popout, parented to the requesting window so its
  // element-pick anchors route back to that window's composer.
  ipcMain.handle("browser:popout", async (e, initialUrl?: string, sourceGuestId?: unknown) => {
    appRendererNavigation.assertSender(e);
    const parent = BrowserWindow.fromWebContents(e.sender);
    if (!parent || !mainWindows.has(parent)) return;
    let normalizedUrl: string | undefined;
    if (initialUrl !== undefined) {
      if (
        typeof initialUrl !== "string" ||
        initialUrl.length > 8_192 ||
        initialUrl.includes("\0")
      ) {
        throw new Error("invalid browser popout URL");
      }
      const parsed = new URL(initialUrl);
      // A local page pops out by its file address; the popout mints its own preview.
      const localPage = parsed.protocol === "file:" && isHtmlPreviewPath(parsed.pathname);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && !localPage) {
        throw new Error("browser popout URL must use HTTP or HTTPS");
      }
      normalizedUrl = parsed.toString();
    }
    const source = typeof sourceGuestId === "number" ? guestRecordForId(sourceGuestId) : undefined;
    if (sourceGuestId !== undefined && (!source || source.windowId !== parent.id))
      throw new Error("The browser tab is no longer attached to the requesting window");
    await createBrowserPopout(parent, normalizedUrl, source ?? undefined);
  });

  registerBrowserPopoutIpc({ mainWindows, popoutParents, browserAnchorsByParent });
  return {
    hardenWebviewGuests,
    releaseParent: (id: number) => browserAnchorsByParent.delete(id),
    /** A browser popout window may open local pages like the main window. */
    isBrowserPopout: (contents: WebContents) => popoutParents.has(contents.id),
  };
}
