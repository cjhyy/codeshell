import React from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { useToast } from "../../ui/ToastProvider";
import { focusRecordKey, type FocusOverview } from "@cjhyy/code-shell-pet/browser";
import type { PetWorkState } from "../petWorkMap";
import { FocusOlder, useFocusPages } from "./FocusOlder";
import { FocusRecordRow } from "./FocusRecordRow";
import type { FocusOpenTarget } from "./focusSessions";
import { FocusReadFailed } from "./FocusStatusLine";
import { focusDayGroups, focusDayMarkdown, focusDayTitle } from "./focusText";
import { FocusWeek } from "./FocusWeek";
import { useFocusView, type FocusData } from "./useFocus";

/**
 * 日报: 「生成周报」 and the newest week report on top, then the newest day
 * first, its summary, then what each Focus did that day; 其他 last.
 */
export function FocusDays({
  overview,
  version,
  now,
  states,
  edit,
  onShowItem,
  onOpen,
}: {
  overview: FocusOverview;
  version: number;
  now: number;
  states: ReadonlyMap<string, PetWorkState>;
  edit: FocusData["edit"];
  /** A Focus's name opens it; null opens 其他. */
  onShowItem: (item: string | null) => void;
  onOpen: (target: FocusOpenTarget) => void;
}) {
  const { t } = useT();
  const toast = useToast();
  const pages = useFocusPages();
  const { view, error, retry } = useFocusView({ view: "days", limit: pages.limit }, version);
  const titles = React.useMemo(
    () => new Map(overview.items.map((item) => [item.id, item.title])),
    [overview.items],
  );

  return (
    <div data-focus-days="true" className="space-y-3">
      <FocusWeek version={version} now={now} />
      {error && <FocusReadFailed text={t("focus.days.loadFailed")} read="days" onRetry={retry} />}
      {!view && !error && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("focus.load.loading")}
        </p>
      )}
      {view && view.days.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("focus.days.empty")}</p>
      )}
      {view?.days.map((day) => {
        const title = focusDayTitle(t, day.day, now);
        return (
          <section
            key={day.day}
            data-focus-day={day.day}
            className="space-y-1.5 border-b border-border/50 pb-2"
          >
            <div className="flex items-center gap-1">
              <h3 className="min-w-0 flex-1 text-xs font-medium">{title}</h3>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-focus-day-copy={day.day}
                aria-label={t("focus.days.copyAria", { day: title })}
                className="h-6 gap-1 px-1.5 text-[11px]"
                onClick={async () => {
                  if (await copyText(focusDayMarkdown(t, day, titles)))
                    toast({ message: t("focus.days.copied", { day: title }) });
                  else toast({ message: t("focus.days.copyFailed"), variant: "error" });
                }}
              >
                <Copy size={11} aria-hidden="true" />
                {t("focus.days.copy")}
              </Button>
            </div>
            {day.text && <p className="text-[13px] leading-5">{day.text}</p>}
            {focusDayGroups(t, day.records, titles).map((group) => (
              <div key={group.item ?? "other"}>
                <button
                  type="button"
                  data-focus-day-item={group.item ?? "other"}
                  className="text-[11px] font-medium text-muted-foreground hover:underline"
                  onClick={() => onShowItem(group.item)}
                >
                  {group.title}
                </button>
                <ul>
                  {group.records.map((record) => (
                    <FocusRecordRow
                      key={focusRecordKey(record.session, record.day)}
                      record={record}
                      state={states.get(record.session)}
                      items={overview.items}
                      edit={edit}
                      onOpen={onOpen}
                      menu={false}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </section>
        );
      })}
      <FocusOlder more={view?.more} limit={pages.limit} onOlder={pages.older} />
    </div>
  );
}
