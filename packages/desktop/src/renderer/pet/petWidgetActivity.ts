import type {
  PetLongTask,
  PetLongTaskSnapshot,
  PetProjectionSnapshot,
  PetSessionProjection,
} from "../../preload/types";

export const PET_WIDGET_RECEIPTS_KEY = "codeshell.pet.widget-work-receipts.v1";

export interface PetWidgetReceiptState {
  baselineAt: number;
  /** Acknowledged activity keys: read completions and dismissed
   * interrupted/failed long-task revisions (see `dismissible`). */
  seenCompletionKeys: string[];
}

export interface PetWidgetActivityItem {
  key: string;
  agentSessionId: string;
  title: string;
  detail?: string;
  kind: "working" | "needs-action" | "completed";
  lastActivityAt: number;
  requestId?: string;
  routeGeneration?: number;
  /** True for an interrupted/failed long-task reminder with no live pending
   * decision. Its key embeds the task revision, so dismissing hides only this
   * state; the next task event surfaces a new card. Real approvals/AskUser
   * prompts are never dismissible here. */
  dismissible?: boolean;
  /** Raw external projection metadata is retained so the card can distinguish
   * a complete locator from a stale/missing one and fail closed. */
  external?: NonNullable<PetSessionProjection["external"]>;
}

export interface PetWidgetActivity {
  items: PetWidgetActivityItem[];
  activeCount: number;
  runningCount: number;
  unreadCompletedCount: number;
  badgeCount: number;
}

/**
 * One unread per finished turn, named by its run: the live and the stored row
 * of one turn carry slightly different times. A CLI Session only observed here
 * is driven elsewhere, so its turns are not results waiting in CodeShell; work
 * delegated to one is counted through its long task instead.
 */
function completionKey(session: PetSessionProjection): string | null {
  if (session.terminal?.status !== "completed" || session.external) return null;
  return `completed:${session.agentSessionId}:${session.terminal.runId ?? session.terminal.at}`;
}

/** Receipts saved before turns were named by their run used the completion time. */
function completionSeen(session: PetSessionProjection, key: string, seen: Set<string>): boolean {
  return seen.has(key) || seen.has(`completed:${session.agentSessionId}:${session.terminal!.at}`);
}

export function parsePetWidgetReceiptState(raw: string | null): PetWidgetReceiptState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PetWidgetReceiptState>;
    if (!Number.isFinite(value.baselineAt) || !Array.isArray(value.seenCompletionKeys)) return null;
    return {
      baselineAt: value.baselineAt!,
      seenCompletionKeys: value.seenCompletionKeys.filter(
        (key): key is string => typeof key === "string" && key.length <= 512,
      ),
    };
  } catch {
    return null;
  }
}

export function initialPetWidgetReceiptState(
  snapshot: PetProjectionSnapshot,
): PetWidgetReceiptState {
  // Installing this UI must not turn the complete historical catalog into a
  // giant unread badge. The first snapshot is the baseline; subsequent
  // completions (including ones that happened while the widget was closed)
  // are unread until their row is clicked.
  return { baselineAt: snapshot.observedAt, seenCompletionKeys: [] };
}

export function markPetWidgetCompletionSeen(
  state: PetWidgetReceiptState,
  key: string,
): PetWidgetReceiptState {
  if (state.seenCompletionKeys.includes(key)) return state;
  return {
    ...state,
    seenCompletionKeys: [...state.seenCompletionKeys, key].slice(-2_000),
  };
}

/**
 * Acknowledge one widget card from its close button. Completions become read;
 * interrupted/failed long-task reminders are dismissed for their current
 * revision. Live work and real pending decisions are left untouched.
 */
export function markPetWidgetActivityDismissed(
  state: PetWidgetReceiptState,
  item: PetWidgetActivityItem | undefined,
): PetWidgetReceiptState {
  if (!item || (item.kind !== "completed" && !item.dismissible)) return state;
  return markPetWidgetCompletionSeen(state, item.key);
}

