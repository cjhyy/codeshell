import {
  armGoalLifecycle,
  carryGoalProgress,
  createGoalLifecycle,
  withGoalWaitDetail,
  type GoalConfig,
  type GoalContinuation,
} from "../goal/lifecycle.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { SessionState } from "../types.js";

/** Local to the admitting process. Only the expected Goal version crosses the wire. */
export interface GoalWriteCondition {
  sessionId: string;
  startedAt: number;
  generation: number;
  directory: string;
  base: GoalContinuation | null;
  emptyAfter?: GoalContinuation;
  runId?: string;
}

function directoryKey(root: string, id: string) {
  const stat = lstatSync(join(root, id), { bigint: true });
  if (!stat.isDirectory()) throw Error("Invalid Goal session directory");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function captureGoalWrite(
  root: string,
  sessionId: string,
  state: SessionState | undefined,
  base: GoalContinuation | null,
  generation: number,
): GoalWriteCondition {
  if (!state || state.sessionId !== sessionId) throw Error("Goal session unavailable");
  const current = state.goalLifecycle;
  return {
    sessionId,
    startedAt: state.startedAt,
    generation,
    directory: directoryKey(root, sessionId),
    base: base && { ...base },
    // A pre-existing tombstone permits creation. A *new* one means another
    // writer created and ended a Goal while this operation was in flight.
    ...(base === null &&
      current?.phase === "terminal" && {
        emptyAfter: { goalId: current.goalId, revision: current.revision },
      }),
  };
}

export function matchesOpenGoalQuestion(
  current: SessionState["goalLifecycle"],
  questionKey: string,
): boolean {
  return (
    current?.phase === "waiting" &&
    current.waitKind === "user" &&
    !!current.question?.text &&
    !current.question.answer &&
    questionKey === JSON.stringify([current.goalId, current.revision, current.question.text])
  );
}

/** Called on the locked, hydrated state, including after an unrelated CAS conflict. */
export function matchesGoalWrite(
  root: string,
  state: SessionState | undefined,
  condition: GoalWriteCondition,
) {
  if (
    !state ||
    state.sessionId !== condition.sessionId ||
    state.startedAt !== condition.startedAt ||
    (condition.runId !== undefined && condition.runId !== state.runId) ||
    directoryKey(root, condition.sessionId) !== condition.directory
  )
    return false;
  const current = state.goalLifecycle;
  if (condition.base === null) {
    return !current
      ? !condition.emptyAfter
      : current.phase === "terminal" &&
          current.goalId === condition.emptyAfter?.goalId &&
          current.revision === condition.emptyAfter.revision;
  }
  return (
    !!current &&
    current.phase !== "terminal" &&
    current.goalId === condition.base.goalId &&
    current.revision === condition.base.revision &&
    (condition.base.questionKey !== undefined
      ? matchesOpenGoalQuestion(current, condition.base.questionKey)
      : !(current.phase === "waiting" && current.waitKind === "user") &&
        !("question" in current && current.question))
  );
}

export function armedGoalLifecycle(current: SessionState["goalLifecycle"], armedGoal: GoalConfig) {
  if (
    current?.phase === "waiting" &&
    current.goalId === armedGoal.goalId &&
    current.revision === (armedGoal.revision ?? 1)
  ) {
    return armGoalLifecycle(current) ?? current;
  } else {
    const next = carryGoalProgress(
      createGoalLifecycle(armedGoal, armedGoal.paused === true ? "paused" : "active"),
      current?.phase === "terminal" ? undefined : current,
    );
    // Re-arming the same active Goal keeps the question it still has open.
    return current?.phase === "active" &&
      next.phase === "active" &&
      current.goalId === armedGoal.goalId &&
      current.revision === (armedGoal.revision ?? 1)
      ? withGoalWaitDetail(next, { runId: current.runId, question: current.question })
      : next;
  }
}
