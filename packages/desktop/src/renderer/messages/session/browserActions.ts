import type { BrowserActivityPage, BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";

export type BrowserPeer = {
  hostId: string;
  title?(sessionId: string, ids: string[]): Promise<string | null>;
  page(sessionId: string, ids: string[]): Promise<BrowserActivityPage | null>;
  takeover(
    sessionId: string,
    id: string,
    action: "status" | "open" | "return" | "cancel",
  ): Promise<BrowserTakeoverReceipt | null>;
};
// Installed only by the owner of the local Host connection. A remote view
// never falls through to a similarly named session on this computer.
// One peer per Host: its identity is a dependency of the card's title and
// page reads, and the feed asks for it on every render.
const peers = new Map<string, BrowserPeer>();
export function desktopBrowserActions(hostId: string): BrowserPeer {
  let peer = peers.get(hostId);
  if (!peer) peers.set(hostId, (peer = createDesktopBrowserActions(hostId)));
  return peer;
}

function createDesktopBrowserActions(hostId: string): BrowserPeer {
  return {
    hostId,
    title: async (sessionId, ids) => window.codeshell.browserActivityTitle(sessionId, ids),
    page: (sessionId, ids) => window.codeshell.browserActivity(sessionId, ids),
    takeover: (sessionId, id, action) => window.codeshell.browserTakeover(sessionId, id, action),
  };
}
