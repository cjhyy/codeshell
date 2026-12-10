import type {
  PetDelegationReceiptGroup,
  PetLongTask,
  PetSessionProjection,
  PetSessionSummaryRow,
} from "../../preload/types";
import type { PetWorkItem } from "./petWorkMap";

export const progressOrder = ["pending", "next", "running", "completed", "cancelled"] as const;
export type ProgressState = (typeof progressOrder)[number];

/** What Mimi keeps about a session it dispatched. The session row carries it; it is never a row of its own. */
export interface ProgressDelegation {
  /** Mimi's records on this session, oldest first. */
  tasks: PetLongTask[];
  /** The record the row's state follows, unless the session has since moved on (see `stale`). */
  current: PetLongTask;
  /** The session ran again after `current`, so only the session's own state counts. */
  stale: boolean;
  /** Mimi chat messages that asked for this work. */
  origins: string[];
  /** Rows for the other sessions the same request opened. */
  siblings: string[];
  /** The session is not in the list (not started yet, or hidden); the row stands in for it. */
  orphan: boolean;
}
export type ProgressEntry =
  | { kind: "session"; item: PetWorkItem; mimi?: ProgressDelegation }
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

const ENDED_QUIETLY = new Set<PetLongTask["status"]>(["completed", "cancelled"]);
/** Record states that mean the work ended without success. */
const ENDED_UNSUCCESSFULLY = new Set<PetLongTask["status"]>(["failed", "interrupted"]);

/** When a record's work last ended (or was last heard of). */
function endedAt(task: PetLongTask): number {
  return task.completedAt ?? task.updatedAt;
}

