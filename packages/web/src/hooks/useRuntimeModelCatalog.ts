import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";

type CatalogReply = Extract<MobileServerEvent, { type: "runtime.models.ok" }>;
type CatalogRequest = Extract<MobileClientEvent, { type: "runtime.models" }>;
type Scope = { sessionId?: string; scope?: string };

export function useRuntimeModelCatalog() {
  const [runtimeModels, setRuntimeModels] = useState<CatalogReply["models"]>([]);
  const [nativeModelCatalog, setNativeModelCatalog] = useState<CatalogReply["nativeCatalog"]>();
  const [runtimeModelsLoading, setLoading] = useState(false);
  const [runtimeModelsError, setError] = useState<string>();
  const pending = useRef<(Scope & { id: string }) | undefined>(undefined);
  // Keep the most recent successful catalog in memory only. A connection
  // change or scope loss drops both external and session-specific models.
  const recent = useRef<
    (Scope & { until: number; native?: CatalogReply["nativeCatalog"] }) | undefined
  >(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    pending.current = undefined;
    recent.current = undefined;
    setRuntimeModels([]);
    setNativeModelCatalog(undefined);
    setLoading(false);
    setError(undefined);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  const forgetNative = useCallback(() => {
    setNativeModelCatalog(undefined);
    // Suspending a selection hides its catalog immediately. Only a fresh,
    // exact Host binding may reuse it before expiry.
    if (recent.current?.sessionId && !recent.current.scope) recent.current = undefined;
    if (pending.current?.sessionId) {
      clearTimeout(timer.current);
      pending.current = undefined;
      setLoading(false);
    }
  }, []);

  const request = useCallback(
    (
      send: (frame: CatalogRequest) => boolean,
      sessionId?: string,
      force = false,
      scope?: string,
    ) => {
      if (
        pending.current &&
        pending.current.sessionId === sessionId &&
        pending.current.scope === scope
      )
        return;
      const cached = recent.current;
      if (
        !force &&
        cached &&
        cached.sessionId === sessionId &&
        cached.scope === scope &&
        Date.now() < cached.until
      ) {
        if (sessionId) setNativeModelCatalog(cached.native);
        return;
      }
      clearTimeout(timer.current);
      if (sessionId && (cached?.sessionId !== sessionId || cached.scope !== scope))
        setNativeModelCatalog(undefined);
      recent.current = undefined;
      setError(undefined);
      const id =
        globalThis.crypto?.randomUUID?.() ??
        `models-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const ticket = { id, sessionId, scope };
      pending.current = ticket;
      if (!send({ type: "runtime.models", requestId: id, ...(sessionId && { sessionId }) })) {
        pending.current = undefined;
        setLoading(false);
        return;
      }
      if (pending.current !== ticket) return;
      setLoading(true);
      timer.current = setTimeout(() => {
        if (pending.current !== ticket) return;
        pending.current = undefined;
        setLoading(false);
        setError("无法读取模型，请重试或更新电脑端。");
      }, 15_000);
    },
    [],
  );

  const accept = useCallback((event: CatalogReply, selectedSessionId?: string) => {
    const target = pending.current;
    // Older Hosts send an uncorrelated external list. It can never confer
    // access to a native model or override another Session's catalog.
    if (event.requestId && event.requestId !== target?.id) return;
    // A legacy list may populate external choices, but it cannot satisfy
    // a request tied to an authorized row. Await its correlated response.
    if (!event.requestId && target?.scope) {
      if (!event.message) setRuntimeModels(event.models);
      return;
    }
    pending.current = undefined;
    clearTimeout(timer.current);
    setLoading(false);
    if (target?.sessionId && target.sessionId !== selectedSessionId) return;
    const native =
      event.requestId && target?.sessionId && event.nativeCatalog?.sessionId === target.sessionId
        ? event.nativeCatalog
        : undefined;
    if (target?.sessionId) setNativeModelCatalog(native);
    if (target && !event.message)
      recent.current = {
        sessionId: target.sessionId,
        scope: target.scope,
        native,
        until: Date.now() + 30_000,
      };
    setRuntimeModels(event.models);
    setError(event.message);
  }, []);

  return {
    runtimeModels,
    nativeModelCatalog,
    runtimeModelsLoading,
    runtimeModelsError,
    request,
    accept,
    reset,
    forgetNative,
  };
}

/**
 * The phone's refresh entry point. A native catalog is requested only for the
 * Session that is selected now; an offline socket ends any pending request.
 */
export function useRuntimeModelRefresh(
  catalog: Pick<ReturnType<typeof useRuntimeModelCatalog>, "request" | "reset">,
  socket: { status: string; send: (frame: CatalogRequest) => boolean },
  selectedSession: () => string | undefined,
  scope?: string,
) {
  const { request, reset } = catalog;
  const { status, send } = socket;
  const selected = useRef(selectedSession);
  selected.current = selectedSession;
  useEffect(() => {
    if (status !== "online") reset();
  }, [status, reset]);
  return useCallback(
    (sessionId?: string, force = false) => {
      if (status !== "online") return;
      const bound = sessionId === selected.current() ? sessionId : undefined;
      request(send, bound, force, bound ? scope : undefined);
    },
    [status, send, request, scope],
  );
}
