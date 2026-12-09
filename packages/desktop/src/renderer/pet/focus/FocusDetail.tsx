import React from "react";
import { ChevronLeft, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import {
  FOCUS_LIMITS,
  focusRecordKey,
  type FocusEditInput,
  type FocusItemSummary,
  type FocusOverview,
} from "../../../shared/focus-log";
import type { PetWorkState } from "../petWorkMap";
import { FocusOlder, useFocusPages } from "./FocusOlder";
import { FocusPicker } from "./FocusPicker";
import { FocusRecordRow } from "./FocusRecordRow";
import type { FocusOpenTarget } from "./focusSessions";
import { FocusReadFailed } from "./FocusStatusLine";
import { focusDayTitle } from "./focusText";
import { useFocusView, type FocusData, type FocusEditOutcome } from "./useFocus";

/** Text the owner is editing, and the version of the Focus they started from. */
interface Draft {
  text: string;
  revision: number;
}

/** One Focus, or 其他: its note, its days and their records, and every correction. */
export function FocusDetail({
  item,
  overview,
  version,
  now,
  states,
  edit,
  onBack,
  onShowItem,
  onOpen,
}: {
  /** Null: 其他. */
  item: string | null;
  overview: FocusOverview;
  version: number;
  now: number;
  states: ReadonlyMap<string, PetWorkState>;
  edit: FocusData["edit"];
  onBack: () => void;
  onShowItem: (item: string) => void;
  onOpen: (target: FocusOpenTarget) => void;
}) {
  const { t } = useT();
  const pages = useFocusPages();
  const { view, error, retry } = useFocusView({ view: "item", item, limit: pages.limit }, version);
  const [panel, setPanel] = React.useState<"rename" | "more" | "merge" | "delete" | null>(null);
  const [title, setTitle] = React.useState<Draft>({ text: "", revision: 0 });
  /** Null: the stored note is shown. */
  const [note, setNote] = React.useState<Draft | null>(null);
  const [into, setInto] = React.useState<FocusItemSummary | null>(null);
  /** A change is on its way: its buttons wait, so a second click cannot send it again. */
  const [saving, setSaving] = React.useState(false);
  const summary =
    item === null ? null : (overview.items.find((entry) => entry.id === item) ?? null);
  /** Undefined: not sent, another change is still on its way. */
  const save = async (input: FocusEditInput): Promise<FocusEditOutcome | undefined> => {
    if (saving) return undefined;
    setSaving(true);
    try {
      const outcome = await edit(input);
      // Saved, or the Focus had moved on and its newer version is shown: the panel is done.
      if (outcome.status !== "failed") setPanel(null);
      return outcome;
    } finally {
      setSaving(false);
    }
  };
  const rename = () => {
    if (!summary || !title.text.trim()) return;
    void save({
      op: "rename",
      item: summary.id,
      expectedRevision: title.revision,
      title: title.text.trim(),
    });
  };

  return (
    <div data-focus-detail={item ?? "other"} className="space-y-3">
      <div className="flex items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-focus-back="true"
          className="h-7 gap-0.5 px-1.5 text-xs"
          onClick={onBack}
        >
          <ChevronLeft size={13} aria-hidden="true" />
          {t("focus.detail.back")}
        </Button>
        {/* The one place a whole name is shown: a long one wraps instead of being cut. */}
        <h3
          data-focus-detail-title="true"
          className="min-w-0 flex-1 break-words text-sm font-medium [overflow-wrap:anywhere]"
        >
          {summary?.title ?? t("focus.list.other")}
        </h3>
        {summary && (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-detail-action="rename"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setTitle({ text: summary.title, revision: summary.revision });
                setPanel("rename");
              }}
            >
              {t("focus.detail.rename")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-detail-action={summary.closed ? "reopen" : "close"}
              disabled={saving}
              className="h-7 px-2 text-xs"
              onClick={() =>
                void save({
                  op: summary.closed ? "reopen" : "close",
                  item: summary.id,
                  expectedRevision: summary.revision,
                })
              }
            >
              {t(summary.closed ? "focus.detail.reopen" : "focus.detail.close")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-detail-action="more"
              aria-label={t("focus.detail.more")}
              aria-expanded={panel === "more"}
              className="h-7 w-7 p-0"
              onClick={() => setPanel((value) => (value === "more" ? null : "more"))}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
      {summary?.closed && (
        <p className="text-[11px] text-muted-foreground">
          {`${t("focus.detail.closedBadge")} · ${t("focus.detail.closedHint")}`}
        </p>
      )}
      {summary && panel === "rename" && (
        <div className="flex items-center gap-1.5">
          <input
            value={title.text}
            autoFocus
            maxLength={FOCUS_LIMITS.title}
            aria-label={t("focus.detail.renameLabel")}
            data-focus-rename-input="true"
            readOnly={saving}
            className="min-w-0 flex-1 rounded-md border border-border/60 bg-transparent px-2 py-1 text-xs outline-none"
            onChange={(event) => {
              const text = event.target.value;
              setTitle((draft) => ({ ...draft, text }));
            }}
            onKeyDown={(event) => {
              // Enter or Escape that ends an IME composition belongs to the IME.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") rename();
              if (event.key === "Escape") setPanel(null);
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-focus-rename-save="true"
            disabled={saving || !title.text.trim()}
            className="h-7 px-2 text-xs"
            onClick={rename}
          >
            {t("focus.common.save")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => setPanel(null)}
          >
            {t("focus.common.cancel")}
          </Button>
        </div>
      )}
      {summary && panel === "more" && (
        <div className="flex flex-wrap gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-detail-action="merge"
            className="h-6 px-2 text-xs"
            onClick={() => {
              setInto(null);
              setPanel("merge");
            }}
          >
            {t("focus.detail.merge")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-detail-action="delete"
            className="h-6 px-2 text-xs text-status-err"
            onClick={() => setPanel("delete")}
          >
            {t("focus.detail.delete")}
          </Button>
        </div>
      )}
      {summary && panel === "merge" && !into && (
        <FocusPicker
          items={overview.items}
          exclude={summary.id}
          onPick={setInto}
          onCancel={() => setPanel(null)}
        />
      )}
      {summary && panel === "merge" && into && (
        <div data-focus-confirm="merge" className="space-y-1 text-xs">
          <p>{t("focus.detail.mergeConfirm", { from: summary.title, into: into.title })}</p>
          <div className="flex gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-focus-confirm-yes="merge"
              disabled={saving}
              className="h-6 px-2 text-xs"
              onClick={async () => {
                const merged = await save({
                  op: "merge",
                  item: summary.id,
                  expectedRevision: summary.revision,
                  into: into.id,
                });
                if (merged?.status === "saved") onShowItem(into.id);
              }}
            >
              {t("focus.detail.mergeAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-confirm-no="merge"
              className="h-6 px-2 text-xs"
              onClick={() => setPanel(null)}
            >
              {t("focus.common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {summary && panel === "delete" && (
        <div data-focus-confirm="delete" className="space-y-1 text-xs">
          <p>{t("focus.detail.deleteConfirm", { title: summary.title })}</p>
          <div className="flex gap-1">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-focus-confirm-yes="delete"
              disabled={saving}
              className="h-6 px-2 text-xs"
              onClick={async () => {
                const deleted = await save({
                  op: "delete",
                  item: summary.id,
                  expectedRevision: summary.revision,
                });
                if (deleted?.status === "saved") onBack();
              }}
            >
              {t("focus.detail.delete")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-confirm-no="delete"
              className="h-6 px-2 text-xs"
              onClick={() => setPanel(null)}
            >
              {t("focus.common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {summary && (
        <section className="space-y-1">
          <p className="text-[11px] text-muted-foreground">{t("focus.detail.note")}</p>
          <textarea
            value={note?.text ?? summary.note}
            rows={3}
            maxLength={FOCUS_LIMITS.note}
            aria-label={t("focus.detail.note")}
            placeholder={t("focus.detail.notePlaceholder")}
            data-focus-note="true"
            // What is typed while the note is on its way would be lost when it lands.
            readOnly={saving}
            className="w-full resize-y rounded-md border border-border/60 bg-transparent px-2 py-1 text-xs outline-none"
            onChange={(event) => {
              const text = event.target.value;
              // The version the owner started writing from, kept while they write.
              setNote((draft) => ({ text, revision: draft?.revision ?? summary.revision }));
            }}
          />
          {/* The log keeps a note without its outer spaces: only a real change is offered. */}
          {note !== null && note.text.trim() !== summary.note && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-focus-note-save="true"
              disabled={saving}
              className="h-6 px-2 text-xs"
              onClick={async () => {
                const saved = await save({
                  op: "note",
                  item: summary.id,
                  expectedRevision: note.revision,
                  note: note.text,
                });
                // The stored note, or the newer one that met it, takes the draft's place.
                if (saved && saved.status !== "failed") setNote(null);
              }}
            >
              {t("focus.detail.noteSave")}
            </Button>
          )}
        </section>
      )}
      {error && (
        <FocusReadFailed
          text={t("focus.detail.loadFailed", { error })}
          read="item"
          onRetry={retry}
        />
      )}
      {!view && !error && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("focus.load.loading")}
        </p>
      )}
      {view && view.days.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("focus.detail.empty")}</p>
      )}
      {view?.days.map((day) => (
        <section key={day.day} data-focus-day={day.day} className="border-t border-border/50 pt-2">
          <h4 className="text-[11px] font-medium text-muted-foreground">
            {focusDayTitle(t, day.day, now)}
          </h4>
          <ul>
            {day.records.map((record) => (
              <FocusRecordRow
                key={focusRecordKey(record.session, record.day)}
                record={record}
                state={states.get(record.session)}
                items={overview.items}
                edit={edit}
                onOpen={onOpen}
              />
            ))}
          </ul>
        </section>
      ))}
      <FocusOlder more={view?.more} limit={pages.limit} onOlder={pages.older} />
    </div>
  );
}
