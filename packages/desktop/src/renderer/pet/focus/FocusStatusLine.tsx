import React from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import type { FocusStatusView } from "./focusText";

/**
 * A read that failed and its 重试. `read`: which read, so each view keeps its own button.
 * `quiet`: a hint beside other work, not an error of the view itself.
 */
export function FocusReadFailed({
  text,
  read,
  quiet,
  onRetry,
}: {
  text: string;
  read: "overview" | "item" | "days" | "recent" | "week";
  quiet?: boolean;
  onRetry: () => void;
}) {
  const { t } = useT();
  return (
    <p
      role={quiet ? "status" : "alert"}
      className={`flex flex-wrap items-center gap-1.5 text-xs ${quiet ? "text-muted-foreground" : "text-status-err"}`}
    >
      {text}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-focus-reload={read}
        className="h-6 px-2 text-xs"
        onClick={onRetry}
      >
        {t("focus.load.retry")}
      </Button>
    </p>
  );
}

/** The line under a Focus header: the current or last run, and its one action. */
export function FocusStatusLine({
  view,
  onAction,
  children,
}: {
  view: FocusStatusView | null;
  onAction: () => void;
  /** More buttons after the action, e.g. 去看 in 最近会话. */
  children?: React.ReactNode;
}) {
  const { t } = useT();
  if (!view) return null;
  return (
    <div
      role="status"
      data-focus-status={view.running ? "running" : view.tone}
      className="space-y-0.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {view.running && (
          <Loader2
            size={12}
            aria-hidden="true"
            className="animate-spin text-muted-foreground motion-reduce:animate-none"
          />
        )}
        <span
          className={`min-w-0 break-words ${view.tone === "error" ? "text-status-err" : "text-muted-foreground"}`}
        >
          {view.text}
        </span>
        {view.action && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-status-action={view.action}
            className="h-6 px-2 text-xs"
            onClick={onAction}
          >
            {t(view.action === "retry" ? "focus.status.retry" : "focus.status.continue")}
          </Button>
        )}
        {children}
      </div>
      {view.notes.map((note) => (
        <p key={note} className="text-[11px] text-status-warn">
          {note}
        </p>
      ))}
    </div>
  );
}
