import { createContext, useEffect, useMemo, useState } from "react";
import type { PanelBucketState } from "../app/appUtils";
import { parseTerminalTabsState } from "./terminalTabsState";
import { nextPanelTabId } from "./panelTabIds";
import { PANEL_LAUNCHER_KIND } from "./panelLauncherKind";
import type { PanelConsoleConnection } from "./PanelTerminalMenu";

/** A palette command can only return to a named, existing sub-tab. Never
 * carry a package digest, executable, command text or a Session request. */
export interface PanelTerminalTarget {
  dockId: string;
  id: string;
  appId: string;
}

/** Share exact number matching across the dock and the command palette. */
export function terminalSearch(query: string) {
  query = query.trim();
  const number = query.match(/(?:^|\s(?:·\s)?)#(\d+)$/u);
  const terms = query.slice(0, number?.index).toLowerCase().match(/\S+/gu) ?? [];
  // Only existing tabs have a number. A package cannot satisfy even #0.
  return (position: number | null, aliases: string[]) => {
    if (number && String(position) !== number[1]) return false;
    const names = aliases.join("\n").toLowerCase();
    return terms.every((term) => names.includes(term));
  };
}

export type PanelTerminalRequest = PanelTerminalTarget | { dockId: string; picker: true };

/** Only show the same local menu as the launcher. No package identity or command
 * can travel through this request, including when a new shell is needed. */
export function showPanelPicker(state: PanelBucketState): PanelBucketState {
  const existing = state.tabs.find((tab) => tab.kind === "terminal");
  const dockId = existing?.id ?? nextPanelTabId("terminal", state.tabs);
  return {
    ...state,
    tabs: existing ? state.tabs : [...state.tabs, { id: dockId, kind: "terminal" }],
    open: true,
    activeId: dockId,
    requestNonce: state.requestNonce + 1,
    requestKind: null,
    terminalFocus: { dockId, picker: true },
  };
}

export const PanelTerminalFocus = createContext<{
  target: PanelTerminalRequest;
  consume: () => void;
} | null>(null);

interface TerminalActivity {
  active: string | null;
  connections: ReadonlyMap<string, PanelConsoleConnection>;
}

// A terminal's PTY events are already authoritative for the menu. Share
// only this small, transient snapshot with a launcher in the same dock.
// No terminal output or connection status is written to the saved layout.
function createActivity() {
  const listeners = new Set<() => void>();
  let snapshot: TerminalActivity | null = null;
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => snapshot,
    publish(value: TerminalActivity) {
      snapshot = value;
      for (const listener of listeners) listener();
      return () => {
        if (snapshot !== value) return;
        snapshot = null;
        for (const listener of listeners) listener();
      };
    },
  };
}

// A startup card targets one ID. A launcher search may intentionally match many.
export type PanelConsoleFilter = string | { appId: string };

export const PanelTerminalPicker = createContext<{
  open: boolean;
  initialFilter: string;
  exact: boolean;
  onOpenChange: (open: boolean, filter?: PanelConsoleFilter) => void;
  activity: ReturnType<typeof createActivity>;
} | null>(null);

export function usePanelTerminalPicker(scope: string, visible: boolean) {
  const activity = useMemo(createActivity, [scope]);
  const [requested, setRequested] = useState<{ scope: string; filter?: PanelConsoleFilter } | null>(
    null,
  );
  const open = visible && requested?.scope === scope;
  const query = open ? (requested.filter ?? "") : "";
  const exact = typeof query !== "string";
  const initialFilter = exact ? query.appId : query;
  useEffect(() => {
    // A retained terminal can request this scope in its child effect just
    // before the dock becomes visible. Only clear a stale request we saw.
    if (requested !== null && !open)
      setRequested((current) => (current === requested ? null : current));
  }, [open, requested]);
  return useMemo(
    () => ({
      open,
      activity,
      initialFilter,
      exact,
      onOpenChange: (next: boolean, filter?: PanelConsoleFilter) =>
        setRequested(next ? { scope, filter } : null),
    }),
    [open, scope, activity, initialFilter, exact],
  );
}

export function panelTerminalChoices(
  state: Pick<PanelBucketState, "tabs">,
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

/** Consume only the active launcher after validating the destination against
 * the latest dock. A closed or replaced terminal leaves the launcher intact. */
export function returnFromLauncher(
  state: PanelBucketState,
  target: PanelTerminalTarget,
): PanelBucketState {
  if (
    !state.open ||
    !state.tabs.some((tab) => tab.kind === PANEL_LAUNCHER_KIND && tab.id === state.activeId)
  )
    return state;
  const next = showPanelTerminal(state, target);
  if (next === state) return state;
  return { ...next, tabs: next.tabs.filter((tab) => tab.id !== state.activeId) };
}

export function showPanelTerminal(
  state: PanelBucketState,
  target: PanelTerminalRequest,
): PanelBucketState {
  if ("picker" in target) return state;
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
