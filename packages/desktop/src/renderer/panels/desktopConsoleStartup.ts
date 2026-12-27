import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction, RefObject } from "react";
import type { PanelBucketState } from "../app/appUtils";
import type { ConsoleChoice } from "./panelConsoleChoices";
import { nextPanelTabId } from "./panelTabIds";
import { ptyId } from "./terminalLifecycle";
import { addTerminal, MAX_TERMINALS, type TerminalTabsState } from "./terminalTabsState";

// Kept only on the current bucket during startup. Terminals saved to disk
// contain display names and app IDs only, never the authority to launch.
export interface DesktopConsoleRequest {
  projectPath: string;
  dockId: string;
  choices: ConsoleChoice[];
}
export const DesktopConsoleStartup = createContext<{
  request: DesktopConsoleRequest;
  consume: () => void;
} | null>(null);

export function planDesktopConsoles(initial: TerminalTabsState, choices: ConsoleChoice[]) {
  let state = initial;
  const plans = new Map<string, ConsoleChoice>();
  const skipped = new Set<string>();
  for (const choice of choices) {
    const existing = state.terminals.find((item) => item.panelAppId === choice.appId);
    let id = existing?.id;
    if (!id) {
      if (state.terminals.length >= MAX_TERMINALS) {
        skipped.add(choice.appId);
        continue;
      }
      id = nextPanelTabId(
        "terminal",
        state.terminals.map((item) => ({ id: item.id, kind: "terminal" })),
      );
      state = addTerminal(state, id, choice);
    }
    plans.set(id, choice);
  }
  if (state !== initial)
    state = { ...state, activeId: initial.activeId ?? state.terminals[0]?.id ?? null };
  return { state, plans, skipped: [...skipped] };
}

export function scheduleDesktopConsoles(
  state: PanelBucketState,
  projectPath: string,
  choices: ConsoleChoice[],
): PanelBucketState {
  if (state.requestNonce || !choices.length) return state;
  const existing = state.tabs.find((tab) => tab.kind === "terminal");
  const dockId = existing?.id ?? nextPanelTabId("terminal", state.tabs);
  // A fresh dock starts only the approved consoles, never an extra login shell.
  const tabs = existing
    ? state.tabs
    : [
        ...state.tabs,
        {
          id: dockId,
          kind: "terminal",
          restore: planDesktopConsoles({ v: 1, terminals: [], activeId: null }, choices).state,
        },
      ];
  return {
    ...state,
    tabs,
    open: true,
    activeId:
      state.open && state.tabs.some((tab) => tab.id === state.activeId) ? state.activeId : dockId,
    desktopConsoles: { projectPath, dockId, choices },
  };
}

/** Pre-start in Main. A normal TerminalView can then attach to that exact
 * session and replay the first prompt, just as it does for a manual launch. */
export function useDesktopConsoleStartup(
  bucket: string,
  tabId: string,
  project: string | null | undefined,
  current: RefObject<TerminalTabsState>,
  setState: Dispatch<SetStateAction<TerminalTabsState>>,
) {
  const boot = useContext(DesktopConsoleStartup);
  const consumed = useRef<DesktopConsoleRequest | null>(null);
  const pending = useRef(new Set<string>());
  const [opening, setOpening] = useState<ReadonlySet<string>>(new Set());
  const [skipped, setSkipped] = useState<string[]>([]);
  useEffect(() => {
    // Late validation for a replaced project must never consume a new
    // project's request with the same restored tab id.
    const owned = new Set<string>();
    pending.current = owned;
    setOpening((previous) => (previous.size ? new Set() : previous));
    setSkipped((previous) => (previous.length ? [] : previous));
    return () => owned.clear();
  }, [bucket, tabId, project]);
  useEffect(() => {
    if (!boot || boot.request.dockId !== tabId || boot.request === consumed.current) return;
    const { request } = boot;
    // StrictMode may immediately unmount and remount the dock. Start only
    // after a surviving effect, not twice from the two simulated mounts.
    let canceled = false;
    queueMicrotask(() => {
      if (canceled || consumed.current === request) return;
      consumed.current = request;
      boot.consume();
      if (!project || project !== request.projectPath) return;
      const { state, plans, skipped } = planDesktopConsoles(current.current, request.choices);
      setSkipped(skipped);
      if (!plans.size) return;
      if (state !== current.current) setState(state);
      const live = pending.current;
      for (const id of plans.keys()) live.add(id);
      setOpening(new Set(live));
      for (const [id, choice] of plans) {
        const sessionId = ptyId(bucket, id);
        void window.codeshell
          .ptyStart({
            sessionId,
            cwd: project,
            panelConsole: {
              appId: choice.appId,
              packageDigest: choice.packageDigest,
              startup: true,
            },
          })
          .then(async (result) => {
            // A close during validation must not orphan a newly started child.
            if (result.ok && !live.has(id)) await window.codeshell.ptyKill(sessionId);
          })
          .catch(() => {})
          .finally(() => {
            // Failure falls back to the standard attach-only view. A live
            // process is reused, otherwise the user gets an explicit Reopen.
            if (live.delete(id)) setOpening(new Set(live));
          });
      }
    });
    return () => {
      canceled = true;
    };
  }, [boot, bucket, tabId, project, current, setState]);
  return {
    opening,
    skipped,
    dismissSkipped: () => setSkipped([]),
    cancel: (id: string) => {
      if (pending.current.delete(id)) setOpening(new Set(pending.current));
    },
  };
}
