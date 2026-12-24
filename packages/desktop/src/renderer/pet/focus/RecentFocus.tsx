import React from "react";
import { Loader2, MoreHorizontal, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import { useToast } from "../../ui/ToastProvider";
import { FOCUS_SESSION, focusDay, type FocusItemSummary } from "@cjhyy/code-shell-pet/browser";
import { FocusPicker } from "./FocusPicker";
import { FocusReadFailed, FocusStatusLine } from "./FocusStatusLine";
import { focusStatusView } from "./focusText";
import { useFocusView, type FocusData } from "./useFocus";

/** 「最近会话」's 整理: the same run as the Focus tab's button. */
export function RecentFocusOrganize({ focus }: { focus: FocusData }) {
  const { t } = useT();
  const running = focus.organize?.state === "running";
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-pet-recent-organize="true"
      disabled={running || !focus.available}
      title={t("focus.organize.hint")}
      className="h-7 gap-1 px-2 text-xs"
      onClick={() => void focus.organizeNow()}
    >
      {running ? (
        <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
      ) : (
        <Sparkles size={12} aria-hidden="true" />
      )}
      {t(running ? "focus.organize.running" : "focus.organize.button")}
    </Button>
  );
}

/** The run's line (去看 after one that filed sessions) and today's summary when there is one. */
export function RecentFocusResult({
  focus,
  now,
  onShowFocus,
}: {
  focus: FocusData;
  now: number;
  onShowFocus?: () => void;
}) {
  const { t } = useT();
  const { view } = useFocusView({ view: "days", limit: 1 }, focus.version);
  const status = focusStatusView(t, focus.organize, focus.overview);
  const latest = view?.days[0];
  const today = latest?.day === focusDay(now) ? latest.text : undefined;
  const filed = focus.organize?.state === "idle" && focus.organize.last?.status === "done";
  // Without the overview every row's Focus menu is gone: say why, and offer to read again.
  if (focus.error && !focus.overview)
    return (
      <FocusReadFailed
        text={t("focus.recent.loadFailed")}
        read="recent"
        quiet
        onRetry={focus.reload}
      />
    );
  if (!status && !today) return null;
  return (
    <section
      data-pet-recent-focus="true"
      className="space-y-1 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5"
    >
      <FocusStatusLine view={status} onAction={() => void focus.organizeNow()}>
        {filed && onShowFocus && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-pet-recent-show-focus="true"
            className="h-6 px-2 text-xs"
            onClick={onShowFocus}
          >
            {t("focus.recent.show")}
          </Button>
        )}
      </FocusStatusLine>
      {today && (
        <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">
          {t("focus.recent.today", { text: today })}
        </p>
      )}
    </section>
  );
}

/**
 * A recent session's Focus menu: 加入 Focus… pins the session to a Focus;
 * a left-out session shows 不计入 and offers only to count it again. The pieces sit in the
 * row's wrapping flex line; the open menu takes a line of its own.
 */
export function RecentFocusMenu({ focus, session }: { focus: FocusData; session: string }) {
  const { t } = useT();
  const toast = useToast();
  const [open, setOpen] = React.useState<"menu" | "pick" | null>(null);
  const overview = focus.overview;
  if (!overview || !FOCUS_SESSION.test(session)) return null;
  const ignored = overview.ignored.includes(session);
  const add = async (item: FocusItemSummary) => {
    setOpen(null);
    if ((await focus.edit({ op: "move", session, item: item.id })).status === "saved")
      toast({ message: t("focus.recent.added", { title: item.title }) });
  };
  const unignore = async () => {
    setOpen(null);
    if ((await focus.edit({ op: "unignore", session })).status === "saved")
      toast({ message: t("focus.recent.unignored") });
  };
  return (
    <>
      {ignored && (
        <span
          data-pet-recent-ignored={session}
          className="mt-0.5 shrink-0 rounded-md border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
        >
          {t("focus.recent.ignoredBadge")}
        </span>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-pet-recent-focus-menu={session}
        aria-label={t("focus.recent.menu")}
        aria-expanded={open !== null}
        className="h-6 w-6 shrink-0 p-0 opacity-60 group-hover:opacity-100"
        onClick={() => setOpen((value) => (value ? null : "menu"))}
      >
        <MoreHorizontal size={12} aria-hidden="true" />
      </Button>
      {open === "menu" && (
        <div className="flex basis-full flex-wrap gap-1 pl-10">
          {/* A left-out session is never read, so a pin would file nothing: count it in first. */}
          {!ignored && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-pet-recent-focus-action="add"
              className="h-6 px-2 text-xs"
              onClick={() => setOpen("pick")}
            >
              {t("focus.recent.add")}
            </Button>
          )}
          {ignored && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-pet-recent-focus-action="unignore"
              className="h-6 px-2 text-xs"
              onClick={() => void unignore()}
            >
              {t("focus.recent.unignore")}
            </Button>
          )}
        </div>
      )}
      {open === "pick" && (
        <div className="basis-full pl-10">
          <FocusPicker
            items={overview.items}
            onPick={(item) => void add(item)}
            onCancel={() => setOpen(null)}
          />
        </div>
      )}
    </>
  );
}
