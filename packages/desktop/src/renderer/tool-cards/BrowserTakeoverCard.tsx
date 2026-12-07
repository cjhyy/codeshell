import React, { useEffect, useState } from "react";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { useT } from "../i18n/I18nProvider";

export function BrowserTakeoverCard({
  receipt,
  sessionId,
}: {
  receipt: BrowserTakeoverReceipt;
  sessionId?: string | null;
}) {
  const { t } = useT();
  const [view, setView] = useState<BrowserTakeoverReceipt & { preview?: string }>(receipt);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const current = await window.codeshell.browserTakeover(sessionId!, receipt.id, "status");
        if (!live) return;
        setView((previous) =>
          current && (previous.state === "waiting" || previous.state === current.state)
            ? current
            : previous.state === "waiting" && !current
              ? { ...previous, state: "cancelled" }
              : previous,
        );
        if (view.state !== "waiting" || current?.state !== "waiting") return;
      } catch {
        /* A transiently disconnected host will be retried. */
      }
      if (live && view.state === "waiting") timer = setTimeout(read, 1200);
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [receipt.id, sessionId, view.state]);
  async function act(action: "open" | "return" | "cancel") {
    if (!sessionId || pending) return;
    setPending(true);
    setError("");
    try {
      const current = await window.codeshell.browserTakeover(sessionId, receipt.id, action);
      setView(current ?? { ...receipt, state: "cancelled" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }
  return (
    <section
      aria-label={t("chat.browserHandoff.title")}
      className="flex flex-col gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm"
    >
      <div className="flex justify-between gap-3">
        <strong>{t(`chat.browserHandoff.${view.reason}`)}</strong>
        <span role="status">{t(`chat.browserHandoff.${view.state}`)}</span>
      </div>
      {view.title && <span className="truncate">{view.title}</span>}
      {view.url && (
        <span className="truncate text-xs text-muted-foreground" title={view.url}>
          {view.url}
        </span>
      )}
      {view.preview && (
        <img
          alt={t("chat.browserHandoff.preview")}
          className="max-h-28 self-start rounded border"
          src={"data:image/jpeg;base64," + view.preview}
        />
      )}
      {view.state === "waiting" && sessionId && (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={pending}
            className="rounded border px-2 py-1"
            onClick={() => void act("open")}
          >
            {t("chat.browserHandoff.open")}
          </button>
          <button
            type="button"
            disabled={pending}
            className="rounded bg-primary px-2 py-1 text-primary-foreground"
            onClick={() => void act("return")}
          >
            {t("chat.browserHandoff.finish")}
          </button>
          <button
            type="button"
            disabled={pending}
            className="rounded px-2 py-1 text-muted-foreground"
            onClick={() => void act("cancel")}
          >
            {t("chat.browserHandoff.cancel")}
          </button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
