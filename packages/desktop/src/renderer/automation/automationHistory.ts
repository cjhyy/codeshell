import { useEffect, useState } from "react";
import type { SessionClient, SessionView } from "@cjhyy/code-shell-session-client";
import type {
  SessionDirectoryEntry,
  SessionItem,
  SessionTurn,
} from "@cjhyy/code-shell-core/session-v2";
import type { AutomationSummary } from "../../preload/types";

type Task = Pick<AutomationSummary, "id" | "createdAt" | "resumeSessionId">;
export type AutomationRun = {
  sessionId: string;
  turnId: string;
  title: string;
  status: string;
  when: number;
  result?: string;
};
function candidate(row: SessionDirectoryEntry, job: Task) {
  return (
    !row.parentSessionId &&
    row.archivedAt === undefined &&
    row.source.origin !== "cli-room" &&
    (job.resumeSessionId
      ? row.sessionId === job.resumeSessionId
      : row.source.origin === "automation")
  );
}
function owns(job: Task, id: string | undefined) {
  const prefix = "automation:" + job.id + ":";
  if (!id?.startsWith(prefix)) return false;
  const suffix = id.slice(prefix.length).split(":");
  if (suffix.length === 1) return !job.resumeSessionId && !!suffix[0];
  return (
    suffix.length === 2 &&
    suffix[0] === String(job.createdAt) &&
    !!suffix[1] &&
    Number.isSafeInteger(Number(suffix[1])) &&
    Number(suffix[1]) >= 0 &&
    String(Number(suffix[1])) === suffix[1]
  );
}
async function anchors(
  view: SessionView,
  turn: SessionTurn,
  items: SessionItem[],
  signal: AbortSignal,
) {
  const missing = new Set(
    [turn.firstUserItemId, turn.finalAgentItemId].filter((id): id is string => !!id),
  );
  const found = new Map<string, SessionItem>();
  function accept(page: SessionItem[]) {
    for (const item of page)
      if (!item.parentItemId && item.turnId === turn.turnId && missing.delete(item.itemId))
        found.set(item.itemId, item);
  }
  accept(items);
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (missing.size) {
    signal.throwIfAborted();
    const page = await view.listItems({ turnId: turn.turnId, cursor, deferOutput: true });
    accept(page.data);
    cursor = page.nextCursor;
    if (!cursor) break;
    if (seen.has(cursor)) throw Error("Repeated item cursor");
    seen.add(cursor);
  }
  return found;
}

// A separate inspection never replaces the selected workbench Session or subscribes to its input.
export async function readAutomationRuns(
  client: SessionClient,
  row: SessionDirectoryEntry,
  job: Task,
  signal: AbortSignal,
) {
  const runs: AutomationRun[] = [];
  if (!candidate(row, job)) return runs;
  signal.throwIfAborted();
  const hello = client.hello;
  const { view, close } = client.inspect(row.sessionId, row.projectId);
  signal.addEventListener("abort", close, { once: true });
  try {
    await view.refresh();
    const seen = new Set<string>();
    for (;;) {
      signal.throwIfAborted();
      const state = view.state;
      if (!hello || client.hello !== hello || !state.session || state.phase === "failed")
        throw Error("Session unavailable");
      if (!candidate(state.session, job)) return [];
      for (const turn of state.turns.slice().reverse()) {
        if (!turn.firstUserItemId || seen.has(turn.turnId)) continue;
        seen.add(turn.turnId);
        const items = await anchors(view, turn, state.items, signal);
        const user = items.get(turn.firstUserItemId);
        if (
          user?.type !== "userMessage" ||
          user.steer ||
          user.withinRun ||
          !owns(job, user.clientMessageId)
        )
          continue;
        const reply = turn.finalAgentItemId && items.get(turn.finalAgentItemId);
        const said = reply && reply.type === "agentMessage" ? reply.text.text : undefined;
        const error = turn.error?.text;
        runs.push({
          sessionId: row.sessionId,
          title: state.session.title,
          turnId: turn.turnId,
          status:
            turn.status === "inProgress"
              ? "running"
              : turn.status === "interrupted"
                ? "cancelled"
                : turn.status,
          when: turn.completedAt ?? turn.startedAt ?? row.createdAt,
          // A run that failed may have left half a reply.
          result: turn.status === "failed" ? (error ?? said) : (said ?? error),
        });
      }
      if (!state.hasOlder) break;
      const page = await view.older();
      if (!page.data.length) break;
    }
    signal.throwIfAborted();
    if (client.hello !== hello || !view.state.session) throw Error("Session unavailable");
    return runs;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export function useAutomationRuns(
  client: SessionClient | undefined,
  rows: SessionDirectoryEntry[] | null,
  job: AutomationSummary | null,
  generation: number,
) {
  const candidates = job ? (rows?.filter((row) => candidate(row, job)) ?? []) : [];
  // Directory observers also fire for inspection reads. Only a new binding, job or
  // relevant directory revision should schedule another pass.
  const key = JSON.stringify([
    generation,
    job?.id,
    job?.createdAt,
    job?.resumeSessionId,
    job?.runCount,
    job?.lastRun,
    candidates.map((r) => [
      r.hostId,
      r.projectId,
      r.sessionId,
      r.lastActivityAt,
      r.runState,
      r.title,
    ]),
  ]);
  const [state, set] = useState<{ key: string; runs: AutomationRun[]; failed: boolean }>();
  useEffect(() => {
    if (!client?.hello || !job || !rows) return;
    const controller = new AbortController();
    const runs: AutomationRun[] = [];
    let failed = false;
    async function read() {
      for (const row of candidates) {
        if (controller.signal.aborted) return;
        try {
          runs.push(...(await readAutomationRuns(client!, row, job!, controller.signal)));
        } catch {
          failed = true;
        }
      }
      if (!controller.signal.aborted)
        set({ key, runs: runs.sort((a, b) => b.when - a.when), failed });
    }
    void read();
    return () => controller.abort();
  }, [client, key, !!rows]);
  return state?.key === key && rows ? state : undefined;
}
