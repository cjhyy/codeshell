/**
 * Renderer projection of the goal-level clock (Codex `time_used_seconds`
 * semantics): it runs while a run of the goal is in flight or the goal is
 * parked on background work, and stops while paused or waiting for the user.
 * Each `goal_progress` marker carries the host's authoritative `activeMs`
 * as of `atMs`; between markers the renderer extrapolates from run lifecycle
 * events. Pure helpers — the messages reducer owns the state.
 */
import type { ActiveGoal, GoalProgressMessage, Message } from "./types";

interface GoalProgressFields {
  waitingForUser?: string;
  waiting?: { sinceMs: number };
  progress?: { activeMs: number; atMs: number };
}

/** Adopt a marker's authoritative accounting. */
export function goalClockAfterProgress(
  goal: ActiveGoal,
  event: GoalProgressFields,
  nowMs: number,
): ActiveGoal {
  const stopsClock = goal.paused || event.waitingForUser !== undefined;
  if (!event.progress) return stopsClock ? stopGoalClock(goal, nowMs) : goal;
  return {
    ...goal,
    activeMs: event.progress.activeMs,
    clockSinceMs: stopsClock ? undefined : event.progress.atMs,
    waitingBackground: !stopsClock && event.waiting !== undefined,
  };
}

/** A run of the goal started: the clock runs (a background wait hands over). */
export function startGoalClock(goal: ActiveGoal, nowMs: number): ActiveGoal {
  if (goal.paused || goal.waitingForUser || goal.activeMs === undefined) return goal;
  if (goal.clockSinceMs !== undefined) {
    return goal.waitingBackground ? { ...goal, waitingBackground: false } : goal;
  }
  return { ...goal, clockSinceMs: nowMs, waitingBackground: false };
}

/** Settle the open segment and stop the clock. */
export function stopGoalClock(goal: ActiveGoal, nowMs: number): ActiveGoal {
  if (goal.clockSinceMs === undefined) return goal;
  return {
    ...goal,
    activeMs:
      goal.activeMs === undefined
        ? undefined
        : goal.activeMs + Math.max(0, nowMs - goal.clockSinceMs),
    clockSinceMs: undefined,
    waitingBackground: false,
  };
}

/** A run ended: the clock keeps running only while parked on background work. */
export function goalRunEnded(goal: ActiveGoal, nowMs: number): ActiveGoal {
  return goal.waitingBackground && !goal.paused && !goal.waitingForUser
    ? goal
    : stopGoalClock(goal, nowMs);
}

/** Goal-level active time at `nowMs`, or undefined before any accounting is known. */
export function goalElapsedMs(goal: ActiveGoal, nowMs: number): number | undefined {
  if (goal.activeMs === undefined) return undefined;
  const open =
    goal.paused || goal.waitingForUser || goal.clockSinceMs === undefined
      ? 0
      : Math.max(0, nowMs - goal.clockSinceMs);
  return goal.activeMs + open;
}

/** Keep the clock fields of the same goal across a projection rebuild. */
export function carryGoalClock(
  previous: ActiveGoal | null,
  next: ActiveGoal,
  nowMs = Date.now(),
): ActiveGoal {
  if (
    !previous ||
    previous.goalId !== next.goalId ||
    (!next.goalId && (previous.objective !== next.objective || previous.setAtMs !== next.setAtMs))
  )
    return next;
  const carried = {
    ...next,
    // goal/get does not include the outstanding question. A metadata refresh
    // must not answer it; a real user message or later progress does that.
    ...(previous.objective === next.objective && previous.waitingForUser
      ? {
          waitingForUser: next.waitingForUser ?? previous.waitingForUser,
          waitingDetail: next.waitingForUser ? next.waitingDetail : previous.waitingDetail,
        }
      : {}),
    ...(previous.objective === next.objective && previous.openQuestion
      ? {
          openQuestion: next.openQuestion ?? previous.openQuestion,
          openDetail: next.openQuestion ? next.openDetail : previous.openDetail,
        }
      : {}),
    // A metadata refresh of the same paused revision keeps why it paused.
    ...(previous.pauseReason && next.paused && previous.revision === next.revision
      ? { pauseReason: next.pauseReason ?? previous.pauseReason }
      : {}),
    ...(previous.activeMs !== undefined && next.activeMs === undefined
      ? {
          activeMs: previous.activeMs,
          clockSinceMs: previous.clockSinceMs,
          waitingBackground: previous.waitingBackground,
        }
      : {}),
  };
  return next.paused ? stopGoalClock(carried, nowMs) : carried;
}

