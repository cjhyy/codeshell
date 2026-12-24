import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  parseFoldState,
  sessionItem,
  sessionPending,
  type FoldState,
  type SessionDirectoryEntry,
  type SessionTurn,
} from "@cjhyy/code-shell-core/session-v2";
import { readProjectionState, historyItemOf } from "./session-history-store.js";
import type { SessionHistoryProjection } from "./session-history-index.js";
import type { LiveDecision, SessionPending } from "./session-live-decisions.js";

/** Only lookup keys enter the storage worker. No prompts, routes or authorization grants. */
export type HistoryWaiter = Pick<
  LiveDecision,
  "requestId" | "kind" | "runId" | "toolCallId" | "asynchronous" | "recorded" | "agentId"
> & { child: boolean };

/** The coordinator supplies lookup keys. Direct page callers may already have
 * a trusted set of resolved addresses. Both use the same budget and pager. */
export type HistoryOpenInput = { session: SessionDirectoryEntry } & (
  | { pending: SessionPending; waiters?: never }
  | { waiters: HistoryWaiter[]; pending?: never }
);

export function historyWaiter({
  requestId,
  kind,
  runId,
  toolCallId,
  asynchronous,
  recorded,
  agentId,
  sourceSessionId,
}: LiveDecision): HistoryWaiter {
  return {
    requestId,
    kind,
    runId,
    toolCallId,
    asynchronous,
    recorded,
    agentId,
    child: !!sourceSessionId,
  };
}

/** A summary includes all pending children. A full turn contains only roots.
 * Off-page and unloaded bodies are checked at the projection checkpoint. */
function visibleDecision(
  turn: SessionTurn,
  id: string,
  kind: HistoryWaiter["kind"],
  requestId: string,
  expected?: HistoryWaiter,
) {
  if (turn.itemsView === "notLoaded") return true;
  const matches = turn.items?.filter((item) => item.itemId === id) ?? [];
  const [item] = matches;
  if (!item) return turn.itemsView === "full" && (!expected || expected.child);
  if (
    matches.length !== 1 ||
    item.turnId !== turn.turnId ||
    item.type !== kind ||
    item.parentItemId !== item.source.agentId ||
    item.completedAt !== undefined ||
    (turn.itemsView === "full" && item.parentItemId !== undefined) ||
    (expected &&
      (item.source.agentId !== expected.agentId ||
        expected.child !== !!item.parentItemId ||
        (expected.toolCallId && expected.toolCallId !== item.toolCallId)))
  )
    return false;
  if (item.type === "approval")
    return (
      item.requestId === requestId &&
      item.status === "waiting" &&
      item.decision === undefined &&
      item.decidedBy === undefined
    );
  if (
    item.outcome !== undefined ||
    item.answer !== undefined ||
    item.answeredBy !== undefined ||
    (expected && !!item.asynchronous !== !!expected.asynchronous)
  )
    return false;
  return item.asynchronous
    ? item.status === "waiting" && item.requestId === requestId
    : item.status === "inProgress" && item.requestId === undefined && !!item.toolCallId;
}

export function matchesPending(
  session: SessionDirectoryEntry,
  pending: SessionPending,
  waiters?: HistoryWaiter[],
  turns?: SessionTurn[],
) {
  // The row counts every waiter. One without a readable item is not offered here.
  if (
    session.pendingQuestions < pending.questions.length ||
    session.pendingApprovals < pending.approvals.length
  )
    return false;
  const addresses = new Set<string>();
  const requests = new Set<string>();
  for (const kind of ["question", "approval"] as const) {
    const group = waiters?.filter((d) => d.kind === kind);
    const entries = kind === "question" ? pending.questions : pending.approvals;
    for (const entry of entries) {
      const expected = group?.find((d) => d.requestId === entry.requestId);
      if (group && !expected) return false;
      const turn = turns?.find((t) => t.turnId === entry.turnId);
      if (turn && !visibleDecision(turn, entry.itemId, kind, entry.requestId, expected))
        return false;
      const key = JSON.stringify([entry.turnId, entry.itemId]);
      if (
        // An approval lies where the fold put it: its run may be long folded away.
        (expected?.kind === "question" && entry.turnId !== expected.runId) ||
        addresses.has(key) ||
        requests.has(entry.requestId)
      )
        return false;
      requests.add(entry.requestId);
      addresses.add(key);
    }
  }
  return true;
}

