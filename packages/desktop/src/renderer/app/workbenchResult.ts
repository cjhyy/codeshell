import type { Dispatch, MutableRefObject } from "react";
import type { TranscriptsAction, TranscriptsMap } from "../transcriptsReducer";
import type { ActiveGoal } from "../types";
import type { useToast } from "../ui/ToastProvider";
import type { useT } from "../i18n/I18nProvider";
import { playThemeSound } from "../theme-audio";

export function restoreGoalReply(
  continueGoal: boolean | undefined,
  currentLaunch: () => boolean,
  goalBeforeSend: ActiveGoal | null,
  transcriptsRef: MutableRefObject<TranscriptsMap>,
  bucket: string,
  clientMessageId: string,
  dispatch: Dispatch<TranscriptsAction>,
): boolean {
  if (
    !continueGoal ||
    !currentLaunch() ||
    !(goalBeforeSend?.waitingForUser || goalBeforeSend?.openQuestion)
  )
    return false;
  const current = transcriptsRef.current[bucket];
  const goal = current?.activeGoal;
  if (
    !goal ||
    !goal.goalId ||
    goal.goalId !== goalBeforeSend.goalId ||
    goal.revision !== goalBeforeSend.revision ||
    goal.objective !== goalBeforeSend.objective ||
    goal.paused ||
    goal.waitingForUser ||
    goal.openQuestion ||
    goal.round !== goalBeforeSend.round ||
    Object.values(current.streamRuns ?? {}).some((run) => run.clientMessageId === clientMessageId)
  )
    return false;
  dispatch({
    type: "goal_reconcile",
    bucket,
    expected: { goalId: goal.goalId, revision: goal.revision },
    goal: {
      ...goal,
      waitingForUser: goalBeforeSend.waitingForUser,
      waitingDetail: goalBeforeSend.waitingDetail,
      openQuestion: goalBeforeSend.openQuestion,
      openDetail: goalBeforeSend.openDetail,
    },
  });
  return true;
}

export function reportRunResult(
  r: unknown,
  bucket: string,
  clientMessageId: string,
  continueGoal: boolean | undefined,
  dispatch: Dispatch<TranscriptsAction>,
  t: ReturnType<typeof useT>["t"],
  toast: ReturnType<typeof useToast>,
) {
  // Surface early-return failures that never produced a stream. Some
  // RunResult reasons (image_error, model_error, prompt_too_long) are
  // returned by the engine BEFORE any turn starts — no turn_start, no
  // assistant_message, no turn_complete reaches the stream. Without
  // this branch the only trace is `r.text` in the log: busy clears,
  // nothing renders, and it reads as "卡住 / 没反应" (the deepseek-
  // vision rejection bug). Render the engine's human-readable message
  // as a turn_end(error) line in the stream + an error toast.
  const result = r as {
    reason?: string;
    text?: string;
    streamed?: boolean;
    profileSwitch?: "changed" | "legacy";
  } | null;
  const reason = result?.reason;
  // The runtime started a fresh thread because this Session's persona
  // basis moved. Say so in THIS run's bucket, once per message.
  if (result?.profileSwitch) {
    dispatch({
      type: "system_notice",
      bucket,
      id: `profile-switch:${clientMessageId}`,
      text: t(
        result.profileSwitch === "legacy"
          ? "digitalHumans.sessionBinding.runtimeLegacy"
          : "digitalHumans.sessionBinding.runtimeSwitched",
      ),
    });
  }
  // `external_runtime_error` belongs here for exactly the reason above: a
  // runtime that failed to spawn or is not logged in produces NO stream at
  // all, so without this branch busy clears, nothing renders, and it reads
  // as "卡住 / 没反应" — same symptom, but with a cause the user can act on
  // ("codex not found", "not logged in").
  if (
    reason === "image_error" ||
    (reason === "model_error" && result?.streamed !== true) ||
    reason === "prompt_too_long" ||
    reason === "input_rejected" ||
    reason === "external_runtime_error"
  ) {
    const detail =
      (result?.text?.startsWith("ERROR:") ? result.text.slice(6).trimStart() : result?.text) ||
      t("misc.app.requestRejected");
    if (continueGoal) throw new Error(detail);
    dispatch({ type: "turn_end", bucket, reason: "error", detail });
    toast({ message: detail, variant: "error" });
    playThemeSound("error");
  }
}