/** Stamp the end time on every still-open background-wait marker. */
export function closeOpenGoalWaits(messages: Message[], nowMs: number): Message[] {
  let changed = false;
  const next = messages.map((message) => {
    if (
      message.kind !== "goal_progress" ||
      !message.waiting ||
      message.waitEndedAtMs !== undefined
    ) {
      return message;
    }
    changed = true;
    return {
      ...message,
      waitEndedAtMs: Math.max(message.waiting.sinceMs, nowMs),
    } satisfies GoalProgressMessage;
  });
  return changed ? next : messages;
}

/**
 * Close every goal-question record: the user replied or the goal moved on.
 * A record of `reasked` is dropped instead, so one question keeps one record.
 */
export function closeGoalQuestions(messages: Message[], reasked?: string): Message[] {
  let changed = false;
  const next: Message[] = [];
  for (const message of messages) {
    if (
      message.kind !== "goal_progress" ||
      message.waitingForUser === undefined ||
      message.questionClosed
    ) {
      next.push(message);
      continue;
    }
    changed = true;
    if (message.waitingForUser === reasked) continue;
    next.push({ ...message, questionClosed: true } satisfies GoalProgressMessage);
  }
  return changed ? next : messages;
}

/**
 * Adopt why a paused goal is paused from session/status. The reason arrives live
 * on the `goal_progress` marker that follows a pause, which a reloaded app no
 * longer has; the persisted one restores it. `user` is the plain pause the UI
 * shows without a reason.
 */
export function adoptPersistedGoalPause(
  goal: ActiveGoal | null,
  pauseReason: ActiveGoal["pauseReason"] | "user" | undefined,
): ActiveGoal | null {
  if (!goal || !goal.paused || pauseReason === undefined) return goal;
  const { pauseReason: _previous, ...rest } = goal;
  return pauseReason === "user" ? rest : { ...rest, pauseReason };
}

/**
 * Adopt the question a goal waits on from session/status. The replayed marker
 * that asked normally restores it; a history that no longer holds that marker
 * (a tail-only replay) leaves the reply banner to this persisted copy. The
 * host drops its copy when the user replies, so one it still reports is open.
 */
export function adoptPersistedGoalQuestion(
  goal: ActiveGoal | null,
  waitingForUser: string | undefined,
  waitingDetail: ActiveGoal["waitingDetail"],
  openQuestion?: string,
  openDetail?: ActiveGoal["openDetail"],
): ActiveGoal | null {
  if (!goal || goal.waitingForUser || goal.openQuestion) return goal;
  if (waitingForUser)
    return { ...goal, waitingForUser, ...(waitingDetail ? { waitingDetail } : {}) };
  // A question the goal runs beside does not stop its clock.
  if (openQuestion) return { ...goal, openQuestion, ...(openDetail ? { openDetail } : {}) };
  return goal;
}

/** The goal's unanswered question, and whether the goal is parked on it. */
export function goalQuestionOf(
  goal: ActiveGoal | null | undefined,
): { text: string; detail?: ActiveGoal["waitingDetail"]; parked: boolean } | undefined {
  if (!goal) return undefined;
  if (goal.waitingForUser)
    return { text: goal.waitingForUser, detail: goal.waitingDetail, parked: true };
  if (goal.openQuestion) return { text: goal.openQuestion, detail: goal.openDetail, parked: false };
  return undefined;
}

/**
 * Adopt the persisted goal snapshot from session/status on hydration. It is
 * authoritative unless a run is in flight (the replayed clock then already
 * includes time the host settles only at run end). Fills goals whose history
 * carried no accounting, e.g. a tail-only replay.
 */
export function adoptPersistedGoalProgress(
  goal: ActiveGoal | null,
  progress: { rounds: number; activeMs: number; runningSinceMs?: number } | undefined,
): ActiveGoal | null {
  if (!goal || !progress) return goal;
  if (goal.clockSinceMs !== undefined && !goal.waitingBackground) return goal;
  // Paused or waiting for the user's reply: the goal clock does not run.
  const running = progress.runningSinceMs !== undefined && !goal.paused && !goal.waitingForUser;
  return {
    ...goal,
    round: Math.max(goal.round, progress.rounds),
    activeMs: progress.activeMs,
    clockSinceMs: running ? progress.runningSinceMs : undefined,
    waitingBackground: running,
  };
}