function locateWaiter(
  db: StorageDatabase,
  state: FoldState,
  sessionId: string,
  { requestId, kind, runId, agentId, child, toolCallId, asynchronous, recorded }: HistoryWaiter,
): SessionPending["approvals"][number] | undefined {
  if (child !== !!agentId) return;
  let turnId: string | undefined;
  let itemId: string | undefined;
  const sync = kind === "question" && !asynchronous;
  if (kind === "approval") {
    // Work that outlives its turn asks later. The fold knows which turn holds
    // the request, whether or not the asker named a run.
    const ref = recorded ? state.approvals[requestId] : undefined;
    if (ref?.agentId !== agentId) return;
    ({ turnId, itemId } = ref ?? {});
  } else {
    const agent = agentId ? state.agents[agentId] : undefined;
    if (agentId && (!agent || agent.turnId !== runId || agent.done || agent.suppressed)) return;
    if (!runId) return;
    turnId = runId;
    if (sync) {
      const scope = agent ? agent.scope : state.turns[runId]?.scope;
      const tool = toolCallId ? scope?.tools[toolCallId] : undefined;
      if (!tool || tool.type !== "question" || tool.settled || tool.suppressed) return;
      itemId = tool.itemId;
    } else {
      const ref = state.questions[requestId];
      if (ref && ref.turnId !== runId) return;
      itemId = ref?.itemId;
    }
  }
  if (!turnId || !itemId) return;
  const row = db.get("SELECT * FROM items WHERE sessionId=? AND turnId=? AND itemId=?", [
    sessionId,
    turnId,
    itemId,
  ]);
  if (!row) return;
  const item = sessionItem.parse(historyItemOf(row));
  if (
    item.source.agentId !== agentId ||
    item.parentItemId !== agentId ||
    item.type !== kind ||
    item.status !== (sync ? "inProgress" : "waiting") ||
    item.requestId !== (sync ? undefined : requestId) ||
    (toolCallId && item.toolCallId !== toolCallId) ||
    (item.type === "question" && !!item.asynchronous !== !!asynchronous)
  )
    return;
  return { requestId, turnId, itemId };
}

/** Join the waiters to this exact verified checkpoint. A notification's item
 * is a hint only. In particular a synchronous question has no request id yet.
 * A waiter whose item cannot be found is left out; it never fails the whole read,
 * and the next event of this Session looks it up again. */
export function projectedPending(
  db: StorageDatabase,
  current: Extract<SessionHistoryProjection, { status: "ok" }>,
  session: SessionDirectoryEntry,
  waiters: HistoryWaiter[],
): SessionPending | undefined {
  const pending: SessionPending = { questions: [], approvals: [] };
  const { sessionId } = session;
  if (waiters.length) {
    const checkpoint = readProjectionState(db, sessionId);
    if (
      !checkpoint ||
      checkpoint.incarnation !== current.incarnation ||
      checkpoint.position.sequence !== current.watermark ||
      checkpoint.position.hash !== current.head.hash
    )
      return;
    const state = parseFoldState(checkpoint.foldState, sessionId);
    for (const waiter of waiters) {
      const address = locateWaiter(db, state, sessionId, waiter);
      if (address)
        (waiter.kind === "approval" ? pending.approvals : pending.questions).push(address);
    }
  }
  if (matchesPending(session, pending, waiters) && sessionPending.safeParse(pending).success)
    return pending;
}
