import type { ConsoleChoice } from "./panelConsoleChoices";

/**
 * The terminal dock tab holds several shells, like the browser holds pages.
 * This is the tab's `restore` payload: how to rebuild it after a restart.
 * Pure functions only; IO lives in terminalLifecycle.ts.
 */
export interface TerminalEntry {
  id: string;
  name?: string;
  /** For reattachment only. Never save a launch request or package path. */
  panelAppId?: string;
}

export interface TerminalTabsState {
  v: 1;
  terminals: TerminalEntry[];
  activeId: string | null;
}

export const MAX_TERMINALS = 20;
/** Same shape the Host accepts for a terminal id (it becomes part of a history key). */
const TERMINAL_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const NAME_MAX = 64;

/** Same shape the single-terminal tab used, so a reload reattaches legacy shells. */
export function terminalPtyBase(bucket: string, terminalId: string): string {
  return `term:${bucket}:${terminalId}`;
}

/**
 * Saved text is keyed per session: old layouts reuse ids like `terminal-1` in
 * many sessions, so an id alone would share (and leak) text between them.
 */
export function terminalHistoryKey(bucket: string, terminalId: string): string {
  return terminalPtyBase(bucket, terminalId);
}

function cleanName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  // Match the rename field's UTF-16 limit. A package title (or a saved
  // layout from an earlier build) can end with half of a surrogate pair.
  const trimmed = name
    .trim()
    .slice(0, NAME_MAX)
    .replace(/\p{Cs}$/u, "");
  return trimmed || undefined;
}

function entry(id: string, name?: string): TerminalEntry {
  return name ? { id, name } : { id };
}

export function parseTerminalTabsState(raw: unknown): TerminalTabsState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { v?: unknown; terminals?: unknown; activeId?: unknown };
  if (r.v !== 1 || !Array.isArray(r.terminals)) return null;
  const seen = new Set<string>();
  const terminals: TerminalEntry[] = [];
  for (const t of r.terminals) {
    if (!t || typeof t !== "object") continue;
    const id = (t as { id?: unknown }).id;
    if (typeof id !== "string" || !TERMINAL_ID_RE.test(id) || id.includes("..") || seen.has(id))
      continue;
    seen.add(id);
    const restored = entry(id, cleanName((t as { name?: unknown }).name));
    const panelAppId = (t as { panelAppId?: unknown }).panelAppId;
    if (typeof panelAppId === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(panelAppId))
      restored.panelAppId = panelAppId;
    terminals.push(restored);
    if (terminals.length >= MAX_TERMINALS) break;
  }
  if (terminals.length === 0) return null;
  const activeId =
    typeof r.activeId === "string" && seen.has(r.activeId) ? r.activeId : terminals[0]!.id;
  return { v: 1, terminals, activeId };
}

export function addTerminal(
  state: TerminalTabsState,
  id: string,
  panel?: ConsoleChoice,
): TerminalTabsState {
  if (state.terminals.length >= MAX_TERMINALS) return state;
  const added: TerminalEntry = panel
    ? { id, name: cleanName(panel.title), panelAppId: panel.appId }
    : { id };
  return { v: 1, terminals: [...state.terminals, added], activeId: id };
}

export function closeTerminal(state: TerminalTabsState, id: string): TerminalTabsState {
  const idx = state.terminals.findIndex((t) => t.id === id);
  if (idx === -1) return state;
  const terminals = state.terminals.filter((t) => t.id !== id);
  const activeId =
    state.activeId !== id ? state.activeId : (terminals[Math.max(0, idx - 1)]?.id ?? null);
  return { v: 1, terminals, activeId };
}

export function renameTerminal(
  state: TerminalTabsState,
  id: string,
  name: string,
): TerminalTabsState {
  return {
    ...state,
    terminals: state.terminals.map((t) => {
      if (t.id !== id) return t;
      const renamed = entry(t.id, cleanName(name));
      if (t.panelAppId) renamed.panelAppId = t.panelAppId;
      return renamed;
    }),
  };
}

export function cycleTerminal(state: TerminalTabsState, dir: 1 | -1): TerminalTabsState {
  const n = state.terminals.length;
  if (n < 2) return state;
  const idx = Math.max(
    0,
    state.terminals.findIndex((t) => t.id === state.activeId),
  );
  return { ...state, activeId: state.terminals[(idx + dir + n) % n]!.id };
}

type LegacyTab = { id: string; kind: string; terminalName?: string; restore?: unknown };

/**
 * Before sub-tabs, each shell was its own dock tab. Fold them into the first
 * terminal tab; each old tab id becomes a terminal id, so its pty base (and a
 * live shell after a renderer reload) is unchanged.
 */
export function mergeLegacyTerminalTabs<T extends LegacyTab>(
  tabs: T[],
  activeId: string | null,
): { tabs: T[]; activeId: string | null } {
  const terms = tabs.filter((t) => t.kind === "terminal");
  if (terms.length === 0) return { tabs, activeId };
  if (terms.length === 1 && parseTerminalTabsState(terms[0]!.restore) && !terms[0]!.terminalName)
    return { tabs, activeId };
  const first = terms[0]!;
  const terminals: TerminalEntry[] = [];
  let subActive: string | null = null;
  const activeTab = terms.find((t) => t.id === activeId);
  for (const t of terms) {
    const nested = parseTerminalTabsState(t.restore);
    if (nested) {
      terminals.push(...nested.terminals);
      if (t === activeTab || (!activeTab && subActive === null)) subActive = nested.activeId;
    } else {
      terminals.push(entry(t.id, cleanName(t.terminalName)));
      if (t === activeTab) subActive = t.id;
    }
  }
  // Truncation at MAX_TERMINALS inside the parse is intentional.
  const state = parseTerminalTabsState({ v: 1, terminals, activeId: subActive });
  const rest = tabs.filter((t) => t.kind !== "terminal");
  if (!state) return { tabs: rest, activeId: activeTab ? null : activeId };
  const { terminalName: _drop, ...firstRest } = first;
  const merged = { ...firstRest, restore: state } as T;
  return {
    tabs: tabs
      .filter((t) => t.kind !== "terminal" || t === first)
      .map((t) => (t === first ? merged : t)),
    activeId: activeTab ? first.id : activeId,
  };
}