/** The record once opened its session: a run was bound or the worker started it. */
function openedSession(task: PetLongTask): boolean {
  return task.runId !== undefined || task.startedAt !== undefined;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A stand-in session row for dispatched work whose session is not in the list. */
function itemFromTask(task: PetLongTask): PetWorkItem {
  const state = taskProgressState(task);
  return {
    id: "task:" + task.id,
    group: state === "pending" ? "pending" : state === "running" ? "running" : "other",
    state:
      state === "pending"
        ? "needs-action"
        : task.status === "queued"
          ? "queued"
          : state === "running"
            ? "running"
            : task.status === "failed"
              ? "failed"
              : "idle",
    ...(task.workspacePath ? { workspace: basename(task.workspacePath) } : {}),
    title: task.objective,
    detail: task.waitingFor ?? task.nextAction ?? task.summary,
    lastActivityAt: task.updatedAt,
    navigation: { agentSessionId: task.sessionId },
  };
}

/**
 * One row per session. Work Mimi dispatched is the session's own row, tagged
 * with Mimi's record of it. Only explicit origin/receipt and continuation
 * edges mark rows as the same request; a reused Session is not an edge.
 */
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
  const originOf = (task: PetLongTask) =>
    task.requestClientMessageId ?? receiptOrigins.get(task.id) ?? task.originClientMessageId;
  const taskIds = new Set(tasks.map((task) => task.id));
  const bySession = new Map<string, PetLongTask[]>();
  for (const task of tasks) {
    const origin = originOf(task);
    if (origin) join("origin:" + origin, task.id);
    if (task.closureDecision?.launch?.taskId) join(task.id, task.closureDecision.launch.taskId);
    const list = bySession.get(task.sessionId) ?? [];
    list.push(task);
    bySession.set(task.sessionId, list);
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Request (root) → its records, so a later success anywhere in it is visible. */
  const byRequest = new Map<string, PetLongTask[]>();
  for (const task of tasks) {
    const id = root(task.id);
    byRequest.set(id, [...(byRequest.get(id) ?? []), task]);
  }
  /** Whether the same session or request completed after `since`. */
  const succeededSince = (sessionId: string, roots: Iterable<string>, since: number) => {
    const related = [...(bySession.get(sessionId) ?? [])];
    for (const id of roots) related.push(...(byRequest.get(id) ?? []));
    return related.some((task) => task.status === "completed" && endedAt(task) > since);
  };

  const sessionById = new Map(sessions.map((s) => [s.agentSessionId, s]));
  const rows: ProgressRow[] = [];
  /** Request (root) → session id → that session's row ids. */
  const requests = new Map<string, Map<string, string[]>>();
  const shown = new Set<string>();
  const delegationFor = (
    sessionId: string,
    item: PetWorkItem | undefined,
  ): { mimi: ProgressDelegation; roots: Set<string> } | undefined => {
    const own = bySession.get(sessionId);
    if (!own?.length) return undefined;
    const session = sessionById.get(sessionId);
    const identity =
      item && (item.group === "completed" || item.group === "other") ? session?.terminal : session;
    const matches = (task: PetLongTask) =>
      identity?.runId
        ? task.runId === identity.runId
        : identity?.clientMessageId
          ? task.clientMessageId === identity.clientMessageId
          : undefined;
    // A replaced attempt keeps its history; its successor owns the current outcome.
    const latest = own.filter((task) => {
      const next = task.closureDecision?.launch?.taskId;
      return !next || next === task.id || !taskIds.has(next);
    });
    const candidates = latest.length ? latest : own;
    const current = candidates.find((task) => matches(task)) ?? candidates[candidates.length - 1]!;
    return {
      mimi: {
        tasks: own,
        current,
        // A record handed over to a later one no longer speaks for this session either.
        stale: matches(current) === false || !latest.length,
        origins: [...new Set(own.map(originOf).filter(Boolean))],
        siblings: [],
        orphan: !item,
      },
      roots: new Set(own.map((task) => root(task.id))),
    };
  };
  const add = (
    item: PetWorkItem,
    state: ProgressState | undefined,
    found: ReturnType<typeof delegationFor>,
  ) => {
    const mimi = found?.mimi;
    const live = state === "pending" || state === "running";
    // The session's own live state wins; otherwise Mimi's unfinished record says what is next.
    const resolved =
      mimi && !mimi.stale && !live && !ENDED_QUIETLY.has(mimi.current.status)
        ? taskProgressState(mimi.current)
        : (state ?? (mimi ? taskProgressState(mimi.current) : undefined));
    if (!resolved) return;
    // A failure is settled once the same session or request later succeeded.
    if (resolved === "next" && found) {
      const failure =
        mimi && !mimi.stale && !live && ENDED_UNSUCCESSFULLY.has(mimi.current.status)
          ? endedAt(mimi.current)
          : item.state === "failed"
            ? item.lastActivityAt
            : undefined;
      if (
        failure !== undefined &&
        succeededSince(item.navigation.agentSessionId, found.roots, failure)
      )
        return;
    }
    rows.push({
      id: item.id,
      title: item.title,
      state: resolved,
      updatedAt:
        mimi && !mimi.stale
          ? Math.max(item.lastActivityAt, mimi.current.updatedAt)
          : item.lastActivityAt,
      entry: { kind: "session", item, ...(mimi ? { mimi } : {}) },
    });
    for (const id of found?.roots ?? []) {
      const members = requests.get(id) ?? new Map<string, string[]>();
      const sid = item.navigation.agentSessionId;
      members.set(sid, [...(members.get(sid) ?? []), item.id]);
      requests.set(id, members);
    }
  };
  for (const item of items) {
    const sid = item.navigation.agentSessionId;
    shown.add(sid);
    add(item, sessionState(item, sessionById.get(sid)), delegationFor(sid, item));
  }
  for (const sid of bySession.keys()) {
    if (shown.has(sid)) continue;
    const found = delegationFor(sid, undefined)!;
    // Ended work whose session is not listed is treated like any other unlisted session.
    if (found.mimi.stale || ENDED_QUIETLY.has(found.mimi.current.status)) continue;
    // The full catalog lists every session that still exists unarchived, so a
    // session that was opened but is gone has been archived, deleted or hidden:
    // nothing is left to take up. Unfinished work and a launch that never opened
    // its session still stand in for it.
    if (openedSession(found.mimi.current) && taskProgressState(found.mimi.current) === "next")
      continue;
    add(itemFromTask(found.mimi.current), undefined, found);
  }
  for (const members of requests.values()) {
    if (members.size < 2) continue;
    for (const [sid, ids] of members) {
      const others = [...members].filter(([other]) => other !== sid).map(([, list]) => list[0]!);
      for (const row of rows) {
        if (!ids.includes(row.id) || row.entry.kind !== "session" || !row.entry.mimi) continue;
        row.entry.mimi.siblings = [...new Set([...row.entry.mimi.siblings, ...others])];
      }
    }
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

/** Mimi's status for the row when its record, not the session, says where the work stands. */
export function rowMimiStatus(row: ProgressRow): PetLongTask["status"] | undefined {
  const entry = row.entry;
  if (entry.kind !== "session" || !entry.mimi || entry.mimi.stale) return undefined;
  const { item, mimi } = entry;
  if (item.group === "pending" || item.group === "running") return undefined;
  return !ENDED_QUIETLY.has(mimi.current.status) || item.state === "idle"
    ? mimi.current.status
    : undefined;
}
