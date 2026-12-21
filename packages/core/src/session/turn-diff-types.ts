/** One file a tool call changed, as its provider reported it. */
export interface ToolFileChange {
  path: string;
  status?: "added" | "modified" | "deleted";
  /** The new path of a moved file. */
  movePath?: string;
  /** Exactly as the provider sent it. */
  diff?: string;
  /** `content` is a whole added or deleted body; `unified` a unified diff. */
  diffFormat?: "content" | "unified";
  added?: number;
  removed?: number;
}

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
  /** Absent in older snapshots. Never fill it from a replay-time workspace. */
  captureSource?: TurnDiffSource;
  files: TurnDiffFile[];
  /** Includes reversals and omitted files: clients must not resurrect tool previews. */
  trackedPaths: string[];
  toolCallIds: string[];
  complete: boolean;
  omissions: { path: string; reason: string }[];
}

/** Display evidence for the tracked file states only. Never a checkout grant or a commit range. */
export type TurnDiffSource =
  | {
      kind: "git";
      scope: "turn-files";
      worktree: string;
      repository: string;
      /** null means detached HEAD. */
      branch: string | null;
      commit: string;
    }
  | {
      kind: "unavailable";
      reason: "not-git" | "outside" | "unauthorized" | "changed" | "unverified";
    };
