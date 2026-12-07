import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";

type CatalogReply = Extract<MobileServerEvent, { type: "runtime.models.ok" }>;
type CatalogRequest = Extract<MobileClientEvent, { type: "runtime.models" }>;

export function useRuntimeModelCatalog() {
  const [runtimeModels, setRuntimeModels] = useState<CatalogReply["models"]>([]);
  const [nativeModelCatalog, setNativeModelCatalog] = useState<CatalogReply["nativeCatalog"]>();
  const [runtimeModelsLoading, setLoading] = useState(false);
  const [runtimeModelsError, setError] = useState<string>();
  const pending = useRef<{ id: string; sessionId: string } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    pending.current = undefined;
    setNativeModelCatalog(undefined);
    setLoading(false);
    setError(undefined);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  const request = useCallback(
    (send: (frame: CatalogRequest) => boolean, sessionId?: string) => {
      reset();
      const id = sessionId
        ? (globalThis.crypto?.randomUUID?.() ??
          `models-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        : undefined;
      if (id && sessionId) pending.current = { id, sessionId };
      if (!send({ type: "runtime.models", ...(id ? { sessionId, requestId: id } : {}) })) return;
      setLoading(true);
      timer.current = setTimeout(() => {
        pending.current = undefined;
        setLoading(false);
        setError("无法读取模型，请重试或更新电脑端。");
      }, 15_000);
    },
    [reset],
  );

  const accept = useCallback((event: CatalogReply, selectedSessionId?: string) => {
    const target = pending.current;
    if (event.requestId && event.requestId !== target?.id) return;
    if (event.requestId) {
      pending.current = undefined;
      if (
        event.nativeCatalog?.sessionId === target?.sessionId &&
        selectedSessionId === target?.sessionId
      )
        setNativeModelCatalog(event.nativeCatalog);
    }
    clearTimeout(timer.current);
    setRuntimeModels(event.models);
    setLoading(false);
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
) {
  const { request, reset } = catalog;
  const { status, send } = socket;
  const selected = useRef(selectedSession);
  selected.current = selectedSession;
  useEffect(() => {
    if (status !== "online") reset();
  }, [status, reset]);
  return useCallback(
    (sessionId?: string) => {
      if (status !== "online") return;
      request(send, sessionId === selected.current() ? sessionId : undefined);
    },
    [status, send, request],
  );
}
