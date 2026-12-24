import React from "react";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import {
  FOCUS_LIMITS,
  focusDay,
  type FocusItemSummary,
  type FocusOverview,
} from "@cjhyy/code-shell-pet/browser";
import { focusRelativeDay } from "./focusText";

/** Open Focuses by latest activity, then 其他; the ended ones folded away; and a way to add one. */
export function FocusList({
  overview,
  now,
  onOpenItem,
  onCreate,
  onSetUpAuto,
}: {
  overview: FocusOverview;
  now: number;
  /** Null opens 其他. Without it the rows cannot be opened. */
  onOpenItem?: (item: string | null) => void;
  /** Resolves true once saved. */
  onCreate: (title: string) => Promise<boolean>;
  /** Before the first organize: where organizing every day is switched on. */
  onSetUpAuto?: () => void;
}) {
  const { t } = useT();
  const [showClosed, setShowClosed] = React.useState(false);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const open = overview.items.filter((item) => !item.closed);
  const closed = overview.items.filter((item) => item.closed);
  const meta = (lastAt: number, sessions: number) => {
    const day = focusRelativeDay(t, focusDay(lastAt), now);
    return sessions > 0
      ? t("focus.list.meta", { day, count: sessions })
      : t("focus.list.metaEmpty", { day });
  };
  const row = (item: FocusItemSummary) => (
    <FocusListRow
      key={item.id}
      id={item.id}
      title={item.title}
      meta={meta(item.lastAt, item.sessions)}
      last={item.last}
      onOpen={onOpenItem && (() => onOpenItem(item.id))}
    />
  );
  const create = async () => {
    const title = (draft ?? "").trim();
    if (!title || saving) return;
    setSaving(true);
    try {
      if (await onCreate(title)) setDraft(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-focus-list="true" className="space-y-3">
      {overview.items.length === 0 && overview.other.sessions === 0 && (
        <div className="space-y-1.5">
          <p className="px-1 text-sm text-muted-foreground">
            {t(overview.status.lastRunAt === undefined ? "focus.list.empty" : "focus.list.none")}
          </p>
          {overview.status.lastRunAt === undefined && onSetUpAuto && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-focus-set-up-auto="true"
              className="h-7 px-2 text-xs"
              onClick={onSetUpAuto}
            >
              {t("focus.auto.setUp")}
            </Button>
          )}
        </div>
      )}
      {(open.length > 0 || overview.other.sessions > 0) && (
        <ul className="divide-y divide-border/40">
          {open.map(row)}
          {overview.other.sessions > 0 && (
            <FocusListRow
              id={null}
              title={t("focus.list.other")}
              meta={meta(overview.other.lastAt, overview.other.sessions)}
              onOpen={onOpenItem && (() => onOpenItem(null))}
            />
          )}
        </ul>
      )}
      {closed.length > 0 && (
        <section>
          <button
            type="button"
            data-focus-closed-toggle="true"
            aria-expanded={showClosed}
            className="flex items-center gap-1 px-1 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowClosed((value) => !value)}
          >
            {showClosed ? (
              <ChevronDown size={12} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} aria-hidden="true" />
            )}
            {t("focus.list.closed", { count: closed.length })}
          </button>
          {showClosed && <ul className="mt-1 divide-y divide-border/40">{closed.map(row)}</ul>}
        </section>
      )}
      {draft === null ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-focus-create="true"
          className="h-7 gap-1 px-2 text-xs"
          onClick={() => setDraft("")}
        >
          <Plus size={12} aria-hidden="true" />
          {t("focus.list.create")}
        </Button>
      ) : (
        <div className="flex items-center gap-1.5">
          <input
            value={draft}
            autoFocus
            maxLength={FOCUS_LIMITS.title}
            aria-label={t("focus.list.createLabel")}
            placeholder={t("focus.list.createLabel")}
            data-focus-create-input="true"
            className="min-w-0 flex-1 rounded-md border border-border/60 bg-transparent px-2 py-1 text-xs outline-none"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter or Escape that ends an IME composition belongs to the IME.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") void create();
              if (event.key === "Escape") setDraft(null);
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-focus-create-save="true"
            disabled={!draft.trim() || saving}
            className="h-7 px-2 text-xs"
            onClick={() => void create()}
          >
            {t("focus.list.createSave")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-create-cancel="true"
            className="h-7 px-2 text-xs"
            onClick={() => setDraft(null)}
          >
            {t("focus.common.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
}

function FocusListRow({
  id,
  title,
  meta,
  last,
  onOpen,
}: {
  /** Null: 其他. */
  id: string | null;
  title: string;
  meta: string;
  last?: FocusItemSummary["last"];
  onOpen?: () => void;
}) {
  const { t } = useT();
  return (
    <li>
      <button
        type="button"
        data-focus-item={id ?? "other"}
        disabled={!onOpen}
        className="w-full rounded-lg px-1 py-2 text-left hover:bg-accent/40 disabled:cursor-default disabled:hover:bg-transparent"
        onClick={onOpen}
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span title={title} className="min-w-0 flex-1 truncate text-[13px] font-medium">
            {title}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">{meta}</span>
        </span>
        {last && (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium">
              {t(`pet.recent.badge.${last.source}`)}
            </span>
            <span title={last.text} className="min-w-0 truncate">
              {last.text}
            </span>
          </span>
        )}
      </button>
    </li>
  );
}
