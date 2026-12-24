import { carryGoalClock, stopGoalClock } from "../goalClock";
import type { ActiveGoal, AskUserMessage } from "../messageTypes";
import type { QuestionAnswered, QuestionProjection } from "./questionCards";

/**
 * What the main chat keeps locally for one conversation. History, turns and
 * run state come from the shared Session client; this holds only the live
 * question cards of the approval channel and the Goal control state (the
 * last verified status plus optimistic edits).
 */
export interface MainChatLocal {
  /** Live question cards, named `messages` so card lookups treat it like a transcript. */
  messages: AskUserMessage[];
  activeGoal: ActiveGoal | null;
}
export type MainChatLocalMap = Record<string, MainChatLocal>;

type GoalFence = Pick<ActiveGoal, "goalId" | "revision"> | null;

export type MainChatAction =
  | QuestionProjection
  | QuestionAnswered
  /** Ordered session status replaces the shown question fields. */
  | { type: "goal_status"; bucket: string; goal: ActiveGoal | null }
  /** Roll back or confirm an optimistic edit; ignored when a newer one superseded it. */
  | { type: "goal_reconcile"; bucket: string; expected: GoalFence; goal: ActiveGoal | null }
  | {
      type: "goal_updated";
      bucket: string;
      goalId?: string;
      revision?: number;
      objective: string;
      paused: boolean;
    }
  | { type: "goal_cleared"; bucket: string; goalId?: string; revision?: number }
  | { type: "forget"; bucket: string };

const EMPTY: MainChatLocal = { messages: [], activeGoal: null };
let cardSeq = 0;

function matches(active: ActiveGoal | null, expected: GoalFence): boolean {
  return expected === null
    ? active === null
    : active !== null && active.goalId === expected.goalId && active.revision === expected.revision;
}

function stale(active: ActiveGoal, goalId: string | undefined, revision: number | undefined) {
  if (active.goalId !== goalId && !(active.goalId === undefined && goalId !== undefined))
    return true;
  return active.revision !== undefined && (revision === undefined || revision < active.revision);
}

function reduce(current: MainChatLocal, action: MainChatAction): MainChatLocal {
  const goal = current.activeGoal;
  switch (action.type) {
    case "ask_user": {
      const { type: _type, bucket: _bucket, ...payload } = action;
      const index = current.messages.findIndex((m) => m.requestId === action.requestId);
      if (index < 0)
        return {
          ...current,
          messages: [...current.messages, { kind: "ask_user", id: `ask-${++cardSeq}`, ...payload }],
        };
      const existing = current.messages[index]!;
      if (existing.withdrawn) {
        const messages = current.messages.slice();
        messages[index] = { kind: "ask_user", id: existing.id, ...payload };
        return { ...current, messages };
      }
      if (
        existing.answer !== undefined ||
        (existing.expiresAt === action.expiresAt && existing.keepWaitable === action.keepWaitable)
      )
        return current;
      const messages = current.messages.slice();
      messages[index] = {
        ...existing,
        expiresAt: action.expiresAt,
        keepWaitable: action.keepWaitable,
      };
      return { ...current, messages };
    }
    case "ask_user_answered": {
      if (!current.messages.some((m) => m.requestId === action.requestId)) return current;
      return {
        ...current,
        messages: current.messages.map((m) =>
          m.requestId === action.requestId
            ? { ...m, answer: action.answer, ...(action.withdrawn && { withdrawn: true }) }
            : m,
        ),
      };
    }
    case "goal_status": {
      if (
        goal &&
        action.goal &&
        goal.goalId === action.goal.goalId &&
        stale(goal, action.goal.goalId, action.goal.revision)
      )
        return current;
      const next = action.goal && {
        ...carryGoalClock(goal, action.goal),
        waitingForUser: action.goal.waitingForUser,
        waitingDetail: action.goal.waitingDetail,
        openQuestion: action.goal.openQuestion,
        openDetail: action.goal.openDetail,
      };
      return { ...current, activeGoal: next };
    }
    case "goal_reconcile":
      if (!matches(goal, action.expected)) return current;
      return { ...current, activeGoal: action.goal && carryGoalClock(goal, action.goal) };
    case "goal_updated": {
      if (goal && stale(goal, action.goalId, action.revision)) return current;
      const updated = carryGoalClock(goal, {
        objective: action.objective,
        goalId: action.goalId ?? goal?.goalId,
        revision: action.revision ?? goal?.revision,
        round: goal?.round ?? 0,
        paused: action.paused,
        ...(goal?.setAtMs ? { setAtMs: goal.setAtMs } : {}),
      });
      // Pausing stops the goal clock; resuming restarts it with the next run.
      return {
        ...current,
        activeGoal: action.paused ? stopGoalClock(updated, Date.now()) : updated,
      };
    }
    case "goal_cleared":
      if (!goal || stale(goal, action.goalId, action.revision)) return current;
      return { ...current, activeGoal: null };
    case "forget":
      return current;
  }
}

export function mainChatReducer(map: MainChatLocalMap, action: MainChatAction): MainChatLocalMap {
  if (action.type === "forget") {
    if (!(action.bucket in map)) return map;
    const next = { ...map };
    delete next[action.bucket];
    return next;
  }
  const current = map[action.bucket] ?? EMPTY;
  const next = reduce(current, action);
  return next === current ? map : { ...map, [action.bucket]: next };
}

export const EMPTY_MAIN_CHAT: MainChatLocal = EMPTY;
