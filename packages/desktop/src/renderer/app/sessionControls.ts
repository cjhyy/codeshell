import type { SessionControl } from "@cjhyy/code-shell-core/session-v2";
import type { GoalControlApi } from "../../preload/goal-control-api";
import { sessionStopTarget } from "@cjhyy/code-shell-session-client";
import { acceptedTurn } from "./acceptedTurns";
import { workbenchClient } from "../session-connection";
import { canSteerQueuedItem, type QueuedItem } from "../queuedInput";

async function completed<T>(sessionId: string, action: SessionControl): Promise<T> {
  const result = await workbenchClient()?.control(sessionId, action);
  if (result?.kind !== "completed") throw Error(result?.kind ?? "Session unavailable");
  return result.value as T;
}

export const goalControls: Pick<GoalControlApi, "goalUpdate" | "goalDelete" | "goalExtend"> = {
  goalUpdate: (id, patch) => completed(id, { kind: "goalUpdate", ...patch }),
  goalDelete: (id, expected) => completed(id, { kind: "goalDelete", ...expected }),
  goalExtend: (id, limits) => completed(id, { kind: "goalExtend", ...limits }),
};

/** Settles with the Host's answer, so the button never claims an extension it does not know of. */
export async function extendGoalRun(
  id: string | null | undefined, limits: Parameters<GoalControlApi["goalExtend"]>[1],
): Promise<void> {
  if (!id) throw Error("Session unavailable");
  try {
    await goalControls.goalExtend(id, limits);
  } catch (error) {
    window.codeshell.log("goal.extend.failed", { error: String(error) });
    throw error;
  }
}

export function guideTarget(sessionId: string | undefined, bucket: string) {
  const client = workbenchClient();
  return sessionStopTarget(
    sessionId, client?.selectedSessionId, client?.current?.state.turns.at(-1), acceptedTurn(bucket),
  )?.expectedRunId;
}

export const stopWork = (id: string, expectedRunId: string) =>
  completed<unknown>(id, { kind: "stop", expectedRunId });

export const withdrawWork = (sessionId: string, id: string) =>
  completed<{ removed?: boolean } | undefined>(sessionId, { kind: "withdraw", id });

export async function offerWork(sessionId: string, turnId: string, item: QueuedItem, queueOnly: boolean) {
  const client = workbenchClient();
  if (!client) return "unknown";
  try {
    const reply = await client.control(sessionId, {
      kind: "append", expectedRunId: turnId, inputId: item.clientMessageId, id: item.id,
      text: item.text, ...(item.attachments && { attachments: JSON.parse(JSON.stringify(item.attachments)) }),
      ...(queueOnly || !canSteerQueuedItem(item) ? { queueOnly: true } : {}),
    });
    return reply.kind;
  } catch {
    return "unknown";
  }
}
