import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SessionClient, SessionView } from "@cjhyy/code-shell-session-client";
import type { HistoryRow } from "./useHistoryDirectory";
import { SessionMessages } from "../messages/session/SessionMessages";
import { useT } from "../i18n/I18nProvider";

export function SessionHistoryDetail({
  client,
  session,
  onBack,
}: {
  client: SessionClient;
  session: HistoryRow;
  onBack: () => void;
}) {
  const { t } = useT();
  const { sessionId, projectId, title } = session;
  const backRef = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<SessionView>();
  const [loading, setLoading] = useState(true);
  useLayoutEffect(() => backRef.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    if (!client.hello) return;
    let reader: ReturnType<SessionClient["inspect"]>;
    try {
      reader = client.inspect(sessionId, projectId);
    } catch {
      onBack();
      return;
    }
    const stop = client.observe(() => setLoading(reader.view.state.syncing));
    setView(reader.view);
    void reader.view.refresh().catch(() => {});
    return () => {
      stop();
      reader.close();
    };
  }, [client, sessionId, projectId]);
  function refresh() {
    if (view && !view.state.syncing && client.hello) void view.refresh().catch(() => {});
  }
  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto bg-muted/10"
      aria-label={t("activitySessions.viewRecord")}
    >
      <header className="flex shrink-0 flex-wrap items-start gap-3 border-b border-border/70 px-4 py-4 sm:px-6">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden />
          {t("activitySessions.back")}
        </Button>
        <div className="min-w-0 flex-1 basis-40">
          <h1 className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{title}</h1>
          <p className="mt-1 text-xs text-muted-foreground">{t("activitySessions.readOnly")}</p>
          <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{sessionId}</p>
        </div>
        <Button type="button" size="sm" variant="outline" aria-disabled={loading} onClick={refresh}>
          {loading ? (
            <Loader2 size={14} aria-hidden className="animate-spin" />
          ) : (
            <RefreshCw size={14} aria-hidden />
          )}
          {t("auto.sessions.refresh")}
        </Button>
      </header>
      {view ? (
        <SessionMessages client={client} inspection={view} />
      ) : (
        <p role="status">{t("auto.sessions.loading")}</p>
      )}
    </section>
  );
}
