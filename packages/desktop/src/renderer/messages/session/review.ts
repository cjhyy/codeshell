import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";

export function reviewSessionChange(item: SessionItemOf<"fileChange">, path: string) {
  const diff = item.files?.find((file) => file.path === path)?.diff;
  const capture =
    item.scope === "turn" && diff && !diff.truncated
      ? {
          diff: diff.text,
          capture: {
            cwd: item.cwd,
            complete: item.complete,
            capturedAt: item.capturedAt,
            captureSource: item.captureSource,
          },
        }
      : {};
  window.dispatchEvent(
    new CustomEvent("codeshell:review-files", {
      detail: { files: [path], ...capture },
    }),
  );
}
