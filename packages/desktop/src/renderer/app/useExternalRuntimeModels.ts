import { useCallback, useEffect, useRef, useState } from "react";
import { parseExternalRuntimeModelKey, isExternalRuntimeModelKey, isRuntimeModelPresentationCurrent, type ExternalRuntimeModelEntry } from "../../shared/external-runtime-models";

import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";

const REFRESH_INTERVAL_MS = 5 * 60 * 1_000;

const PRESENTATION_LABELS = "codeshell.externalRuntime.modelLabels.v1";
type CachedLabel = { key: string; revision: string; label: string };

function readLabels(): CachedLabel[] {
  try {
    const raw = localStorage.getItem(PRESENTATION_LABELS);
    const rows: unknown = raw && raw.length < 200_000 ? JSON.parse(raw) : [];
    return Array.isArray(rows)
      ? rows.filter((row) =>
          typeof row?.key === "string" && row.key.length <= 512 &&
          typeof row.revision === "string" && typeof row.label === "string" && row.label.length <= 256
        ).slice(0, 128)
      : [];
  } catch {
    return [];
  }
}

/** Cache presentation labels only. Current capabilities always come from the Host. */
function rememberLabels(entries: readonly ExternalRuntimeModelEntry[]): void {
  try {
    const labels = new Map<string, CachedLabel>();
    for (const { key, presentationRevision: revision, label } of entries) {
      if (revision && key.length <= 512 && label.length <= 256) labels.set(key, { key, revision, label });
    }
    if (!labels.size) return;
    const prior = readLabels().filter(({ key }) => !labels.has(key));
    localStorage.setItem(PRESENTATION_LABELS, JSON.stringify([...labels.values(), ...prior].slice(0, 128)));
  } catch {
    // Labels are optional UI state, including when storage is full or disabled.
  }
}

/** The last label the Host reported for a runtime model, from any revision. */
export function cachedRuntimeModelLabel(key: string): string | undefined {
  return readLabels().find((row) => row.key === key)?.label;
}

/**
 * The composer's menu: the catalog plus the Session's current model when the
 * catalog does not (or does not yet) list it, shown with its last known label
 * rather than as unavailable. The extra row carries no provider, so it never
 * stands in for Host-reported capabilities.
 */
export function withCurrentModelOption<T extends { key: string; label: string; provider: string }>(
  options: T[],
  currentKey: string | null,
  extra: (key: string, label: string) => T,
): T[] {
  if (!currentKey || options.some((option) => option.key === currentKey)) return options;
  return [...options, extra(currentKey, cachedRuntimeModelLabel(currentKey) ?? currentKey)];
}

