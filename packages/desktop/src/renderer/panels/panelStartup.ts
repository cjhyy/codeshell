import type { PanelBucketState } from "../app/appUtils";
import type { OpenTab } from "./PanelArea";
import type { PanelEntry } from "./PanelRegistry";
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

/** The manual action uses only visible results. Both paths read the same
 * opt-ins and prefer the same starred view, independent of terminal grants. */
export function selectedStartupKinds(projectPath: string, entries: readonly PanelEntry[]) {
  const preferred = firstStartupPanel(projectPath);
  const kinds: string[] = [];
  for (const entry of entries) {
    if (
      entry.owner.kind !== "panel-app" ||
      entry.internalOnly ||
      !panelOpensOnStartup(projectPath, entry.owner.appId)
    )
      continue;
    if (entry.owner.appId === preferred) kinds.unshift(entry.key);
    else kinds.push(entry.key);
  }
  return kinds;
}

export function planStartupViews(tabs: readonly OpenTab[], kinds: readonly string[]) {
  const added: OpenTab[] = [];
  let first: OpenTab | undefined;
  for (const kind of kinds) {
    let tab = tabs.find((item) => item.kind === kind) ?? added.find((item) => item.kind === kind);
    if (!tab) {
      tab = { id: nextPanelTabId(kind, tabs), kind };
      added.push(tab);
    }
    first ??= tab;
  }
  return { first, added };
}

export function addStartupPanels(
  state: PanelBucketState,
  kinds: readonly string[],
): PanelBucketState {
  // If the user has already acted on this dock while discovery was in flight, defer to them.
  if (state.requestNonce || !kinds.length) return state;
  const { first, added } = planStartupViews(state.tabs, kinds);
  if (!first) return state;
  const existing = state.open && state.tabs.find((tab) => tab.id === state.activeId);
  if (existing && !added.length) return state;
  return {
    ...state,
    tabs: [...state.tabs, ...added],
    open: true,
    activeId: existing ? existing.id : first.id,
  };
}
