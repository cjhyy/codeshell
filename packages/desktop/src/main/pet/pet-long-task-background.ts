import type { PetLongTask } from "@cjhyy/code-shell-pet";

/**
 * One authoritative completionKind → interruption reason mapping shared by the
 * worker-stream and projection observation paths, so the two can never drift.
 */
export function interruptReasonForCompletionKind(kind: string): string {
  switch (kind) {
    case "background_wait":
      return "The work session yielded until its background result notification arrives";
    case "goal_control_stop":
      return "Goal driving stopped; the durable Work Session can continue without it";
    default:
      return "The work session reached its run limit before a final response";
  }
}

export function isWaitingForBackgroundResult(task: PetLongTask): boolean {
  const latest = task.events.at(-1);
  return (
    task.status === "waiting" &&
    task.phase === "waiting-worker" &&
    latest?.kind === "waiting" &&
    latest.phase === "waiting-worker"
  );
}

export function wasClosedWhileWaitingForBackgroundResult(task: PetLongTask): boolean {
  if (task.status !== "completed" || task.resultSummary) return false;
  let completedIndex = -1;
  for (let index = task.events.length - 1; index >= 0; index -= 1) {
    if (task.events[index]?.kind === "completed") {
      completedIndex = index;
      break;
    }
  }
  if (completedIndex < 1) return false;
  let priorLifecycle: PetLongTask["events"][number] | undefined;
  for (let index = completedIndex - 1; index >= 0; index -= 1) {
    const event = task.events[index];
    if (
      event &&
      [
        "started",
        "progress",
        "waiting",
        "resumed",
        "interrupted",
        "completed",
        "failed",
        "cancelled",
      ].includes(event.kind)
    ) {
      priorLifecycle = event;
      break;
    }
  }
  return (
    (priorLifecycle?.kind === "interrupted" &&
      priorLifecycle.completionKind === "background_wait") ||
    (priorLifecycle?.kind === "waiting" && priorLifecycle.phase === "waiting-worker")
  );
}
