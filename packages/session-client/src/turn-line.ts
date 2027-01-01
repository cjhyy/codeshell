import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";

export type TurnState = "inProgress" | "waiting" | "completed" | "failed" | "interrupted";

/** The model that answered a turn, with its effort. Older turns recorded none. */
export function turnModelLabel(model: SessionTurn["model"]): string | undefined {
  return model && [model.name ?? model.id, model.effort].filter(Boolean).join(" · ");
}

/** What the turn's own line says now. A question to the user comes before "running". */
export function turnState(turn: SessionTurn, items: readonly SessionItem[]): TurnState {
  if (turn.status !== "inProgress") return turn.status;
  const waiting = items.some(
    (item) =>
      item.turnId === turn.turnId &&
      ((item.type === "approval" && item.status === "waiting") ||
        (item.type === "question" && (item.status === "waiting" || item.status === "inProgress"))),
  );
  return waiting ? "waiting" : "inProgress";
}

/** How long a finished turn ran, when its record tells. */
export function turnElapsed(turn: SessionTurn): number | undefined {
  if (turn.status === "inProgress") return undefined;
  if (turn.durationMs !== undefined) return turn.durationMs;
  return turn.startedAt && turn.completedAt && turn.completedAt >= turn.startedAt
    ? turn.completedAt - turn.startedAt
    : undefined;
}

/** `18s`, `1m05s`. */
export function shortDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

const words = {
  inProgress: "inProgress",
  waiting: "waiting",
  completed: "completed",
  interrupted: "stopped",
  failed: "failedShort",
} as const;

/** One line: model, effort, state and time. Nothing for a turn without a recorded model. */
export function turnLine(
  turn: SessionTurn,
  state: TurnState,
  say: (word: (typeof words)[TurnState]) => string,
): string | undefined {
  const model = turnModelLabel(turn.model);
  if (!model) return undefined;
  const elapsed = turnElapsed(turn);
  return [model, say(words[state]), elapsed === undefined ? "" : shortDuration(elapsed)]
    .filter(Boolean)
    .join(" · ");
}