export function useSelectedExternalRuntimeModel(
  key: string | null,
  catalog: readonly ExternalRuntimeModelEntry[],
  settingsRevision: number,
  enabled: boolean,
  target?: RendererConfigurationTarget,
): ExternalRuntimeModelEntry | undefined {
  const discovered = enabled ? catalog.find((row) => row.key === key) : undefined;
  const [presentation, setPresentation] = useState<{ key: string; row?: ExternalRuntimeModelEntry }>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  // A catalog change re-reads the row but keeps the last answer until then.
  useEffect(() => window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
    setCatalogRevision((previous) => previous + 1);
  }), []);
  useEffect(() => {
    if (!enabled || !key || !isExternalRuntimeModelKey(key) || discovered ||
        typeof window.codeshell.externalRuntime?.modelInfo !== "function") return;
    let cancelled = false;
    const request = target
      ? window.codeshell.externalRuntime.modelInfo(key, target)
      : window.codeshell.externalRuntime.modelInfo(key);
    void request.then((row) => {
      if (cancelled) return;
      const label = row?.presentationRevision && readLabels().find((cached) =>
        cached.key === key && cached.revision === row.presentationRevision
      )?.label;
      setPresentation({ key, row: row && label ? { ...row, label } : row });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [key, discovered, settingsRevision, enabled, catalogRevision, target]);
  // While a newer read for the same key is pending, its last answer stands
  // (stale-while-revalidate): capabilities never flip to "unknown" because the
  // catalog was refreshed or settings changed. The Host revalidates at launch.
  const selected = discovered ?? (
    enabled && presentation && presentation.key === key ? presentation.row : undefined
  );
  const deadline = selected?.workspaceVersionExpiresAt;
  const [, expire] = useState(0);
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(() => expire((value) => value + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  return selected && isRuntimeModelPresentationCurrent(selected) ? selected : undefined;
}

/** Keep runtime choices current without delaying configured/native model loading. */
export function useExternalRuntimeModels(
  enabled: boolean,
  settingsRevision: number,
  open: boolean,
  refreshRevision = 0,
  target?: RendererConfigurationTarget,
): ExternalRuntimeModelEntry[] {
  return useExternalRuntimeModelCatalog(enabled, settingsRevision, open, refreshRevision, target).models;
}

function sameTarget(a?: RendererConfigurationTarget, b?: RendererConfigurationTarget): boolean {
  return a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Runtime model choices for the composer. Like the Codex client, the last list
 * stays visible while a refresh is pending: a catalog change, a settings
 * revision or a new target refetches (from Main's cache only, while the picker
 * is closed) and replaces the list when the answer arrives, never blanking it
 * first. A workspace-local runtime row is kept only for its own target. Picking
 * a local row is revalidated by the Host (`modelInfo`), so a stale row cannot
 * start a revoked runtime. A failed read keeps the last list and sets `failed`;
 * `retry` asks again.
 */
export function useExternalRuntimeModelCatalog(
  enabled: boolean,
  settingsRevision: number,
  open: boolean,
  refreshRevision = 0,
  target?: RendererConfigurationTarget,
) {
  const [catalog, setCatalog] = useState<{
    models: ExternalRuntimeModelEntry[];
    settingsRevision: number;
    target?: RendererConfigurationTarget;
  }>();
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const [failed, setFailed] = useState(false);
  const inFlight = useRef<Promise<ExternalRuntimeModelEntry[]> | null>(null);
  const refreshed = useRef(refreshRevision);
  const catalogGeneration = useRef(0);
  const [passiveRevision, setPassiveRevision] = useState(0);
  const lastPassiveRefresh = useRef(passiveRevision);
  const [retryRevision, setRetryRevision] = useState(0);
  const lastRetry = useRef(retryRevision);
  const removeModel = useCallback((key: string) => {
    catalogGeneration.current++;
    setCatalog((previous) => previous && ({
      ...previous,
      models: previous.models.filter((row) => row.key !== key),
    }));
  }, []);
  const retry = useCallback(() => setRetryRevision((value) => value + 1), []);

  useEffect(() => window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
    // Fence answers to queries made before the change; keep the list itself.
    catalogGeneration.current++;
    setPassiveRevision((value) => value + 1);
  }), []);

  useEffect(() => {
    const explicitRefresh = refreshed.current !== refreshRevision || lastRetry.current !== retryRevision;
    refreshed.current = refreshRevision;
    lastRetry.current = retryRevision;
    const invalidated = lastPassiveRefresh.current !== passiveRevision;
    lastPassiveRefresh.current = passiveRevision;
    if (!enabled) {
      setCatalog(undefined);
      setFailed(false);
      return;
    }
    const held = catalogRef.current;
    const stale = !!held && (held.settingsRevision !== settingsRevision || !sameTarget(held.target, target));
    // A closed picker never starts discovery. It only re-reads Main's cache
    // (presentation only, which needs a target) so a shown list stays current.
    const passiveOnly = !open && !explicitRefresh;
    if (passiveOnly && (!target || (!invalidated && !stale))) return;
    let cancelled = false;
    let force = explicitRefresh;
    // Nothing is listed for this workspace yet: show what the Host already knows
    // before waiting for discovery, which launches a CLI and may use the network.
    let listFirst = !!target && !force && (!held || !sameTarget(held.target, target));
    let refreshing: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (passive = false): Promise<void> => {
      if (cancelled) return Promise.resolve();
      if (refreshing) return refreshing;
      refreshing = (async () => {
        try {
          // A settings change can invalidate a request while IPC is still running.
          // Wait for it before issuing the new query, and never apply its old result.
          if (inFlight.current) await inFlight.current.catch(() => undefined);
          if (cancelled) return;
          const external = window.codeshell.externalRuntime;
          if (listFirst && !passive) {
            listFirst = false;
            const before = catalogGeneration.current;
            const known = await external.models(false, target, true).catch(() => undefined);
            if (cancelled) return;
            if (known && before === catalogGeneration.current)
              setCatalog({ models: known, settingsRevision, target });
          }
          const generation = catalogGeneration.current;
          const request = target
            ? passive && !force
              ? external.models(false, target, true)
              : external.models(force, target)
            : force ? external.models(true) : external.models();
          force = false;
          inFlight.current = request;
          try {
            const entries = await request;
            if (!cancelled && generation === catalogGeneration.current) {
              rememberLabels(entries);
              setCatalog({ models: entries, settingsRevision, target });
              setFailed(false);
            }
          } finally {
            if (inFlight.current === request) inFlight.current = null;
          }
        } catch {
          // Preserve the last usable list if the bridge is temporarily unavailable.
          if (!cancelled) setFailed(true);
        }
      })().finally(() => {
        refreshing = null;
      });
      return refreshing;
    };
    if (passiveOnly) {
      void refresh(true);
      return () => {
        cancelled = true;
      };
    }
    const refreshIfVisible = (): void => {
      if (!document.hidden) void refresh(!!target);
    };
    const scheduleNextPoll = (): void => {
      if (cancelled) return;
      timer = setTimeout(async () => {
        if (!document.hidden) await refresh(!!target);
        scheduleNextPoll();
      }, REFRESH_INTERVAL_MS);
    };
    // Main caches for five minutes after discovery completes. Starting the next
    // timer after the response avoids hitting that cache just before it expires.
    // Focus and visibility checks leave this polling schedule unchanged.
    void refresh(invalidated).then(() => {
      if (open) scheduleNextPoll();
    });
    if (open) {
      window.addEventListener("focus", refreshIfVisible);
      document.addEventListener("visibilitychange", refreshIfVisible);
    }
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [enabled, settingsRevision, open, refreshRevision, retryRevision, target, passiveRevision]);

  const current = enabled && !!catalog && catalog.settingsRevision === settingsRevision && sameTarget(catalog.target, target);
  const [, expire] = useState(0);
  const now = Date.now();
  // While a newer read is pending, keep showing the last list. Rows that
  // depend on a workspace stay with the workspace that reported them.
  const shown = !enabled || !catalog
    ? []
    : current || sameTarget(catalog.target, target)
      ? catalog.models
      : catalog.models.filter((row) => !parseExternalRuntimeModelKey(row.key)?.runtimeId);
  const models = shown.filter((row) => isRuntimeModelPresentationCurrent(row, now));
  const earliestExpiry = Math.min(...models.map((row) => row.workspaceVersionExpiresAt ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(earliestExpiry)) return;
    const timeout = setTimeout(() => expire((value) => value + 1), Math.max(0, earliestExpiry - Date.now()));
    return () => clearTimeout(timeout);
  }, [earliestExpiry]);
  return { models, loaded: current, failed, retry, removeModel };
}
