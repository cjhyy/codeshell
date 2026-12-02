/**
 * The user-visible half of a Session's built-in browser.
 *
 * A Session's browser has two kinds of tab: the agent's own background tab,
 * owned by the Browser Runtime, and the tabs the user sees in the browser panel
 * (docked, or popped out into its own window). This module answers what the
 * dispatcher needs to know about the second kind, and can put a page there.
 *
 * Every lookup is scoped to the Session's own bucket. A tab id that belongs to
 * another conversation's browser simply does not resolve.
 */
import type { BrowserTab } from "@cjhyy/code-shell-core";
import {
  activeGuestForBucket,
  bucketForSession,
  guestRecordForId,
  listGuestsForBucket,
} from "../browser-driver/active-guest.js";
import { browserHostHooks } from "./host-hooks.js";

/** Renderer event: surface the browser panel of a bucket and load a URL in a new tab. */
export const BROWSER_OPEN_URL_CHANNEL = "browser:open-url";
const OPEN_TIMEOUT_MS = 15_000;
const OPEN_POLL_MS = 100;

export interface SessionPanelTabs {
  /** Panel and popped-out tabs of the Session's browser. `active` is left false. */
  list(sessionId: string): BrowserTab[];
  /** The guest behind a tab id of this Session's browser, or undefined. */
  guestIdFor(sessionId: string, tabId: string | undefined): number | undefined;
  /** The panel tab the user most recently looked at. */
  focusedGuestId(sessionId: string): number | undefined;
  /** Open a URL in the panel; resolves with the new tab's guest, or undefined. */
  open(sessionId: string, url: string): Promise<number | undefined>;
}

export interface SessionPanelTabsDeps {
  /** Deliver the open request to the window showing this Session; false when none can. */
  send: (
    sessionId: string,
    bucket: string,
    url: string,
    preferredWindowId: number | undefined,
  ) => boolean | Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timeoutMs: number;
}

export function createSessionPanelTabs(deps: Partial<SessionPanelTabsDeps> = {}): SessionPanelTabs {
  const resolved: SessionPanelTabsDeps = {
    send: sendOpenUrl,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    timeoutMs: OPEN_TIMEOUT_MS,
    ...deps,
  };
  const guestIdFor = (sessionId: string, tabId: string | undefined): number | undefined => {
    if (!tabId || !/^\d{1,15}$/u.test(tabId)) return undefined;
    const bucket = bucketForSession(sessionId);
    const record = bucket ? guestRecordForId(Number(tabId)) : null;
    return record && record.bucket === bucket ? record.guestId : undefined;
  };
  return {
    list(sessionId) {
      const bucket = bucketForSession(sessionId);
      if (!bucket) return [];
      return listGuestsForBucket(bucket).map((tab) => ({
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        active: false,
        status: "open" as const,
        placement:
          guestRecordForId(Number(tab.tabId))?.source === "popout"
            ? ("window" as const)
            : ("panel" as const),
        // The registry's "active" is the tab the user last focused in the panel.
        ...(tab.active ? { focused: true } : {}),
      }));
    },
    guestIdFor,
    focusedGuestId(sessionId) {
      const bucket = bucketForSession(sessionId);
      return bucket ? activeGuestForBucket(bucket)?.guestId : undefined;
    },
    async open(sessionId, url) {
      const bucket = bucketForSession(sessionId);
      if (!bucket) return undefined;
      const before = new Map(listGuestsForBucket(bucket).map((tab) => [tab.tabId, tab.url]));
      const existing = activeGuestForBucket(bucket);
      const preferredWindowId = existing ? guestRecordForId(existing.guestId)?.windowId : undefined;
      if (!(await resolved.send(sessionId, bucket, url, preferredWindowId))) return undefined;
      const deadline = resolved.now() + resolved.timeoutMs;
      for (;;) {
        const tabs = listGuestsForBucket(bucket);
        // The panel opens a new tab, except that a lone blank tab is reused:
        // then the page shows up as an existing tab leaving its old address.
        const opened =
          tabs.find((tab) => !before.has(tab.tabId)) ??
          tabs.find((tab) => tab.url !== before.get(tab.tabId) && /^https?:/iu.test(tab.url));
        if (opened) return Number(opened.tabId);
        if (resolved.now() >= deadline) return undefined;
        await resolved.sleep(OPEN_POLL_MS);
      }
    },
  };
}

/**
 * Send the open request to one window: the renderer that owns the Session,
 * else the window already hosting this Session's panel tabs. Never broadcast:
 * a second window showing another conversation must not open this page.
 */
async function sendOpenUrl(
  sessionId: string,
  bucket: string,
  url: string,
  fallbackWindowId: number | undefined,
): Promise<boolean> {
  const { BrowserWindow, webContents } = await import("electron");
  const ownerId = browserHostHooks()?.ownerWebContentsId?.(sessionId);
  const owner = ownerId === undefined ? undefined : webContents.fromId(ownerId);
  let window = owner && !owner.isDestroyed() ? BrowserWindow.fromWebContents(owner) : null;
  if ((!window || window.isDestroyed()) && fallbackWindowId !== undefined) {
    window = BrowserWindow.fromId(fallbackWindowId);
  }
  if (!window || window.isDestroyed()) return false;
  window.webContents.send(BROWSER_OPEN_URL_CHANNEL, { sessionId, bucket, url });
  return true;
}

export const sessionPanelTabs = createSessionPanelTabs();
