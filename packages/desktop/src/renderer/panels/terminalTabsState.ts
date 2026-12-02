// packages/desktop/src/renderer/panels/terminalTabsState.ts
/**
 * The terminal dock tab holds several shells, like the browser holds pages.
 * This is the tab's `restore` payload: how to rebuild it after a restart.
 * Pure functions only; IO lives in terminalLifecycle.ts.
 */
export interface TerminalEntry {
  id: string;
  name?: string;
}

export interface TerminalTabsState {
  v: 1;
  terminals: TerminalEntry[];
  activeId: string | null;
}

export const MAX_TERMINALS = 20;
const NAME_MAX = 64;

/** Saved text is keyed without the bucket so a draft→session move keeps it. */
export function terminalHistoryKey(terminalId: string): string {
  return `term:${terminalId}`;
}

/** Same shape the single-terminal tab used, so a reload reattaches legacy shells. */
export function terminalPtyBase(bucket: string, terminalId: string): string {
  return `term:${bucket}:${terminalId}`;
}

function cleanName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim().slice(0, NAME_MAX);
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
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    terminals.push(entry(id, cleanName((t as { name?: unknown }).name)));
    if (terminals.length >= MAX_TERMINALS) break;
  }
  if (terminals.length === 0) return null;
  const activeId =
    typeof r.activeId === "string" && seen.has(r.activeId) ? r.activeId : terminals[0]!.id;
  return { v: 1, terminals, activeId };
}

export function addTerminal(state: TerminalTabsState, id: string): TerminalTabsState {
  if (state.terminals.length >= MAX_TERMINALS) return state;
  return { v: 1, terminals: [...state.terminals, { id }], activeId: id };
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
    terminals: state.terminals.map((t) => (t.id === id ? entry(t.id, cleanName(name)) : t)),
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
  for (const t of terms) {
    const nested = parseTerminalTabsState(t.restore);
    if (nested) terminals.push(...nested.terminals);
    else terminals.push(entry(t.id, cleanName(t.terminalName)));
  }
  const wasActive = terms.some((t) => t.id === activeId);
  const state = parseTerminalTabsState({
    v: 1,
    terminals,
    activeId: wasActive ? activeId : null,
  })!;
  const { terminalName: _drop, ...rest } = first;
  const merged = { ...rest, restore: state } as T;
  return {
    tabs: tabs
      .filter((t) => t.kind !== "terminal" || t === first)
      .map((t) => (t === first ? merged : t)),
    activeId: wasActive ? first.id : activeId,
  };
}
