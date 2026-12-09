import React from "react";
import { Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import { FocusList } from "./FocusList";
import { FocusStatusLine } from "./FocusStatusLine";
import { focusStatusView, focusTime } from "./focusText";
import { useFocus } from "./useFocus";

/** The workbench's Focus tab: organize recent sessions, see the Focuses, correct them. */
export function FocusPane({ active, now: fixedNow }: { active: boolean; now?: number }) {
  const { t } = useT();
  const focus = useFocus(active);
  const now = fixedNow ?? Date.now();
  const running = focus.organize?.state === "running";
  const lastRunAt = focus.overview?.status.lastRunAt;
  const create = async (title: string) => (await focus.edit({ op: "create", title })) !== null;

  return (
    <div data-focus-pane="true" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-1.5 border-b border-border/50 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {lastRunAt !== undefined && (
            <span className="ml-auto text-[11px] text-muted-foreground">
              {t("focus.organize.lastRun", { time: focusTime(t, lastRunAt, now) })}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-focus-organize="true"
            disabled={running || !focus.available}
            title={t("focus.organize.hint")}
            className={`h-7 gap-1 px-2 text-xs ${lastRunAt === undefined ? "ml-auto" : ""}`}
            onClick={() => void focus.organizeNow()}
          >
            {running ? (
              <Loader2
                size={12}
                aria-hidden="true"
                className="animate-spin motion-reduce:animate-none"
              />
            ) : (
              <Sparkles size={12} aria-hidden="true" />
            )}
            {t(running ? "focus.organize.running" : "focus.organize.button")}
          </Button>
        </div>
        <FocusStatusLine
          view={focusStatusView(t, focus.organize, focus.overview)}
          onAction={() => void focus.organizeNow()}
        />
      </div>
      <div
        data-pet-world-scroll="true"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {!focus.available ? (
          <p className="text-sm text-muted-foreground">{t("focus.load.unavailable")}</p>
        ) : (
          <>
            {focus.error && (
              <p
                role="alert"
                className="flex flex-wrap items-center gap-1.5 text-xs text-status-err"
              >
                {t("focus.load.failed", { error: focus.error })}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-focus-reload="true"
                  className="h-6 px-2 text-xs"
                  onClick={focus.reload}
                >
                  {t("focus.load.retry")}
                </Button>
              </p>
            )}
            {focus.overview ? (
              <FocusList overview={focus.overview} now={now} onCreate={create} />
            ) : (
              !focus.error && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t("focus.load.loading")}
                </p>
              )
            )}
          </>
        )}
      </div>
    </div>
  );
}
