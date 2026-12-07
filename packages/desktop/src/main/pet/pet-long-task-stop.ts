import type { PetLongTask } from "@cjhyy/code-shell-pet";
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
  const cancel = async () => {
    const reply = await worker.requestWorker("agent/cancel", identity, 15000, options);
    if (!reply.ok) throw Error(reply.message);
    return (reply.result as { stopped?: boolean } | undefined)?.stopped === true;
  };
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
