import type { useToast } from "../ui/ToastProvider";
import type { useT } from "../i18n/I18nProvider";
import { playThemeSound } from "../theme-audio";

/** The turn a send was accepted as. Undefined for a reply that ends its run. */
export function acceptedTurnId(result: unknown): string | undefined {
  const { accepted, turnId } = (result ?? {}) as { accepted?: unknown; turnId?: unknown };
  return accepted === true && typeof turnId === "string" ? turnId : undefined;
}

export function reportRunResult(
  r: unknown,
  continueGoal: boolean | undefined,
  t: ReturnType<typeof useT>["t"],
  toast: ReturnType<typeof useToast>,
) {
  // Surface early-return failures that never produced a stream. Some
  // RunResult reasons (image_error, model_error, prompt_too_long) are
  // returned by the engine BEFORE any turn starts — no turn_start, no
  // assistant_message, no turn_complete reaches the stream. Without
  // this branch the only trace is `r.text` in the log: busy clears,
  // nothing renders, and it reads as "卡住 / 没反应" (the deepseek-
  // vision rejection bug). Report the engine's human-readable message
  // as an error toast.
  const result = r as {
    reason?: string;
    text?: string;
    streamed?: boolean;
    profileSwitch?: "changed" | "legacy";
  } | null;
  const reason = result?.reason;
  // The runtime started a fresh thread because this Session's persona
  // basis moved. Say so once for this run.
  if (result?.profileSwitch) {
    toast({
      message: t(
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
    toast({ message: detail, variant: "error" });
    playThemeSound("error");
  }
}
