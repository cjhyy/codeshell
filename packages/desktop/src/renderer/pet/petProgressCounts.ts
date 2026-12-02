import React from "react";
import type { ProgressRow, ProgressState } from "./petProgress";

/** The overview's own group sizes, so every summary on the page counts the same rows. */
export interface PetProgressCounts {
  pending: number;
  next: number;
  running: number;
}

export function countProgressRows(rows: readonly ProgressRow[]): PetProgressCounts {
  const count = (state: ProgressState) => rows.filter((row) => row.state === state).length;
  return { pending: count("pending"), next: count("next"), running: count("running") };
}

/** Set by the Mimi page; the work pane reports its counts here. */
export const PetProgressCountsContext = React.createContext<
  ((counts: PetProgressCounts) => void) | null
>(null);
