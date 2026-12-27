import type { PanelBucketState } from "../app/appUtils";
import { nextPanelTabId } from "./panelTabIds";

function startupKey(projectPath: string, appId: string) {
  return "codeshell.panelStartup.v1:" + JSON.stringify([projectPath, appId]);
}

// App IDs cannot contain a colon. Store a single choice per project so two
// windows cannot leave two different preferred panels checked.
const firstKey = (projectPath: string) => startupKey(projectPath, ":first");

export function firstStartupPanel(projectPath: string): string | null {
  try {
    const id = localStorage.getItem(firstKey(projectPath));
    return id && panelOpensOnStartup(projectPath, id) ? id : null;
  } catch {
    return null;
  }
}

export function setFirstStartupPanel(projectPath: string, appId: string | null) {
  const key = firstKey(projectPath);
  if (appId === null) localStorage.removeItem(key);
  else {
    if (!panelOpensOnStartup(projectPath, appId)) throw new Error("Panel startup is disabled");
    localStorage.setItem(key, appId);
  }
  for (const notify of startupListeners.get(key) ?? []) notify();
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
  else {
    if (firstStartupPanel(projectPath) === appId) setFirstStartupPanel(projectPath, null);
    localStorage.removeItem(key);
  }
  for (const notify of startupListeners.get(key) ?? []) notify();
}

const startupListeners = new Map<string, Set<() => void>>();

/** The browser dispatches storage events across windows, but not to the writer's own window. */
export function subscribePanelStartup(projectPath: string, appId: string, notify: () => void) {
  return subscribeKey(startupKey(projectPath, appId), notify);
}

export function subscribeFirstStartupPanel(projectPath: string, notify: () => void) {
  return subscribeKey(firstKey(projectPath), notify);
}

function subscribeKey(key: string, notify: () => void) {
  const listeners = startupListeners.get(key) ?? new Set();
  listeners.add(notify);
  startupListeners.set(key, listeners);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) notify();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) startupListeners.delete(key);
    window.removeEventListener("storage", onStorage);
  };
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
