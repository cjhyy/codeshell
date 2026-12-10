import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExternalSessionPage,
  ExternalSessionPageRequest,
  MimiRecentExternalSession,
  MimiRecentSource,
  MobileRecentActivitySnapshot,
} from "../../../packages/desktop/src/shared/mimi-recent-sessions";
import { WorkbenchCapabilityMissing, type WorkbenchApi } from "./workbench-api";

export type ProviderFilter = "all" | MimiRecentSource;
type SourcePage = {
  rows: MimiRecentExternalSession[];
  next: ExternalSessionPageRequest | null;
  note?: string;
  error?: string;
};

export function useDrawerExternalSessions(
  api: WorkbenchApi,
  enabled: boolean,
  provider: ProviderFilter,
) {
  const [pages, setPages] = useState<Partial<Record<MimiRecentSource, SourcePage>>>({});
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const fetchPages = useCallback(
    async (requests: ExternalSessionPageRequest[]) => {
      if (!requests.length || pending.current) return;
      const controller = new AbortController();
      pending.current = controller;
      setLoading(true);
      // An older Host has the recent-activity resource but no paged directory.
      let recent: Promise<MobileRecentActivitySnapshot> | undefined;
      await Promise.all(
        requests.map(async (request) => {
          const { source } = request;
          const name = source === "codex" ? "Codex" : "Claude Code";
          const query = new URLSearchParams({ source });
          if (request.before !== undefined) {
            query.set("before", String(request.before));
            query.set("skipped", String(request.skipped ?? 0));
          }
          try {
            let page: ExternalSessionPage;
            let note: string | undefined;
            try {
              page = await api.read<ExternalSessionPage>(
                "/api/v1/mobile-workbench/external-sessions?" + query,
                undefined,
                controller.signal,
              );
            } catch (e) {
              if (!(e instanceof WorkbenchCapabilityMissing)) throw e;
              recent ??= api.read<MobileRecentActivitySnapshot>(
                "/api/v1/mobile-workbench/recent-sessions",
                undefined,
                controller.signal,
              );
              const { external } = await recent;
              if (!external || external.sources[source].error) throw new Error("读取失败");
              page = {
                sessions: external.sessions.filter((s) => s.source === source),
                enabled: external.sources[source].enabled,
                next: null,
              };
              note = "此电脑仅提供近 24 小时的外部会话。";
            }
            if (controller.signal.aborted) return;
            if (!page.enabled) note = name + " 外部会话在电脑上未开启。";
            setPages((previous) => {
              const prior = page.enabled ? (previous[source]?.rows ?? []) : [];
              const rows = new Map(prior.map((s) => [s.sessionId, s]));
              for (const row of page.sessions) {
                const saved = rows.get(row.sessionId);
                if (!saved || row.lastActiveAt >= saved.lastActiveAt) rows.set(row.sessionId, row);
              }
              return { ...previous, [source]: { rows: [...rows.values()], next: page.next, note } };
            });
          } catch (cause) {
            if (!controller.signal.aborted)
              setPages((previous) => ({
                ...previous,
                [source]: {
                  rows: previous[source]?.rows ?? [],
                  next: request,
                  error: name + " · " + (cause instanceof Error ? cause.message : "读取失败"),
                },
              }));
          }
        }),
      );
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    },
    [api],
  );
  useEffect(() => {
    setPages({});
    setLoading(false);
    if (enabled)
      void fetchPages(
        provider === "all" ? [{ source: "codex" }, { source: "claude" }] : [{ source: provider }],
      );
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [enabled, provider, fetchPages]);
  const active = useMemo(() => (enabled ? Object.values(pages) : []), [enabled, pages]);
  const rows = useMemo(() => active.flatMap((p) => p.rows), [active]);
  const next = active.flatMap((p) => (p.next ? [p.next] : []));
  return {
    rows,
    messages: [
      ...new Set(active.flatMap((p) => [p.note, p.error].filter((s): s is string => !!s))),
    ],
    loading: enabled && loading,
    hasMore: next.length > 0,
    loadMore: () => void fetchPages(next),
  };
}
