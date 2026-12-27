import type { PanelBucketState } from "../app/appUtils";
import { nextPanelTabId } from "./panelTabIds";

function startupKey(projectPath: string, appId: string) {
  return "codeshell.panelStartup.v1:" + JSON.stringify([projectPath, appId]);
}

/** A local UI preference only. It cannot grant a binding, run a CLI or configure a service. */
export function panelOpensOnStartup(projectPath: string, appId: string): boolean {
  try {
    return localStorage.getItem(startupKey(projectPath, appId)) === "1";
  } catch {
    return false;
  }
}

export function setPanelStartup(projectPath: string, appId: string, enabled: boolean) {
  const key = startupKey(projectPath, appId);
  if (enabled) localStorage.setItem(key, "1");
  else localStorage.removeItem(key);
}

export function addStartupPanels(
  state: PanelBucketState,
  kinds: readonly string[],
): PanelBucketState {
  // If the user has already acted on this dock while discovery was in flight, defer to them.
  if (state.requestNonce || !kinds.length) return state;
  const tabs = [...state.tabs];
  for (const kind of kinds) {
    if (!tabs.some((tab) => tab.kind === kind)) tabs.push({ id: nextPanelTabId(kind, tabs), kind });
  }
  const existing = state.open && tabs.find((tab) => tab.id === state.activeId);
  const activeId = existing ? existing.id : tabs.find((tab) => tab.kind === kinds[0])!.id;
  if (state.open && activeId === state.activeId && tabs.length === state.tabs.length) return state;
  return { ...state, tabs, open: true, activeId };
}
