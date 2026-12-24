import type { SessionState } from "@cjhyy/code-shell-core";
import {
  goalProgressSnapshot,
  isGoalCutOff,
  isGoalWaitAbandoned,
} from "@cjhyy/code-shell-core/internal";
import { goalQuestion, sessionStatus } from "@cjhyy/code-shell-core/session-v2";

/** Use the same verified state as the session read. Never attach this to list rows. */
export function activeGoalStatus(lifecycle: SessionState["goalLifecycle"]) {
  if (!lifecycle || lifecycle.phase === "terminal") return null;
  const { config, goalId, revision, phase } = lifecycle;
  const progress = goalProgressSnapshot(lifecycle);
  const question = phase === "paused" ? undefined : lifecycle.question;
  const text = question?.answer ? undefined : question?.text.trim();
  const detail = text ? goalQuestion.safeParse(question?.detail) : undefined;
  const waiting = phase === "waiting" && lifecycle.waitKind === "user";
  const parsed = sessionStatus.shape.activeGoal.safeParse({
    objective: config.objective,
    goalId,
    revision,
    paused: phase === "paused",
    setAtMs: config.setAtMs,
    // The user's own pause is stated by `paused` alone: the wire names other causes.
    ...(phase === "paused" &&
      lifecycle.pauseReason !== "user" && { pauseReason: lifecycle.pauseReason }),
    ...(progress && { progress }),
    ...((isGoalWaitAbandoned(lifecycle) || isGoalCutOff(lifecycle)) && { interrupted: true }),
    ...(text &&
      (waiting
        ? { waitingForUser: text, waitingForUserDetail: detail?.data }
        : { openQuestion: text, openQuestionDetail: detail?.data })),
  });
  return parsed.success ? parsed.data : undefined;
}
