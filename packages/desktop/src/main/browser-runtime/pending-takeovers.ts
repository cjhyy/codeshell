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

export interface TakeoverNotices {
  /** A window claimed a session (Main's real owner-claim point). */
  ownerClaimed(sessionId: string, ownerWebContentsId: number): void;
  /** A window's browser authority was forgotten, e.g. it closed. */
  windowForgotten(): void;
  /** A session's browser authority was forgotten, e.g. it is being deleted. */
  sessionForgotten(sessionId: string): void;
  dispose(): void;
}

/**
 * Tell every window, with nothing in the message, when what it may list
 * could have changed: a handoff started or ended, or a session that has a
 * waiting handoff changed hands, was forgotten or lost its window. Each
 * window then asks Main for its own list, checked against its own
 * authority, so nothing crosses windows. Notices in one turn are sent once;
 * events about sessions without a waiting handoff send nothing, and a
 * session re-claimed by the same window sends nothing.
 */
export function createTakeoverNotices(
  takeovers: Pick<BrowserTakeovers, "onChange" | "waitingList">,
  windows: () => Iterable<AnnouncedWindow>,
): TakeoverNotices {
  let scheduled = false;
  // Last claiming window of each session that has a waiting handoff.
  const owners = new Map<string, number>();
  const waiting = () => new Set(takeovers.waitingList().map((row) => row.sessionId));
  const notify = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const window of windows()) {
        if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
        window.webContents.send(PENDING_TAKEOVERS_CHANGED);
      }
    });
  };
  const unsubscribe = takeovers.onChange(() => {
    const current = waiting();
    for (const sessionId of owners.keys()) if (!current.has(sessionId)) owners.delete(sessionId);
    notify();
  });
  return {
    ownerClaimed(sessionId, ownerWebContentsId) {
      if (!waiting().has(sessionId)) {
        owners.delete(sessionId);
        return;
      }
      const previous = owners.get(sessionId);
      owners.set(sessionId, ownerWebContentsId);
      if (previous !== ownerWebContentsId) notify();
    },
    windowForgotten() {
      if (takeovers.waitingList().length > 0) notify();
    },
    sessionForgotten(sessionId) {
      owners.delete(sessionId);
      if (waiting().has(sessionId)) notify();
    },
    dispose: unsubscribe,
  };
}
