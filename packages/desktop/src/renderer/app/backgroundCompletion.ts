import { translate } from "../i18n/translate";
import { loadUILanguage } from "../uiLanguage";

const BG_COMPLETION_PREVIEW_CHARS = 160;

function previewLine(text: string, max = BG_COMPLETION_PREVIEW_CHARS): string {
  // Collapse whitespace/newlines so a long multi-line report doesn't render as
  // a tall block, then clip to one short preview.
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Localized toast for a completed background job. */
export function bgCompletionText(event: {
  name?: string;
  description: string;
  status: "completed" | "failed" | "cancelled";
  workKind?: "agent" | "shell" | "video" | "cc";
  command?: string;
  finalText?: string;
  error?: string;
  exitCode?: number;
  signal?: string;
}): string {
  const lang = loadUILanguage();
  // For background shells, `description` is English wakeup text meant for the
  // agent ("Background shell exited (exit 0): yt-dlp …"). Don't surface that raw
  // in the toast — use a localized name + the command as the preview instead.
  const isShell = event.workKind === "shell";
  const who = isShell
    ? translate(lang, "misc.bgTask.shellName")
    : (event.name ?? translate(lang, "misc.bgTask.defaultName"));
  const completedPreview = isShell
    ? previewLine(event.command ?? event.description)
    : previewLine(event.finalText ?? event.description);
  const shellExitReason = event.signal
    ? translate(lang, "misc.bgTask.signal", { signal: event.signal })
    : Number.isInteger(event.exitCode) && event.exitCode !== 0
      ? translate(lang, "misc.bgTask.exitCode", { code: event.exitCode! })
      : event.error;
  const failedPreview = isShell
    ? [previewLine(event.command ?? event.description, 100), previewLine(shellExitReason ?? "", 80)]
        .filter(Boolean)
        .join(" · ")
    : previewLine(event.error ?? event.description);
  if (event.status === "completed") {
    return translate(lang, "misc.bgTask.completed", {
      name: who,
      preview: completedPreview,
    });
  }
  if (event.status === "cancelled") {
    return translate(lang, "misc.bgTask.cancelled", {
      name: who,
      preview: failedPreview,
    });
  }
  return translate(
    lang,
    isShell && event.signal ? "misc.bgTask.terminated" : "misc.bgTask.failed",
    {
      name: who,
      preview: failedPreview,
    },
  );
}
