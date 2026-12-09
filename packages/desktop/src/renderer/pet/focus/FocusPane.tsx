import React from "react";
import { Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import type { PetWorkItem } from "../petWorkMap";
import { FocusDays } from "./FocusDays";
import { FocusDetail } from "./FocusDetail";
import { FocusList } from "./FocusList";
import { FocusStatusLine } from "./FocusStatusLine";
import { focusSessionStates, type FocusOpenTarget } from "./focusSessions";
import { focusStatusView, focusTime } from "./focusText";
import { useFocus } from "./useFocus";

const FOCUS_VIEWS = ["items", "days"] as const;

/** The workbench's Focus tab: organize recent sessions, see the Focuses, correct them. */
export function FocusPane({
  active,
  items,
  now: fixedNow,
  onOpen,
}: {
  active: boolean;
  /** The work map: the live state of each record's session. */
  items: readonly PetWorkItem[];
  now?: number;
  onOpen: (target: FocusOpenTarget) => void;
}) {
  const { t } = useT();
  const focus = useFocus(active);
  const now = fixedNow ?? Date.now();
  const running = focus.organize?.state === "running";
  const lastRunAt = focus.overview?.status.lastRunAt;
  const create = async (title: string) =>
    (await focus.edit({ op: "create", title })).status === "saved";
  const [mode, setMode] = React.useState<(typeof FOCUS_VIEWS)[number]>("items");
  /** Undefined: the list. Null: 其他. */
  const [selected, setSelected] = React.useState<string | null | undefined>(undefined);
  const states = React.useMemo(() => focusSessionStates(items), [items]);
  // A Focus merged or deleted meanwhile, here or in another window: back to the list.
  const current =
    typeof selected === "string" &&
    focus.overview &&
    !focus.overview.items.some((item) => item.id === selected)
      ? undefined
      : selected;

  return (
    <div data-focus-pane="true" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-1.5 border-b border-border/50 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label={t("focus.views.label")} className="flex gap-0.5">
            {FOCUS_VIEWS.map((value) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant={mode === value ? "secondary" : "ghost"}
                aria-pressed={mode === value}
                data-focus-view={value}
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setMode(value);
                  setSelected(undefined);
                }}
              >
                {t(`focus.views.${value}`)}
              </Button>
            ))}
          </div>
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
            {focus.overview && mode === "days" ? (
              <FocusDays
                overview={focus.overview}
                version={focus.version}
                now={now}
                states={states}
                edit={focus.edit}
                onShowItem={(item) => {
                  setMode("items");
                  setSelected(item);
                }}
                onOpen={onOpen}
              />
            ) : focus.overview && current !== undefined ? (
              <FocusDetail
                key={current ?? "other"}
                item={current}
                overview={focus.overview}
                version={focus.version}
                now={now}
                states={states}
                edit={focus.edit}
                onBack={() => setSelected(undefined)}
                onShowItem={setSelected}
                onOpen={onOpen}
              />
            ) : focus.overview ? (
              <FocusList
                overview={focus.overview}
                now={now}
                onOpenItem={setSelected}
                onCreate={create}
              />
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