/**
 * Mark the completed activity currently visible on a desktop surface as seen.
 * Active/waiting work is deliberately ignored because its badge is a live-work
 * count, not an unread receipt.
 */
export function markPetWidgetCompletionsSeen(
  state: PetWidgetReceiptState,
  snapshot: PetProjectionSnapshot,
  longTasks: PetLongTaskSnapshot | null = null,
  sessionIds?: ReadonlySet<string>,
): PetWidgetReceiptState {
  let next = state;
  for (const item of buildPetWidgetActivity(snapshot, state, longTasks).items) {
    if (item.kind !== "completed" || (sessionIds && !sessionIds.has(item.agentSessionId))) {
      continue;
    }
    next = markPetWidgetCompletionSeen(next, item.key);
  }
  return next;
}

export function buildPetWidgetActivity(
  snapshot: PetProjectionSnapshot | null,
  receipts: PetWidgetReceiptState | null,
  longTasks: PetLongTaskSnapshot | null = null,
): PetWidgetActivity {
  if (!snapshot || !receipts) {
    return { items: [], activeCount: 0, runningCount: 0, unreadCompletedCount: 0, badgeCount: 0 };
  }

  const pendingBySession = new Map(
    snapshot.pending
      .filter((pending) => pending.status === "pending")
      .map((pending) => [pending.agentSessionId, pending] as const),
  );
  const seen = new Set(receipts.seenCompletionKeys);
  const items: PetWidgetActivityItem[] = [];
  const represented = new Set<string>();
  const projectedSessionIds = new Set(snapshot.sessions.map((session) => session.agentSessionId));
  const latestLongTaskBySession = new Map<string, PetLongTask>();
  for (const task of longTasks?.tasks ?? []) {
    const previous = latestLongTaskBySession.get(task.sessionId);
    if (
      !previous ||
      task.updatedAt > previous.updatedAt ||
      (task.updatedAt === previous.updatedAt && task.revision > previous.revision)
    ) {
      latestLongTaskBySession.set(task.sessionId, task);
    }
  }
  let runningCount = 0;

  const appendLongTask = (task: PetLongTask, session?: PetSessionProjection): boolean => {
    const title =
      session?.title ?? session?.workspaceDisplayName ?? task.objective ?? task.sessionId.slice(-8);
    const detail = task.waitingFor ?? task.lastError ?? task.summary;
    const external = session?.external ? { external: { ...session.external } } : {};
    switch (task.status) {
      case "queued":
      case "running":
        runningCount += 1;
        items.push({
          key: `long-task:${task.id}:${task.revision}`,
          agentSessionId: task.sessionId,
          title,
          detail,
          kind: "working",
          lastActivityAt: task.updatedAt,
          ...external,
        });
        return true;
      case "waiting":
      case "paused":
      case "interrupted":
      case "failed": {
        const key = `long-task:${task.id}:${task.revision}`;
        const dismissible = task.status === "interrupted" || task.status === "failed";
        if (dismissible && seen.has(key)) return false;
        items.push({
          key,
          agentSessionId: task.sessionId,
          title,
          detail,
          kind: "needs-action",
          lastActivityAt: task.updatedAt,
          ...(dismissible ? { dismissible: true } : {}),
          ...external,
        });
        return true;
      }
      case "completed": {
        const completedAt = task.completedAt ?? task.updatedAt;
        const update = [...task.events]
          .reverse()
          .find((event) => event.kind === "result-updated" && event.attempt === task.attempt);
        const resultAt = Math.max(completedAt, update?.at ?? 0);
        const key = `completed-task:${task.id}:${completedAt}${update ? `:result:${update.sequence}` : ""}`;
        if (resultAt > receipts.baselineAt && !seen.has(key)) {
          items.push({
            key,
            agentSessionId: task.sessionId,
            title,
            detail,
            kind: "completed",
            lastActivityAt: resultAt,
            ...external,
          });
        }
        return true;
      }
      case "cancelled":
        return true;
    }
  };

  for (const session of snapshot.sessions) {
    const external = session.external ? { external: { ...session.external } } : {};
    const pending = pendingBySession.get(session.agentSessionId);
    const longTask = latestLongTaskBySession.get(session.agentSessionId);
    const terminalLongTask =
      longTask?.status === "completed" ||
      longTask?.status === "failed" ||
      longTask?.status === "cancelled";
    // The task and the Session row report the same turn, whichever was written last.
    const sameTurn = !!longTask?.runId && session.terminal?.runId === longTask.runId;
    const staleBackgroundWait = session.completionKind === "background_wait";
    // Only the pending projection can retire a decision and its navigation
    // route. Otherwise the newer task journal takes precedence. This
    // prevents a missed/late Session delta from leaving a completed task stuck
    // on the widget as “执行中 / 等待后台结果”. A normal Session metadata
    // flush can land a few milliseconds after task closure, so that exact
    // background-wait state is also treated as stale even when its timestamp is
    // slightly newer.
    if (
      !pending &&
      longTask &&
      (longTask.updatedAt >= session.lastActivityAt ||
        (terminalLongTask && (staleBackgroundWait || sameTurn)))
    ) {
      represented.add(session.agentSessionId);
      appendLongTask(longTask, session);
      continue;
    }
    if (pending) {
      represented.add(session.agentSessionId);
      items.push({
        key: `pending:${session.agentSessionId}:${pending.requestId}`,
        agentSessionId: session.agentSessionId,
        title: session.title ?? session.workspaceDisplayName ?? session.agentSessionId.slice(-8),
        detail: pending.title,
        kind: "needs-action",
        lastActivityAt: Math.max(session.lastActivityAt, pending.createdAt),
        requestId: pending.requestId,
        routeGeneration: pending.routeGeneration,
        ...external,
      });
      continue;
    }
    if (session.runState === "running" || session.runState === "queued") {
      represented.add(session.agentSessionId);
      runningCount += 1;
      items.push({
        key: `working:${session.agentSessionId}`,
        agentSessionId: session.agentSessionId,
        title: session.title ?? session.workspaceDisplayName ?? session.agentSessionId.slice(-8),
        detail: session.summary,
        kind: "working",
        lastActivityAt: session.lastActivityAt,
        ...external,
      });
      continue;
    }
    const key = completionKey(session);
    if (key && session.terminal!.at > receipts.baselineAt && !completionSeen(session, key, seen)) {
      items.push({
        key,
        agentSessionId: session.agentSessionId,
        title: session.title ?? session.workspaceDisplayName ?? session.agentSessionId.slice(-8),
        detail: session.summary,
        kind: "completed",
        lastActivityAt: session.terminal!.at,
        ...external,
      });
    }
  }

  // A durable long task can outlive catalog hydration or Session archival.
  // Keep it visible even when the current projection has no matching row.
  for (const task of latestLongTaskBySession.values()) {
    if (projectedSessionIds.has(task.sessionId) || pendingBySession.has(task.sessionId)) continue;
    if (appendLongTask(task)) represented.add(task.sessionId);
  }

  for (const pending of snapshot.pending) {
    if (pending.status !== "pending" || represented.has(pending.agentSessionId)) continue;
    represented.add(pending.agentSessionId);
    items.push({
      key: `pending:${pending.agentSessionId}:${pending.requestId}`,
      agentSessionId: pending.agentSessionId,
      title: pending.title,
      detail: pending.kind === "ask_user" ? "需要回答" : pending.toolName,
      kind: "needs-action",
      lastActivityAt: pending.createdAt,
      requestId: pending.requestId,
      routeGeneration: pending.routeGeneration,
    });
  }

  items.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
  const activeCount = items.filter((item) => item.kind !== "completed").length;
  const unreadCompletedCount = items.length - activeCount;
  return {
    items,
    activeCount,
    runningCount,
    unreadCompletedCount,
    badgeCount: activeCount + unreadCompletedCount,
  };
}
