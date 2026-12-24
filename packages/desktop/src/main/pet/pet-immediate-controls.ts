import type {
  ImmediateControlResult,
  ImmediateDelegationReceipt,
  ImmediateWorkAction,
} from "@cjhyy/code-shell-pet/protocol";
import type { PetLongTask } from "@cjhyy/code-shell-pet";
import type { PetDispatchOptions } from "./pet-dispatch-contracts.js";

export interface WorkControlTarget {
  receipt: ImmediateDelegationReceipt;
  external?: { runtimeEpoch: number; runId: string };
  queueRevision?: string;
  workspaceId: string;
  workspacePath: string | null;
}
export function sameWorkAttempt(
  target: WorkControlTarget,
  task: PetLongTask | undefined,
): task is PetLongTask {
  const { receipt } = target;
  return (
    !!task &&
    task.id === receipt.taskId &&
    task.attempt === receipt.attempt &&
    task.sessionId === receipt.sessionId &&
    task.clientMessageId === receipt.clientMessageId &&
    (!receipt.runId || receipt.runId === task.runId) &&
    task.workspacePath === target.workspacePath
  );
}
export function nativeWorkActions(task: PetLongTask, native: boolean): ImmediateWorkAction[] {
  if (!native || task.attempt !== 1) return ["inspect"];
  // An acknowledged launch may still be waiting for session_started. A steer
  // must be pinned to the physical run, even when its input ID is replayed.
  if (task.status === "running")
    return task.runId
      ? ["inspect", "append", "correct", "cancel"]
      : ["inspect", "append", "cancel"];
  if (task.status === "waiting" && (task.runtimeWait || task.phase === "waiting-user"))
    return ["inspect", "append", "cancel"];
  return ["inspect"];
}

const controlOptions = {
  settleOnExit: true,
  failFast: true,
  meta: { origin: "host" as const, producer: "pet-immediate-control" },
};

export async function nativeQueueRevision(worker: PetDispatchOptions["worker"], task: PetLongTask) {
  if (
    !task.clientMessageId ||
    task.runId ||
    task.attempt !== 1 ||
    (task.status !== "running" && task.status !== "queued")
  )
    return;
  const reply = await worker
    .requestWorker(
      "agent/queuedInput",
      {
        sessionId: task.sessionId,
        expectedClientMessageId: task.clientMessageId,
        action: "inspect",
      },
      controlOptions,
    )
    .catch(() => undefined);
  const data = reply?.ok ? (reply.result as { revision?: unknown } | undefined) : undefined;
  return typeof data?.revision === "string" ? data.revision : undefined;
}

/** Worker admission compares the physical run again after transport, in the same turn as the effect. */
export async function controlNativeWork(
  worker: PetDispatchOptions["worker"],
  task: PetLongTask,
  action: Exclude<ImmediateWorkAction, "inspect">,
  inputId: string,
  text: string,
  queueRevision?: string,
  recordQueued?: NonNullable<PetDispatchOptions["longTasks"]>["recordQueuedInput"],
): Promise<ImmediateControlResult> {
  if (queueRevision && action !== "append") {
    if (!recordQueued || !task.clientMessageId)
      return {
        status: "unavailable",
        detail: "Queued work tracking is unavailable.",
        allowedActions: ["inspect"],
      };
    const reply = await worker.requestWorker(
      "agent/queuedInput",
      {
        sessionId: task.sessionId,
        expectedClientMessageId: task.clientMessageId,
        revision: queueRevision,
        action,
        ...(action === "correct" && { text }),
      },
      controlOptions,
    );
    if (!reply.ok) return { status: "unknown", detail: reply.message, allowedActions: ["inspect"] };
    const data = reply.result as { accepted?: boolean; version?: number } | undefined;
    if (!data?.accepted || !data.version)
      return {
        status: "stale",
        detail: "The selected queue entry changed before the operation.",
        allowedActions: ["inspect"],
      };
    await recordQueued(
      task.id,
      task.attempt,
      task.clientMessageId,
      data.version,
      action === "correct" ? text : undefined,
    );
    return {
      status: action === "correct" ? "revised" : "stopped",
      detail:
        action === "correct"
          ? "The queued input was revised before execution."
          : "The queued input was withdrawn before execution.",
      allowedActions: ["inspect"],
    };
  }
  const identity = {
    sessionId: task.sessionId,
    expectedClientMessageId: task.clientMessageId,
    ...(queueRevision
      ? { expectedQueueRevision: queueRevision }
      : task.runId
        ? { expectedRunId: task.runId }
        : {}),
  };
  const method =
    action === "cancel"
      ? "agent/cancel"
      : action === "correct"
        ? "agent/steer"
        : "agent/queueFollowUp";
  const response = await worker.requestWorker(
    method,
    {
      ...identity,
      ...(action !== "cancel" && { text, clientMessageId: inputId }),
      ...(action === "correct" && { id: inputId }),
    },
    controlOptions,
  );
  if (!response.ok)
    return { status: "unknown", detail: response.message, allowedActions: ["inspect"] };
  const data = response.result as { stopped?: boolean; accepted?: boolean } | undefined;
  if (!(action === "cancel" ? data?.stopped : data?.accepted))
    return {
      status: "stale",
      detail: "The worker no longer owns the selected input. Inspect the task again.",
      allowedActions: ["inspect"],
    };
  if (action === "cancel")
    return {
      status: "stopped",
      detail: "Stop was accepted for the selected run.",
      allowedActions: ["inspect"],
    };
  return action === "correct"
    ? {
        status: "correction_queued",
        detail: "Correction queued for this run. Consumption has not yet been observed.",
        allowedActions: ["inspect"],
      }
    : {
        status: "queued",
        detail: "New input was queued behind the selected run.",
        allowedActions: ["inspect"],
      };
}
