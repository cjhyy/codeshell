import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-session-client";

export type BackgroundItem = Extract<SessionItem, { background?: true }>;
type State = Pick<SessionState, "turns" | "visibleItems" | "status">;

export function isBackgroundTask(item: SessionItem): item is BackgroundItem {
  return "background" in item && item.background === true;
}

/**
 * The background work a reader still cares about at the end of the Session:
 * everything still running, and what the latest request started, until the next
 * request. A turn woken by a result belongs to the request that started it.
 */
export function backgroundTasks(state: State): BackgroundItem[] {
  const recent = new Set<string>();
  for (let index = state.turns.length - 1; index >= 0; index--) {
    const turn = state.turns[index]!;
    recent.add(turn.turnId);
    if (turn.trigger !== "backgroundWake") break;
  }
  return state.visibleItems.filter(
    (item): item is BackgroundItem =>
      isBackgroundTask(item) && (item.status === "inProgress" || recent.has(item.turnId)),
  );
}

/**
 * Work the Host reports running that has no row of its own (a provider's own
 * terminals and subagents), by kind.
 */
export function unlistedTasks(state: State, listed: readonly BackgroundItem[]) {
  const running = listed.filter((item) => item.status === "inProgress");
  const kindOf = (item: BackgroundItem) =>
    item.type === "subAgent" ? "subagent" : item.type === "commandExecution" ? "shell" : "other";
  return (["subagent", "shell", "other"] as const).flatMap((kind) => {
    const reported = state.status?.backgroundTasks?.filter((task) => task.kind === kind).length;
    const count = (reported ?? 0) - running.filter((item) => kindOf(item) === kind).length;
    return count > 0 ? [{ kind, count }] : [];
  });
}

/** Where the Session's Goal stands beside its last turn and its background work. */
export function goalActivity(state: State) {
  const last = state.turns.at(-1);
  const tasks = backgroundTasks(state);
  const running =
    tasks.some((item) => item.status === "inProgress") || unlistedTasks(state, tasks).length > 0;
  return {
    /** The last turn ended without finishing: nothing drives the Goal now. */
    stopped: last?.status === "failed" || last?.status === "interrupted" ? last.status : undefined,
    background: running,
    /** The last turn waited for work which has finished since. */
    resultsReady: last?.completionKind === "background_wait" && !running,
  };
}
export type GoalActivity = ReturnType<typeof goalActivity>;
