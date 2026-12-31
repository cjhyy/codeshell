import type { PetLongTask } from "../index.js";
import { isWaitingForBackgroundResult } from "./pet-long-task-background.js";
import type { DesktopPetProjectionSnapshot } from "./pet-state-aggregator.js";

type ProjectedSession = DesktopPetProjectionSnapshot["sessions"][number];

/** Earliest timestamp that can belong to the current retry/reuse attempt. */
export function currentAttemptStartedAt(task: PetLongTask): number {
  const retryAt = [...task.events].reverse().find((event) => event.kind === "retrying")?.at;
  return Math.max(task.createdAt, retryAt ?? task.createdAt, task.startedAt ?? task.createdAt);
}

export function projectionPredatesCurrentAttempt(
  task: PetLongTask,
  session: ProjectedSession,
): boolean {
  const sessionAt = session.terminal?.at ?? session.lastActivityAt;
  return sessionAt < currentAttemptStartedAt(task);
}

/**
 * The Session has since settled a different run, after everything recorded for
 * this task, while the task still thinks its own run is going. That run's end
 * was never observed (records left by builds that rebound a user run as a
 * background resume), so the task is no longer running anything.
 */
export function sessionMovedPastTaskRun(task: PetLongTask, session: ProjectedSession): boolean {
  const terminal = session.terminal;
  return (
    !!task.runId &&
    task.status !== "interrupted" &&
    !isWaitingForBackgroundResult(task) &&
    session.runState !== "running" &&
    session.runState !== "queued" &&
    !!terminal?.runId &&
    terminal.runId !== task.runId &&
    terminal.at > task.updatedAt &&
    // A run the task itself went through is history (a stale projection), not a later run.
    !task.events.some((event) => event.runId === terminal.runId)
  );
}

export function matchesRun(
  task: PetLongTask,
  identity: { runId?: unknown; clientMessageId?: unknown },
): boolean {
  // A wake has its own run id but no new client input. Match its events
  // against the durable binding, retaining the original id for Stop.
  if (
    task.runId &&
    task.runId === identity.runId &&
    identity.clientMessageId === undefined &&
    task.backgroundRunId === task.runId
  )
    return true;
  return (
    task.clientMessageId === identity.clientMessageId &&
    (task.runId ? task.runId === identity.runId : !!task.clientMessageId)
  );
}

export function runFence(task: PetLongTask) {
  return { attempt: task.attempt, runId: task.runId, clientMessageId: task.clientMessageId };
}
