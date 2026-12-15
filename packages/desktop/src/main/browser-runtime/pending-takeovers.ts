import {
  PENDING_TAKEOVERS_CHANGED,
  type PendingBrowserTakeover,
} from "../../shared/pending-notices.js";
import type { BrowserTakeovers } from "./takeover.js";

/**
 * The waiting handoffs one window may see: only sessions its existing
 * per-session browser authorization accepts. A refused session is left out
 * without saying why.
 */
export function pendingTakeoversFor(
  takeovers: Pick<BrowserTakeovers, "waitingList">,
  mayPresent: (sessionId: string) => boolean,
): PendingBrowserTakeover[] {
  return takeovers.waitingList().filter(({ sessionId }) => {
    try {
      return mayPresent(sessionId);
    } catch {
      return false;
    }
  });
}

interface AnnouncedWindow {
  isDestroyed(): boolean;
  webContents: { isDestroyed(): boolean; send(channel: string): void };
}

/** Tell every window that the waiting handoffs changed; each asks for its own list. */
export function announceTakeoverChanges(
  takeovers: Pick<BrowserTakeovers, "onChange">,
  windows: () => Iterable<AnnouncedWindow>,
): () => void {
  return takeovers.onChange(() => {
    for (const window of windows()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
      window.webContents.send(PENDING_TAKEOVERS_CHANGED);
    }
  });
}
