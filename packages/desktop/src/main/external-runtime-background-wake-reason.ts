/**
 * Why a queued background result did not wake an external Session. Only these
 * fixed codes and the Session id are logged; no result, title or path.
 */
import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

export type BackgroundWakeSkip =
  | "session_missing"
  | "inactive"
  | "faulted"
  | "stopped"
  | "authority_changed"
  | "goal_paused"
  | "goal_waiting_user"
  | "stale";

interface GoalGates {
  read(sessionId: string): { paused?: boolean } | undefined;
  isWaitingForUser(sessionId: string): boolean;
}

export function backgroundWakeSkip(
  sessionId: string,
  entry: { lifecycle: { active: boolean; faulted?: boolean } } | undefined,
  stopped: boolean,
  authorityCurrent: () => boolean,
  goals: GoalGates,
): BackgroundWakeSkip {
  if (!entry) return "session_missing";
  if (!entry.lifecycle.active) return "inactive";
  if (entry.lifecycle.faulted) return "faulted";
  if (stopped) return "stopped";
  if (!authorityCurrent()) return "authority_changed";
  if (goals.read(sessionId)?.paused) return "goal_paused";
  if (goals.isWaitingForUser(sessionId)) return "goal_waiting_user";
  return "stale";
}

export function logBackgroundWakeSkip(...args: Parameters<typeof backgroundWakeSkip>): void {
  const [sessionId] = args;
  dlog("external-runtime", "background_wakeup.skipped", {
    sessionId,
    reason: backgroundWakeSkip(...args),
  });
}
