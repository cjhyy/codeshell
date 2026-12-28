import type { PetLongTaskCoordinatorOptions } from "./pet-long-task-coordinator.js";
import { runFence } from "./pet-long-task-run-identity.js";
import type { PetLongTask } from "../index.js";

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

const missingBackgroundWork =
  "后台工作已中断，原会话已保留。可打开任务继续。 / Background work was interrupted. Open the task to continue in its original session.";

async function inspectTaskWait(
  worker: import("./pet-long-task-coordinator.js").PetLongTaskWorker,
  task: PetLongTask,
) {
  const result = await worker.requestWorker(
    "agent/queuedInput",
    {
      action: "inspect",
      sessionId: task.sessionId,
      expectedClientMessageId: task.clientMessageId,
      includeBackground: true,
    },
    10000,
    { meta: { origin: "host", producer: "pet-task-wait-recovery" } },
  );
  if (!result.ok) throw Error(result.message);
  return (result.result as { background?: unknown } | undefined)?.background;
}

/** The worker, after restoring the mailbox and any parked waits, is the
 * authority on a background result. A missing UI row tells us nothing. */
export class TaskWaitRecovery {
  private retryWait?: ReturnType<typeof setTimeout>;
  private readonly checkingWait = new Set<string>();
  private generation = 0;
  private readonly now: () => number;
  constructor(
    private readonly options: PetLongTaskCoordinatorOptions,
    private readonly running: () => boolean,
    private readonly reconcileNow: () => Promise<void>,
  ) {
    this.now = options.now ?? Date.now;
  }
  stop() {
    this.generation++;
    this.checkingWait.clear();
    clearTimeout(this.retryWait);
    this.retryWait = undefined;
  }
  private retryRecovery() {
    if (!this.running() || this.retryWait) return;
    this.retryWait = setTimeout(() => {
      this.retryWait = undefined;
      void this.reconcileNow().catch((error) =>
        this.options.onBackgroundError?.("wait-recovery", error),
      );
    }, 5000);
    this.retryWait.unref?.();
  }

  private async reportInterruption(task: PetLongTask) {
    if (!this.options.onTaskInterrupted || !this.running()) return;
    await this.options.onTaskInterrupted(task);
    await this.options.store.transition(task.id, {
      ...runFence(task),
      kind: "interruption-reported",
      expectedRevision: task.revision,
      at: this.now(),
    });
  }

  async recoverWait(task: PetLongTask) {
    if (this.checkingWait.has(task.id)) return;
    const generation = this.generation;
    this.checkingWait.add(task.id);
    try {
      if (task.waitInterruption === "pending") {
        await this.reportInterruption(task);
        return;
      }
      const state = await inspectTaskWait(this.options.worker, task);
      if (
        this.generation !== generation ||
        !this.running() ||
        this.options.store.get(task.id)?.revision !== task.revision
      )
        return;
      if (state === "waiting") return;
      if (state !== "clear") {
        this.retryRecovery();
        return;
      }
      const updated = await this.options.store.transition(task.id, {
        ...runFence(task),
        kind: "interrupted",
        at: Math.max(task.updatedAt, this.now()),
        reason: missingBackgroundWork,
        missingBackground: true,
      });
      if (updated.status === "interrupted" && updated.waitInterruption === "pending")
        await this.reportInterruption(updated);
    } catch (error) {
      this.options.onBackgroundError?.("wait-recovery", error);
      this.retryRecovery();
    } finally {
      if (generation === this.generation) this.checkingWait.delete(task.id);
    }
  }
}
