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

export function useSelectedExternalRuntimeModel(
  key: string | null,
  catalog: readonly ExternalRuntimeModelEntry[],
  settingsRevision: number,
  enabled: boolean,
  target?: RendererConfigurationTarget,
): ExternalRuntimeModelEntry | undefined {
  const discovered = enabled ? catalog.find((row) => row.key === key) : undefined;
  const [presentation, setPresentation] = useState<{
    key: string;
    revision: number;
    target?: RendererConfigurationTarget;
    row?: ExternalRuntimeModelEntry;
  }>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  useEffect(() => window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
    setPresentation(undefined);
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
      setPresentation({ key, revision: settingsRevision, target, row: row && label ? { ...row, label } : row });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [key, discovered, settingsRevision, enabled, catalogRevision, target]);
  const selected = discovered ?? (
    enabled && presentation && presentation.key === key &&
    presentation.revision === settingsRevision && presentation.target === target
      ? presentation.row : undefined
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
  const inFlight = useRef<Promise<ExternalRuntimeModelEntry[]> | null>(null);
  const refreshed = useRef(refreshRevision);
  const catalogGeneration = useRef(0);
  const [passiveRevision, setPassiveRevision] = useState(0);
  const lastPassiveRefresh = useRef(passiveRevision);
  const removeModel = useCallback((key: string) => {
    catalogGeneration.current++;
    setCatalog((previous) => previous && ({
      ...previous,
      models: previous.models.filter((row) => row.key !== key),
    }));
  }, []);

  useEffect(() => window.codeshell.externalRuntime?.onCatalogChanged?.(() => {
    catalogGeneration.current++;
    setCatalog((current) => current && ({
      ...current,
      models: current.models.filter((row) => !parseExternalRuntimeModelKey(row.key)?.runtimeId),
    }));
    if (target && open) setPassiveRevision((value) => value + 1);
  }), [target, open]);

  useEffect(() => {
    const explicitRefresh = refreshed.current !== refreshRevision;
    refreshed.current = refreshRevision;
    const invalidated = lastPassiveRefresh.current !== passiveRevision;
    lastPassiveRefresh.current = passiveRevision;
    if (!enabled) {
      setCatalog(undefined);
      return;
    }
    if (!open && !explicitRefresh) return;
    let cancelled = false;
    let force = explicitRefresh;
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
          const generation = catalogGeneration.current;
          const external = window.codeshell.externalRuntime;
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
            }
          } finally {
            if (inFlight.current === request) inFlight.current = null;
          }
        } catch {
          // Preserve the last usable list if the bridge is temporarily unavailable.
        }
      })().finally(() => {
        refreshing = null;
      });
      return refreshing;
    };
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
  }, [enabled, settingsRevision, open, refreshRevision, target, passiveRevision]);

  const current = enabled && catalog?.settingsRevision === settingsRevision && catalog.target === target;
  const [, expire] = useState(0);
  const now = Date.now();
  const models = current ? catalog.models.filter((row) => isRuntimeModelPresentationCurrent(row, now)) : [];
  const earliestExpiry = Math.min(...models.map((row) => row.workspaceVersionExpiresAt ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(earliestExpiry)) return;
    const timeout = setTimeout(() => expire((value) => value + 1), Math.max(0, earliestExpiry - Date.now()));
    return () => clearTimeout(timeout);
  }, [earliestExpiry]);
  return { models, loaded: current, removeModel };
}
