import type {
  PetDelegationReceiptGroup,
  PetLongTask,
  PetSessionProjection,
  PetSessionSummaryRow,
} from "../../preload/types";
import type { PetWorkItem } from "./petWorkMap";

export const progressOrder = ["pending", "next", "running", "completed", "cancelled"] as const;
export type ProgressState = (typeof progressOrder)[number];
export type ProgressEntry =
  | { kind: "delegation"; tasks: PetLongTask[]; requests: PetWorkItem[]; origins: string[] }
  | { kind: "session"; item: PetWorkItem }
  | { kind: "follow-up"; row: PetSessionSummaryRow };
export interface ProgressRow {
  id: string;
  state: ProgressState;
  title: string;
  updatedAt: number;
  entry: ProgressEntry;
}

export function taskProgressState(task: PetLongTask): ProgressState {
  switch (task.status) {
    case "paused":
    case "failed":
    case "interrupted":
      return "next";
    case "waiting":
      return task.phase === "waiting-worker" ? "running" : "pending";
    case "completed":
    case "cancelled":
      return task.status;
    default:
      return "running";
  }
}

function sessionState(
  item: PetWorkItem,
  session?: PetSessionProjection,
): ProgressState | undefined {
  if (item.group === "pending" || item.group === "running") return item.group;
  if (item.state === "cancelled") return "cancelled";
  if (item.state === "failed") return "next";
  if (session?.completionKind === "background_wait") return "running";
  if (session?.completionKind === "limit_stop" || session?.completionKind === "goal_control_stop")
    return "next";
  if (item.group === "completed") return "completed";
}

/** Only explicit origin/receipt and continuation edges join tasks. A reused Session is not an edge. */
export function buildPetProgress(
  tasks: readonly PetLongTask[],
  receipts: readonly PetDelegationReceiptGroup[],
  items: readonly PetWorkItem[],
  sessions: readonly PetSessionProjection[],
  followUps: readonly PetSessionSummaryRow[],
): ProgressRow[] {
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    let id = key;
    while (parent.has(id)) id = parent.get(id)!;
    if (id !== key) parent.set(key, id);
    return id;
  };
  const join = (left: string, right: string) => {
    const a = root(left),
      b = root(right);
    if (a !== b) parent.set(b, a);
  };
  const receiptOrigins = new Map<string, string>();
  for (const receipt of receipts) {
    for (const delegation of receipt.delegations) {
      if (delegation.taskId) receiptOrigins.set(delegation.taskId, receipt.originClientMessageId);
    }
  }
  for (const task of tasks) {
    const origin =
      task.requestClientMessageId ?? receiptOrigins.get(task.id) ?? task.originClientMessageId;
    if (origin) join("origin:" + origin, task.id);
    if (task.closureDecision?.launch?.taskId) join(task.id, task.closureDecision.launch.taskId);
  }
  const groups = new Map<string, PetLongTask[]>();
  const runOwners = new Map<string, Set<string>>();
  for (const task of tasks) {
    const id = root(task.id);
    const group = groups.get(id) ?? [];
    group.push(task);
    groups.set(id, group);
    for (const ref of [
      task.runId && ["run", task.runId],
      task.clientMessageId && ["message", task.clientMessageId],
    ]) {
      if (!ref) continue;
      const key = JSON.stringify([task.sessionId, ...ref]);
      const owners = runOwners.get(key) ?? new Set<string>();
      owners.add(id);
      runOwners.set(key, owners);
    }
  }
  const rows: ProgressRow[] = [];
  const requests = new Map<string, PetWorkItem[]>();
  const sessionById = new Map(sessions.map((s) => [s.agentSessionId, s]));
  for (const item of items) {
    const sid = item.navigation.agentSessionId;
    const session = sessionById.get(sid);
    const state = sessionState(item, session);
    if (!state) continue;
    const identity =
      item.group === "completed" || item.group === "other" ? session?.terminal : session;
    const owners = identity?.runId
      ? runOwners.get(JSON.stringify([sid, "run", identity.runId]))
      : identity?.clientMessageId
        ? runOwners.get(JSON.stringify([sid, "message", identity.clientMessageId]))
        : undefined;
    if (owners?.size === 1) {
      if (state === "pending") {
        const [owner] = owners;
        const list = requests.get(owner) ?? [];
        list.push(item);
        requests.set(owner, list);
      }
      continue;
    }
    rows.push({
      id: item.id,
      title: item.title,
      state,
      updatedAt: item.lastActivityAt,
      entry: { kind: "session", item },
    });
  }
  for (const [id, steps] of groups) {
    steps.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const pending = requests.get(id) ?? [];
    const memberIds = new Set(steps.map((task) => task.id));
    // A replaced attempt keeps its history; its successor owns the current outcome.
    const latest = steps.filter((task) => {
      const next = task.closureDecision?.launch?.taskId;
      return !next || next === task.id || !memberIds.has(next);
    });
    const states = (latest.length ? latest : steps).map(taskProgressState);
    // A cancellation is terminal but should never turn a partially cancelled job green.
    const state = pending.length
      ? "pending"
      : (progressOrder.slice(0, 3).find((s) => states.includes(s)) ??
        (states.includes("cancelled") ? "cancelled" : "completed"));
    const origins = [
      ...new Set(
        steps
          .map(
            (t) => t.requestClientMessageId ?? receiptOrigins.get(t.id) ?? t.originClientMessageId,
          )
          .filter(Boolean),
      ),
    ];
    rows.push({
      id: "task:" + steps[0].id,
      title: steps[0].objective,
      state,
      updatedAt: Math.max(...steps.map((t) => t.updatedAt)),
      entry: { kind: "delegation", tasks: steps, requests: pending, origins },
    });
  }
  for (const row of followUps) {
    rows.push({
      id: "follow-up:" + row.followUpId,
      title: row.title,
      state: row.wakeState === "claimed" || row.wakeState === "launched" ? "running" : "next",
      updatedAt: row.terminalAt ?? 0,
      entry: { kind: "follow-up", row },
    });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}
