import React from "react";
import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";
import { useToast } from "../../ui/ToastProvider";
import {
  focusRecordKey,
  type FocusEditInput,
  type FocusItemSummary,
  type FocusRecordView,
} from "@cjhyy/code-shell-pet/browser";
import type { PetWorkState } from "../petWorkMap";
import { FocusPicker } from "./FocusPicker";
import { focusOpenTarget, type FocusOpenTarget } from "./focusSessions";
import type { FocusData } from "./useFocus";

/** One record: what a session did on a day. Opens the session; its menu corrects where it belongs. */
export function FocusRecordRow({
  record,
  state,
  items,
  edit,
  onOpen,
  menu = true,
}: {
  record: FocusRecordView;
  /** The session's live state in the work map, when it is there. */
  state?: PetWorkState;
  /** The overview's Focuses, for 移到别的 Focus…. */
  items: readonly FocusItemSummary[];
  edit: FocusData["edit"];
  onOpen: (target: FocusOpenTarget) => void;
  /** Day reports show the rows without their menu. */
  menu?: boolean;
}) {
  const { t } = useT();
  const toast = useToast();
  const [panel, setPanel] = React.useState<"menu" | "move" | "drop" | null>(null);
  const key = focusRecordKey(record.session, record.day);
  const target = focusOpenTarget(record);
  const status = state ? ` · ${t(`pet.work.state.${state}`)}` : "";
  const run = async (input: FocusEditInput, done?: string) => {
    setPanel(null);
    if ((await edit(input)).status === "saved" && done) toast({ message: done });
  };
  const text = (
    <>
      {record.text}
      {status && (
        <span className={state === "needs-action" ? "text-status-warn" : "text-muted-foreground"}>
          {status}
        </span>
      )}
    </>
  );
  return (
    <li data-focus-record={key} className="py-1.5">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 w-11 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-center text-[10px] font-medium text-muted-foreground">
          {t(`pet.recent.badge.${record.source}`)}
        </span>
        {target ? (
          <button
            type="button"
            data-focus-record-open={key}
            title={record.title}
            className="min-w-0 flex-1 break-words text-left text-[13px] hover:underline"
            onClick={() => onOpen(target)}
          >
            {text}
          </button>
        ) : (
          <span
            data-focus-record-closed={key}
            title={record.title}
            className="min-w-0 flex-1 break-words text-[13px] text-muted-foreground"
          >
            {text}
            <span className="block text-[11px]">
              {t(record.gone ? "focus.record.gone" : "focus.record.noLocation")}
            </span>
          </span>
        )}
        {menu && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-record-menu={key}
            aria-label={t("focus.record.menu")}
            aria-expanded={panel !== null}
            className="h-6 w-6 shrink-0 p-0"
            onClick={() => setPanel((value) => (value ? null : "menu"))}
          >
            <MoreHorizontal size={13} aria-hidden="true" />
          </Button>
        )}
      </div>
      {panel === "menu" && (
        <div className="mt-1 flex flex-wrap gap-1 pl-[3.25rem]">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-record-action="move"
            className="h-6 px-2 text-xs"
            onClick={() => setPanel("move")}
          >
            {t("focus.record.moveTo")}
          </Button>
          {record.item !== null && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-record-action="other"
              className="h-6 px-2 text-xs"
              onClick={() =>
                void run(
                  { op: "move", session: record.session, item: null },
                  t("focus.record.movedOther"),
                )
              }
            >
              {t("focus.record.moveOther")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-record-action="ignore"
            title={t("focus.record.ignoreHint")}
            className="h-6 px-2 text-xs"
            onClick={() =>
              void run({ op: "ignore", session: record.session }, t("focus.record.ignored"))
            }
          >
            {t("focus.record.ignore")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-focus-record-action="drop"
            className="h-6 px-2 text-xs text-status-err"
            onClick={() => setPanel("drop")}
          >
            {t("focus.record.drop")}
          </Button>
        </div>
      )}
      {panel === "move" && (
        <div className="pl-[3.25rem]">
          <FocusPicker
            items={items}
            exclude={record.item}
            onPick={(item) =>
              void run(
                { op: "move", session: record.session, item: item.id },
                t("focus.record.movedTo", { title: item.title }),
              )
            }
            onCancel={() => setPanel(null)}
          />
        </div>
      )}
      {panel === "drop" && (
        <div data-focus-confirm="drop" className="mt-1 space-y-1 pl-[3.25rem] text-xs">
          <p>{t("focus.record.dropConfirm")}</p>
          <div className="flex gap-1">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-focus-confirm-yes="drop"
              className="h-6 px-2 text-xs"
              onClick={() => void run({ op: "drop", session: record.session, day: record.day })}
            >
              {t("focus.detail.delete")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-focus-confirm-no="drop"
              className="h-6 px-2 text-xs"
              onClick={() => setPanel(null)}
            >
              {t("focus.common.cancel")}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}
