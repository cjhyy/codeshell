import React from "react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import type { FocusItemSummary } from "@cjhyy/code-shell-pet/browser";

/** Choose an open Focus in place: the narrow pane has no room for a pop-up menu. */
export function FocusPicker({
  items,
  exclude,
  onPick,
  onCancel,
}: {
  items: readonly FocusItemSummary[];
  /** Not offered: the Focus the thing already belongs to. */
  exclude?: string | null;
  onPick: (item: FocusItemSummary) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  // An ended Focus takes nothing new; the log would refuse it.
  const choices = items.filter((item) => !item.closed && item.id !== exclude);
  return (
    <div
      role="group"
      aria-label={t("focus.picker.label")}
      data-focus-picker="true"
      className="mt-1 rounded-lg border border-border/60 p-1.5"
    >
      <p className="px-1 pb-1 text-[11px] text-muted-foreground">{t("focus.picker.label")}</p>
      {choices.length === 0 ? (
        <p className="px-1 py-1 text-xs text-muted-foreground">{t("focus.picker.empty")}</p>
      ) : (
        <ul className="max-h-48 overflow-y-auto">
          {choices.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                data-focus-pick={item.id}
                title={item.title}
                className="w-full truncate rounded-md px-2 py-1 text-left text-xs hover:bg-accent/50"
                onClick={() => onPick(item)}
              >
                {item.title}
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-focus-picker-cancel="true"
        className="mt-1 h-6 px-2 text-xs"
        onClick={onCancel}
      >
        {t("focus.common.cancel")}
      </Button>
    </div>
  );
}
