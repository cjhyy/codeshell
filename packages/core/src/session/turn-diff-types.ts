/** Actual file states captured by execution, relative to the logical turn's first mutation. */
export interface TurnDiffFile {
  /** Absolute normalized execution path, independent of the client's current cwd. */
  path: string;
  status: "added" | "modified" | "deleted";
  diff: string;
  added: number;
  removed: number;
}

export interface TurnDiffSnapshot {
  /** Transcript id of the non-injected user input that owns these changes. */
  turnId: string;
  cwd: string;
  /** Actual file capture time; delivery/replay of saved evidence does not advance it. */
  capturedAt?: number;
  files: TurnDiffFile[];
  /** Includes reversals and omitted files: clients must not resurrect tool previews. */
  trackedPaths: string[];
  toolCallIds: string[];
  complete: boolean;
  omissions: { path: string; reason: string }[];
}
