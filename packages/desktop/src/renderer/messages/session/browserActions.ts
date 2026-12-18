import type { BrowserActivityPage, BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";

export type BrowserPeer = {
  hostId: string;
  page(sessionId: string, ids: string[]): Promise<BrowserActivityPage | null>;
  takeover(
    sessionId: string,
    id: string,
    action: "status" | "open" | "return" | "cancel",
  ): Promise<BrowserTakeoverReceipt | null>;
};
// Installed only by the owner of the local Host connection. A remote view
// never falls through to a similarly named session on this computer.
export function desktopBrowserActions(hostId: string): BrowserPeer {
  return {
    hostId,
    page: (sessionId, ids) => window.codeshell.browserActivity(sessionId, ids),
    takeover: (sessionId, id, action) => window.codeshell.browserTakeover(sessionId, id, action),
  };
}
