import type { StreamEventEnvelope } from "../../preload/types";

interface RunProgress {
  sessionId: string;
  runId: string;
  attempt: number;
  active: boolean;
}

export type AutoCompaction = ReadonlyMap<string, RunProgress>;

/**
 * Only the live subscription owns this state. Snapshots and journal replay
 * can end midway through an attempt and cannot vouch for a running worker.
 */
export function advanceAutoCompaction(
  state: AutoCompaction,
  bucket: string,
  { sessionId, event }: StreamEventEnvelope,
): AutoCompaction {
  const current = state.get(bucket);
  if ("agentId" in event && event.agentId !== undefined) return state;
  if (event.type === "session_started") {
    if (event.sessionId !== sessionId) return state;
    if (event.runId && current?.runId === event.runId && current.sessionId === sessionId)
      return state;
    const next = new Map(state);
    if (event.runId) next.set(bucket, { sessionId, runId: event.runId, attempt: 0, active: false });
    else next.delete(bucket);
    return next;
  }
  if (!current || current.sessionId !== sessionId || (event.runId && event.runId !== current.runId))
    return state;
  if (
    event.type === "turn_complete" ||
    event.type === "error" ||
    event.outputRecovery === "incomplete"
  ) {
    const next = new Map(state);
    next.delete(bucket);
    return next;
  }
  if (event.type !== "output_checkpoint" || !event.runId || !event.autoCompact) return state;
  const { attempt, phase } = event.autoCompact;
  if (event.autoCompact.sessionId !== sessionId || !Number.isSafeInteger(attempt) || attempt < 1)
    return state;
  // A finish closes that attempt even if its start was lost. Delayed starts
  // cannot reopen it, and an older finish cannot close the next summary.
  const active = phase === "started";
  if (attempt < current.attempt || (attempt === current.attempt && (active || !current.active)))
    return state;
  return new Map(state).set(bucket, { ...current, attempt, active });
}
