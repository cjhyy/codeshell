import React from "react";
import ReactMarkdown from "react-markdown";
import { CalendarRange, Copy, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { useToast } from "../../ui/ToastProvider";
import type { FocusWeekView } from "../../../shared/focus-log";
import {
  focusWeekStart,
  type FocusWeekChoice,
  type FocusWeekStatus,
} from "../../../shared/focus-week";
import {
  focusErrorText,
  focusTime,
  focusWeekFailureText,
  focusWeekMarkdown,
  focusWeekRange,
} from "./focusText";
import { FocusReadFailed } from "./FocusStatusLine";

/**
 * What a stored report may render as: its summary, the sections' headings
 * and their paragraphs or lists. Code escaped every word in it; anything else
 * (a link, an image, HTML) shows as its text, never as itself.
 */
const WEEK_ELEMENTS = ["p", "h3", "ul", "li"];
const WEEK_COMPONENTS = {
  h3: ({ children }: { children?: React.ReactNode }) => (
    <h4 className="pt-1 text-[11px] font-medium text-muted-foreground">{children}</h4>
  ),
  p: ({ children }: { children?: React.ReactNode }) => (
    <p className="text-[13px] leading-5">{children}</p>
  ),
  ul: ({ children }: { children?: React.ReactNode }) => (
    <ul className="list-disc pl-4 text-[13px] leading-5">{children}</ul>
  ),
};

/** Which choice reaches `monday` now, if one does. */
function choiceFor(monday: string, now: number): FocusWeekChoice | undefined {
  if (monday === focusWeekStart(now, "this")) return "this";
  if (monday === focusWeekStart(now, "last")) return "last";
  return undefined;
}

/**
 * The week report's status and the newest report, read again each time
 * `version` moves and on `retry`. The newer read wins.
 */
export function useFocusWeek(version: number) {
  const { t } = useT();
  const toast = useToast();
  const [state, setState] = React.useState<{
    status: FocusWeekStatus | null;
    view: FocusWeekView | null;
    /** Why the last read failed, in the call's own words, for debugging; never shown. */
    error: string | null;
  }>({ status: null, view: null, error: null });
  const sequence = React.useRef(0);
  const api = window.codeshell?.taskInbox;
  const available = Boolean(api?.focusWeek && api.focusRead);

  const load = React.useCallback(() => {
    const inbox = window.codeshell?.taskInbox;
    if (!inbox?.focusWeek || !inbox.focusRead) return;
    const id = ++sequence.current;
    Promise.all([inbox.focusWeek("status"), inbox.focusRead({ view: "week" })]).then(
      ([status, view]) => {
        if (id === sequence.current) setState({ status, view, error: null });
      },
      (cause: unknown) => {
        if (id === sequence.current)
          setState((current) => ({ ...current, error: focusErrorText(cause) }));
      },
    );
  }, []);

  React.useEffect(() => {
    load();
    return () => {
      sequence.current += 1;
    };
  }, [version, load]);

  const start = React.useCallback(
    async (week: FocusWeekChoice) => {
      const inbox = window.codeshell?.taskInbox;
      if (!inbox?.focusWeek) return;
      try {
        const status = await inbox.focusWeek({ action: "start", week });
        setState((current) => ({ ...current, status }));
        // A read that started before the report would show it idle; reading again
        // replaces that read without losing the report it was bringing.
        load();
      } catch {
        // What the call threw is the Host's own English: the window says it in its language.
        toast({ message: t("focus.week.startFailed"), variant: "error" });
      }
    },
    [load, t, toast],
  );

  return { available, ...state, start, retry: load };
}

/** 「生成周报」 at the top right of 日报, and the newest week report under it. */
export function FocusWeek({ version, now }: { version: number; now: number }) {
  const { t } = useT();
  const toast = useToast();
  const week = useFocusWeek(version);
  const [choosing, setChoosing] = React.useState(false);
  const choicesId = React.useId();
  if (!week.available) return null;
  const running = week.status?.state === "running" ? week.status : undefined;
  // A report running, from here or another window, closes the choice.
  const open = choosing && !running;
  const last = week.status?.last;
  const report = week.view?.report;
  const start = (choice: FocusWeekChoice) => {
    setChoosing(false);
    void week.start(choice);
  };
  const again = report ? choiceFor(report.week, now) : undefined;
  const retry = last?.status === "failed" ? choiceFor(last.week, now) : undefined;

  return (
    <section data-focus-week="true" className="space-y-1.5">
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-focus-week-generate="true"
          aria-expanded={open}
          aria-controls={open ? choicesId : undefined}
          disabled={running !== undefined}
          title={t("focus.week.hint")}
          className="h-7 gap-1 px-2 text-xs"
          onClick={() => setChoosing((value) => !value)}
        >
          <CalendarRange size={12} aria-hidden="true" />
          {t("focus.week.generate")}
        </Button>
      </div>
      {open && (
        <div
          id={choicesId}
          role="group"
          aria-label={t("focus.week.choose")}
          className="flex flex-wrap justify-end gap-1"
        >
          {(["this", "last"] as const).map((choice) => (
            <Button
              key={choice}
              type="button"
              size="sm"
              variant="ghost"
              data-focus-week-choice={choice}
              className="h-6 px-2 text-xs"
              onClick={() => start(choice)}
            >
              {t(`focus.week.${choice}`, {
                range: focusWeekRange(focusWeekStart(now, choice), now),
              })}
            </Button>
          ))}
        </div>
      )}
      {week.error && (
        <FocusReadFailed text={t("focus.week.loadFailed")} read="week" onRetry={week.retry} />
      )}
      {running ? (
        <p
          role="status"
          data-focus-week-status="running"
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Loader2
            size={12}
            aria-hidden="true"
            className="animate-spin motion-reduce:animate-none"
          />
          {t("focus.week.running", { range: focusWeekRange(running.week, now) })}
        </p>
      ) : last?.status === "failed" ? (
        <p
          role="status"
          data-focus-week-status="failed"
          className="flex flex-wrap items-center gap-1.5 text-xs text-status-err"
        >
          {focusWeekFailureText(t, last)}
          {retry && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-week-retry="true"
              className="h-6 px-2 text-xs"
              onClick={() => start(retry)}
            >
              {t("focus.week.retry")}
            </Button>
          )}
        </p>
      ) : last?.status === "empty" ? (
        <p role="status" data-focus-week-status="empty" className="text-xs text-muted-foreground">
          {t("focus.week.empty", { range: focusWeekRange(last.week, now) })}
        </p>
      ) : null}
      {report && (
        <article
          data-focus-week-report={report.week}
          className="space-y-1 rounded-md border border-border/60 px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center gap-1">
            <h3 className="min-w-0 flex-1 text-xs font-medium">
              {t("focus.week.title", { range: focusWeekRange(report.week, now) })}
              <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                {t("focus.week.generatedAt", { time: focusTime(t, report.at, now) })}
              </span>
            </h3>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-week-copy={report.week}
              aria-label={t("focus.week.copyAria", { range: focusWeekRange(report.week, now) })}
              className="h-6 gap-1 px-1.5 text-[11px]"
              onClick={async () => {
                const range = focusWeekRange(report.week, now);
                if (await copyText(focusWeekMarkdown(t, report)))
                  toast({ message: t("focus.week.copied", { range }) });
                else toast({ message: t("focus.days.copyFailed"), variant: "error" });
              }}
            >
              <Copy size={11} aria-hidden="true" />
              {t("focus.week.copy")}
            </Button>
            {again && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-focus-week-again={report.week}
                disabled={running !== undefined}
                className="h-6 gap-1 px-1.5 text-[11px]"
                onClick={() => start(again)}
              >
                <RefreshCw size={11} aria-hidden="true" />
                {t("focus.week.regenerate")}
              </Button>
            )}
          </div>
          <div
            data-focus-week-text="true"
            className="space-y-1.5 break-words [overflow-wrap:anywhere]"
          >
            <ReactMarkdown
              allowedElements={WEEK_ELEMENTS}
              unwrapDisallowed
              skipHtml
              components={WEEK_COMPONENTS}
            >
              {report.text}
            </ReactMarkdown>
          </div>
        </article>
      )}
    </section>
  );
}
