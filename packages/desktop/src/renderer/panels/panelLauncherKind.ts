import type { PanelBucketState } from "../app/appUtils";
import { nextPanelTabId } from "./panelTabIds";

/** A dock-owned launcher tab, not a registered or Agent-callable panel. */
export const PANEL_LAUNCHER_KIND = "codeshell:new-tab";

/** Navigate only. Like +, this does not load guests or start a terminal. */
export function showStartupSettings(
  state: PanelBucketState,
  projectPath: string,
): PanelBucketState {
  const existing = state.tabs.find((tab) => tab.kind === PANEL_LAUNCHER_KIND);
  const tabId = existing?.id ?? nextPanelTabId(PANEL_LAUNCHER_KIND, state.tabs);
  const nonce = state.requestNonce + 1;
  return {
    ...state,
    tabs: existing ? state.tabs : [...state.tabs, { id: tabId, kind: PANEL_LAUNCHER_KIND }],
    open: true,
    activeId: tabId,
    requestKind: null,
    requestNonce: nonce,
    startupSettings: { tabId, projectPath, nonce },
    terminalFocus: undefined,
    desktopConsoles: undefined,
  };
}
