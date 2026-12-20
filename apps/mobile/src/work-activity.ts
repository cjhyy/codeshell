import { type PhoneMessageKey, phoneText, type PhoneTranslate } from "./phone-messages";
import type { MobileActivity } from "@cjhyy/code-shell-core/session-v2";

type Activity = NonNullable<MobileActivity["sessions"]>[number];

export function activityLabel(
  row?: Pick<Activity, "live" | "status">,
  t: PhoneTranslate = phoneText,
) {
  if (row?.live) return t("running");
  switch (row?.status) {
    case "paused":
      return t("agentPaused");
    case "completed":
      return t("workEnded");
    case "failed":
      return t("failed");
    case "stopped":
      return t("stopped");
  }
}

export function activityCaption(activity?: Activity, t: PhoneTranslate = phoneText) {
  if (!activity) return "";
  const source =
    activity.runtime === "codex"
      ? "Codex"
      : activity.runtime === "claude-code"
        ? "Claude Code"
        : activity.runtime === "acp"
          ? "ACP"
          : activity.origin === "automation"
            ? t("workAutomation")
            : activity.origin === "desktop"
              ? t("workDesktop")
              : "";
  return [source, activityLabel(activity, t)].filter(Boolean).join(" · ");
}
