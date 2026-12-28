import { createContext, useContext, useLayoutEffect, useReducer, type Dispatch } from "react";

const initial = { open: 0, run: 0, checking: 0, failed: 0, review: 0 };
type Column = keyof typeof initial;
type Change = { column: Column; delta: 1 | -1 };

export const StartupTotals = createContext<Dispatch<Change> | null>(null);

export function useStartupTotals() {
  return useReducer(
    (totals: typeof initial, { column, delta }: Change) => ({
      ...totals,
      [column]: totals[column] + delta,
    }),
    initial,
  );
}

// Count the same controls that are rendered. Filtering, replacing a package
// or switching projects removes the old contribution before the next paint.
// This never starts a second preference read or creates a separate setting.
export function useStartupColumn(column: Column | null) {
  const update = useContext(StartupTotals);
  useLayoutEffect(() => {
    if (!update || !column) return;
    update({ column, delta: 1 });
    return () => update({ column, delta: -1 });
  }, [update, column]);
}
