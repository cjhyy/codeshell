import { createContext } from "react";
import type { PanelBucketState } from "../app/appUtils";
import { parseTerminalTabsState } from "./terminalTabsState";

/** A palette command can only return to a named, existing sub-tab. Never
 * carry a package digest, executable, command text or a Session request. */
export interface PanelTerminalTarget {
  dockId: string;
  id: string;
  appId: string;
}

export const PanelTerminalFocus = createContext<{
  target: PanelTerminalTarget;
  consume: () => void;
} | null>(null);

export function panelTerminalChoices(
  state: PanelBucketState,
  select: (target: PanelTerminalTarget) => void,
) {
  const dock = state.tabs.find((tab) => tab.kind === "terminal");
  if (!dock) return [];
  const tabs = parseTerminalTabsState(dock.restore)?.terminals ?? [];
  return tabs.flatMap(({ id, name, panelAppId }, index) => {
    if (!panelAppId) return [];
    return [
      {
        id,
        appId: panelAppId,
        name: name || panelAppId,
        number: index + 1,
        run: () => select({ dockId: dock.id, id, appId: panelAppId }),
      },
    ];
  });
}

export function showPanelTerminal(
  state: PanelBucketState,
  target: PanelTerminalTarget,
): PanelBucketState {
  const dock = state.tabs.find((tab) => tab.kind === "terminal" && tab.id === target.dockId);
  if (
    !parseTerminalTabsState(dock?.restore)?.terminals.some(
      (tab) => tab.id === target.id && tab.panelAppId === target.appId,
    )
  )
    return state;
  return {
    ...state,
    open: true,
    activeId: target.dockId,
    requestNonce: state.requestNonce + 1,
    requestKind: null,
    terminalFocus: target,
  };
}
