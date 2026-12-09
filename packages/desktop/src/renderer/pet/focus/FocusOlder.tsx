import React from "react";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n";

/** Days with records per page; `pageLimit` takes at most 90. */
export const FOCUS_PAGE_DAYS = 14;
export const FOCUS_MAX_DAYS = 90;

/**
 * How many days a view asks for. 「加载更早的」 asks again from the top for 14
 * more instead of appending, so a page never mixes with one read before an edit.
 */
export function useFocusPages() {
  const [limit, setLimit] = React.useState(FOCUS_PAGE_DAYS);
  const older = () => setLimit((value) => Math.min(FOCUS_MAX_DAYS, value + FOCUS_PAGE_DAYS));
  return { limit, older };
}

/** 「加载更早的」 while older days exist, up to 90 days; past that, a line saying so. */
export function FocusOlder({
  more,
  limit,
  onOlder,
}: {
  more: boolean | undefined;
  limit: number;
  onOlder: () => void;
}) {
  const { t } = useT();
  if (!more) return null;
  return limit < FOCUS_MAX_DAYS ? (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      data-focus-older="true"
      className="h-7 px-2 text-xs"
      onClick={onOlder}
    >
      {t("focus.more.older")}
    </Button>
  ) : (
    <p className="text-[11px] text-muted-foreground">{t("focus.more.limit")}</p>
  );
}
