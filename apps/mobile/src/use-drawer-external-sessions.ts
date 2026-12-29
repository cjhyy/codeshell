import { phoneText } from "./phone-messages";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExternalSessionPage,
  ExternalSessionPageRequest,
  MimiRecentExternalSession,
  MimiRecentSource,
  MobileRecentActivitySnapshot,
} from "../../../packages/pet/src/browser/mimi-recent-sessions";
import { HostAccessLost, WorkbenchCapabilityMissing } from "./display-state";
import type { WorkbenchApi } from "./workbench-api";

export type ProviderFilter = "all" | MimiRecentSource;
type SourcePage = {
  rows: MimiRecentExternalSession[];
  next: ExternalSessionPageRequest | null;
  note?: string;
  disabled?: boolean;
};
type Result = SourcePage & {
  error?: string;
  failed?: ExternalSessionPageRequest;
  verified: boolean;
};
const empty: SourcePage = { rows: [], next: null };

async function readPage(
  api: WorkbenchApi,
  request: ExternalSessionPageRequest,
  signal: AbortSignal,
) {
  const { source, before, skipped } = request;
  const query = new URLSearchParams({ source });
  if (before !== undefined) {
    query.set("before", String(before));
    query.set("skipped", String(skipped ?? 0));
  }
  try {
    const page = await api.read<ExternalSessionPage>(
      "/api/v1/mobile-workbench/external-sessions?" + query,
      undefined,
      signal,
    );
    return { page, note: undefined };
  } catch (error) {
    if (!(error instanceof WorkbenchCapabilityMissing) || signal.aborted) throw error;
    // A legacy Host has one shared snapshot for both sources.
    const path = "/api/v1/mobile-workbench/recent-sessions";
    const { external } = await api.display.read(path, () =>
      api.read<MobileRecentActivitySnapshot>(path),
    );
    if (!external) throw new HostAccessLost(phoneText("externalListUnavailable"));
    const state = external.sources[source];
    if (state.enabled && (state.error || state.waiting))
      throw new Error(phoneText("couldNotLoadTheDirectory"), { cause: error });
    return {
      page: { sessions: external.sessions, enabled: state.enabled, next: null },
      note: phoneText("externalLookback"),
    };
  }
}

// Each provider owns its cursor and cancellation. Changing All to Codex keeps
// the Codex request, but cannot expose a late Claude response (or vice versa).
function useSource(api: WorkbenchApi, source: MimiRecentSource, enabled: boolean) {
  const key = "external:" + source;
  const scope = useMemo(() => ({ api, enabled }), [api, enabled]);
  const [state, setState] = useState<{ scope: typeof scope; page: Result }>();
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const current = state?.scope === scope ? state.page : undefined;
  const saved = enabled ? api.display.get<SourcePage>(key) : undefined;
  const fetchPage = useCallback(
    async (request: ExternalSessionPageRequest) => {
      if (!scope.enabled || pending.current || request.source !== source) return;
      const controller = new AbortController();
      pending.current = controller;
      setLoading(true);
      const name = source === "codex" ? "Codex" : "Claude Code";
      try {
        const { page, note } = await readPage(api, request, controller.signal);
        if (controller.signal.aborted) return;
        const append = request.before !== undefined;
        const rows = new Map<string, MimiRecentExternalSession>();
        if (page.enabled) {
          if (append) for (const item of current?.rows ?? []) rows.set(item.sessionId, item);
          for (const item of page.sessions) {
            if (item.source !== source) continue;
            const prior = rows.get(item.sessionId);
            if (!prior || item.lastActiveAt >= prior.lastActiveAt) rows.set(item.sessionId, item);
          }
        }
        const next: SourcePage = {
          rows: [...rows.values()],
          next: page.enabled && page.next?.source === source ? page.next : null,
          note: page.enabled ? note : undefined,
          disabled: !page.enabled,
        };
        // Only the first page may be projected on a later visit. A fresh empty
        // first page replaces the entire directory, never merges with old rows.
        if (!page.enabled || (!append && !next.rows.length)) api.display.forget(key);
        else if (!append) api.display.remember(key, { ...next, rows: next.rows.slice(0, 64) });
        setState({ scope, page: { ...next, verified: true } });
      } catch (error) {
        if (controller.signal.aborted) return;
        const denied = error instanceof HostAccessLost;
        if (denied) api.display.forget(key);
        const prior = denied ? empty : (current ?? api.display.get<SourcePage>(key) ?? empty);
        setState({
          scope,
          page: {
            ...prior,
            disabled: false,
            next: null,
            failed: denied ? { source } : request,
            verified: false,
            error:
              name +
              " · " +
              (error instanceof Error ? error.message : phoneText("externalLoadFailed")),
          },
        });
      } finally {
        if (pending.current === controller) {
          pending.current = null;
          setLoading(false);
        }
      }
    },
    [scope, api, key, source, current],
  );
  useEffect(() => {
    setState(undefined);
    setLoading(false);
    if (enabled) void fetchPage({ source });
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
    // A new page result must not restart the first page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, enabled, source]);
  const page = enabled ? (current ?? saved ?? empty) : empty;
  return {
    page,
    verified: !!current?.verified,
    loading: enabled && (!current || loading),
    failure: current?.error,
    refresh: () => void fetchPage({ source }),
    retry: () => {
      if (current?.failed) void fetchPage(current.failed);
      else if (current?.disabled) void fetchPage({ source });
    },
    more: () => {
      if (current?.next) void fetchPage(current.next);
    },
  };
}

export function useDrawerExternalSessions(
  api: WorkbenchApi,
  enabled: boolean,
  provider: ProviderFilter,
) {
  const codex = useSource(api, "codex", enabled && provider !== "claude");
  const claude = useSource(api, "claude", enabled && provider !== "codex");
  const rows = useMemo(
    () => [...codex.page.rows, ...claude.page.rows],
    [codex.page.rows, claude.page.rows],
  );
  return {
    rows,
    disabled: [
      ...(codex.page.disabled ? ["Codex"] : []),
      ...(claude.page.disabled ? ["Claude Code"] : []),
    ],
    verified: (source: MimiRecentSource) => (source === "codex" ? codex : claude).verified,
    messages: [...new Set([codex.page.note, claude.page.note].filter((s): s is string => !!s))],
    loading: codex.loading || claude.loading,
    failure: [codex.failure, claude.failure].filter(Boolean).join(" · "),
    refresh: () => {
      codex.refresh();
      claude.refresh();
    },
    retry: () => {
      codex.retry();
      claude.retry();
    },
    hasMore: !!(codex.page.next || claude.page.next),
    loadMore: () => {
      codex.more();
      claude.more();
    },
  };
}
