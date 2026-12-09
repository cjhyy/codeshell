import React from "react";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { CheckCircle2, XCircle } from "lucide-react";
import { useT } from "../i18n/I18nProvider";
import { Button } from "@/components/ui/button";
import { useBrowserTakeover } from "./useBrowserTakeover";
import { browserPageHost } from "./browserPage";

export function BrowserTakeoverCard({
  receipt,
  sessionId,
}: {
  receipt: BrowserTakeoverReceipt;
  sessionId?: string | null;
}) {
  const { t } = useT();
  const { view: current, pending, error, act } = useBrowserTakeover(receipt, sessionId);
  const view = current ?? receipt;
  const host = browserPageHost(view.url);
  if (view.state !== "waiting") {
    // Settled handoffs collapse in place to one line; the page is already named
    // by the activity, so no title, address or picture is repeated here.
    return (
      <p
        data-browser-handoff={view.state}
        aria-label={t("chat.browserHandoff.title")}
        className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground"
      >
        {view.state === "returned" ? (
          <CheckCircle2 aria-hidden size={12} className="shrink-0 text-status-ok" />
        ) : (
          <XCircle aria-hidden size={12} className="shrink-0" />
        )}
        <span className="truncate">
          {t(`chat.browserHandoff.${view.reason}`)} ·{" "}
          <span role="status">{t(`chat.browserHandoff.${view.state}`)}</span>
        </span>
        {error && <span role="alert">{error}</span>}
      </p>
    );
  }
  return (
    <section
      data-browser-handoff="waiting"
      aria-label={t("chat.browserHandoff.title")}
      className="flex flex-col gap-2 rounded-md border border-primary/50 bg-primary/5 px-3 py-2 text-sm"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <strong className="truncate">{t(`chat.browserHandoff.${view.reason}`)}</strong>
        <span role="status" className="shrink-0 text-xs font-medium text-primary">
          {t("chat.browserHandoff.waiting")}
        </span>
      </div>
      {(view.title || host) && (
        <span className="truncate text-xs text-muted-foreground" title={view.url || undefined}>
          {view.title || host}
          {view.title && host ? " · " + host : ""}
        </span>
      )}
      {sessionId && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => void act("open")}
          >
            {t("chat.browserHandoff.open")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="solid"
            disabled={pending}
            onClick={() => void act("return")}
          >
            {t("chat.browserHandoff.finish")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => void act("cancel")}
          >
            {t("chat.browserHandoff.cancel")}
          </Button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
