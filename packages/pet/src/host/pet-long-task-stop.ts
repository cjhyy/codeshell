import type { PetLongTask } from "../index.js";
import type { PetLongTaskWorker } from "./pet-long-task-coordinator.js";
import type { PetDispatchOptions } from "./pet-dispatch-service.js";

export const immediateWorkPrefix = "mimi-launch-v1:";

/** Task-list controls use the stored Work input, including after opening the task in a later turn. */
export async function stopImmediateTask(
  worker: PetLongTaskWorker,
  external: PetDispatchOptions["externalWork"],
  task: PetLongTask,
): Promise<boolean> {
  if (!task.clientMessageId) return false;
  const { sessionId, clientMessageId, runId } = task;
  const generation = external?.workGeneration(sessionId, clientMessageId, runId);
  if (generation && external)
    return external.controlDelegatedWork(sessionId, clientMessageId, generation, "cancel", "", "");
  if (!(await worker.hasLiveWorker(sessionId))) return task.status === "interrupted";
  const identity = {
    sessionId,
    expectedClientMessageId: clientMessageId,
    ...(runId && { expectedRunId: runId }),
  };
  const options = { meta: { origin: "host" as const, producer: "pet-task-list-control" } };
  const cancel = () => cancelTaskInput(worker, task, false);
  if (runId) return cancel();
  // A native input can be behind another turn. Compare its current queue revision at withdrawal.
  const inspect = await worker.requestWorker(
    "agent/queuedInput",
    { ...identity, action: "inspect" },
    10000,
    options,
  );
  const revision = inspect.ok && (inspect.result as { revision?: unknown } | undefined)?.revision;
  if (typeof revision === "string") {
    const result = await worker.requestWorker(
      "agent/queuedInput",
      { ...identity, action: "cancel", revision },
      10000,
      options,
    );
    return result.ok && (result.result as { accepted?: boolean } | undefined)?.accepted === true;
  }
  return cancel();
}

export function pendingSubmission(task: PetLongTask) {
  return !!(
    task.submissionPending ||
    (task.launchDigest &&
      !task.startedAt &&
      !task.runId &&
      task.status !== "failed" &&
      task.status !== "cancelled")
  );
}

export function nativeDelegation(task: PetLongTask) {
  return (
    !!task.launchDigest &&
    !!task.clientMessageId &&
    task.executionBackend !== "codex" &&
    (!task.executionBinding || task.executionBinding.runtimeId === "native")
  );
}

export async function withdrawTaskInput(worker: PetLongTaskWorker, task: PetLongTask) {
  if (!nativeDelegation(task)) return false;
  return cancelTaskInput(worker, task, true);
}

async function cancelTaskInput(worker: PetLongTaskWorker, task: PetLongTask, withdraw: boolean) {
  const response = await worker.requestWorker(
    "agent/cancel",
    {
      sessionId: task.sessionId,
      expectedClientMessageId: task.clientMessageId,
      ...(withdraw && { withdrawInput: true }),
      ...(task.runId && { expectedRunId: task.runId }),
    },
    15000,
    { meta: { origin: "host", producer: "pet-task-list-control" } },
  );
  if (!response.ok) throw Error(response.message);
  const result = response.result as
    | { withdrawn?: boolean; stopped?: boolean; idle?: boolean }
    | undefined;
  if (!withdraw) return result?.stopped === true;
  return (
    result?.withdrawn === true &&
    (result.stopped === true || result.idle === true || pendingSubmission(task))
  );
}
