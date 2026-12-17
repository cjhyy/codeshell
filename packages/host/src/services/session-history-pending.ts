import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  parseFoldState,
  sessionItem,
  sessionPending,
  type SessionDirectoryEntry,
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

export function matchesPending(
  session: SessionDirectoryEntry,
  pending: SessionPending,
  waiters?: HistoryWaiter[],
) {
  if (
    session.pendingQuestions !== pending.questions.length ||
    session.pendingApprovals !== pending.approvals.length
  )
    return false;
  const addresses = new Set<string>();
  const requests = new Set<string>();
  for (const kind of ["question", "approval"] as const) {
    const group = waiters?.filter((d) => d.kind === kind);
    const entries = kind === "question" ? pending.questions : pending.approvals;
    if (group && entries.length !== group.length) return false;
    for (const [i, entry] of entries.entries()) {
      const expected = group?.[i];
      const key = JSON.stringify([entry.turnId, entry.itemId]);
      if (
        (expected && (entry.requestId !== expected.requestId || entry.turnId !== expected.runId)) ||
        addresses.has(key) ||
        requests.has(entry.requestId)
      )
        return false;
      requests.add(entry.requestId);
      addresses.add(key);
    }
  }
  return !waiters || addresses.size === waiters.length;
}

/** Join the waiters to this exact verified checkpoint. A notification's item
 * is a hint only. In particular a synchronous question has no request id yet. */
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
    for (const {
      requestId,
      kind,
      runId,
      agentId,
      child,
      toolCallId,
      asynchronous,
      recorded,
    } of waiters) {
      if (!runId || child !== !!agentId) return;
      const agent = agentId ? state.agents[agentId] : undefined;
      if (agentId && (!agent || agent.turnId !== runId || agent.done || agent.suppressed)) return;
      const scope = agent ? agent.scope : state.turns[runId]?.scope;
      const tool = toolCallId ? scope?.tools[toolCallId] : undefined;
      const ref =
        kind === "approval"
          ? state.approvals[requestId]
          : asynchronous
            ? state.questions[requestId]
            : undefined;
      if (kind === "approval" && (!recorded || ref?.agentId !== agentId)) return;
      if (ref && ref.turnId !== runId) return;
      const sync = kind === "question" && !asynchronous;
      if (sync && (!tool || tool.type !== "question" || tool.settled || tool.suppressed)) return;
      const itemId = sync ? tool?.itemId : ref?.itemId;
      if (!itemId) return;
      const row = db.get("SELECT * FROM items WHERE sessionId=? AND turnId=? AND itemId=?", [
        sessionId,
        runId,
        itemId,
      ]);
      if (!row) return;
      const item = sessionItem.parse(historyItemOf(row));
      if (
        item.source.agentId !== agentId ||
        item.parentItemId !== agent?.itemId ||
        item.type !== kind ||
        item.status !== (sync ? "inProgress" : "waiting")
      )
        return;
      if (
        item.requestId !== (sync ? undefined : requestId) ||
        (toolCallId && item.toolCallId !== toolCallId)
      )
        return;
      if (item.type === "question" && !!item.asynchronous !== !!asynchronous) return;
      const address = { requestId, turnId: runId, itemId };
      if (kind === "approval") pending.approvals.push(address);
      else pending.questions.push(address);
    }
  }
  if (matchesPending(session, pending, waiters) && sessionPending.safeParse(pending).success)
    return pending;
}
