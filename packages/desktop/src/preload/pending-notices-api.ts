import type { IpcRenderer } from "electron";
import {
  PANEL_CONFIRMATIONS_CHANGED,
  PENDING_TAKEOVERS_CHANGED,
  readPendingPanelConfirmations,
  readPendingTakeovers,
  type PendingBrowserTakeover,
  type PendingPanelConfirmation,
} from "../shared/pending-notices";

/**
 * Read-only lists for the approvals page. Nothing here decides a request:
 * a handoff is returned or cancelled on its card in the session.
 */
export interface PendingNoticesApi {
  /** Browser handoffs waiting for a person, in sessions this window may present. */
  browserTakeovers(): Promise<PendingBrowserTakeover[]>;
  /** Panel confirmations waiting in this window; decided only in Main's own dialog. */
  panelConfirmations(): Promise<PendingPanelConfirmation[]>;
  /** Bring this window forward and open that confirmation's own dialog. */
  revealPanelConfirmation(id: string): Promise<boolean>;
  /** Called when any list may have changed; carries nothing, ask again. */
  onChanged(listener: () => void): () => void;
}

export function createPendingNoticesApi(
  ipcRenderer: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
): PendingNoticesApi {
  return {
    browserTakeovers: async () =>
      readPendingTakeovers(await ipcRenderer.invoke("browser-runtime:pending-takeovers")),
    panelConfirmations: async () =>
      readPendingPanelConfirmations(await ipcRenderer.invoke("panel-confirmations:list")),
    revealPanelConfirmation: async (id) =>
      (await ipcRenderer.invoke("panel-confirmations:reveal", id)) === true,
    onChanged(listener) {
      const changed = () => listener();
      ipcRenderer.on(PENDING_TAKEOVERS_CHANGED, changed);
      ipcRenderer.on(PANEL_CONFIRMATIONS_CHANGED, changed);
      return () => {
        ipcRenderer.removeListener(PENDING_TAKEOVERS_CHANGED, changed);
        ipcRenderer.removeListener(PANEL_CONFIRMATIONS_CHANGED, changed);
      };
    },
  };
}
