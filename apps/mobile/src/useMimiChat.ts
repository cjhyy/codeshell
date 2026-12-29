import { phoneText } from "./phone-messages";
import { HostAccessLost } from "./display-state";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  EMPTY_MIMI_CHAT_STATE,
  MIMI_CHAT_CHANGED_METHOD,
  MIMI_CHAT_PATH,
  mimiChatRetryDelay,
  readMimiChatChange,
  readMimiChatPage,
  receiveMimiChatChange,
  receiveMimiChatPage,
  receiveLatestMimiChat,
  type MimiChatState,
} from "./mimi-chat";
import { WorkbenchCapabilityMissing, type WorkbenchApi } from "./workbench-api";

type Listener = (params: unknown) => void;
/** Subscribes to the `mimi/chat.changed` lines the connection receives. */
export type MimiChatPushes = (listener: Listener) => () => void;

/**
 * The connection's notification hook (an option of useRemoteApp) and the
 * subscription Mimi's page takes from it.
 */
export function useMimiChatPushes() {
  const listeners = useRef(new Set<Listener>()).current;
  const onNotification = useCallback(
    (method: string, params: Record<string, unknown>) => {
      if (method === MIMI_CHAT_CHANGED_METHOD) for (const listener of listeners) listener(params);
    },
    [listeners],
  );
  const subscribe = useCallback<MimiChatPushes>(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [listeners],
  );
  return { onNotification, subscribe };
}

/**
 * Mimi's chat on the phone. Pushed lines apply whenever they arrive; the
 * latest page is read each time her page is shown and after every reconnect
 * (lines pushed while offline never arrive), and again after a failed read
 * until one succeeds. Older rows are read on demand.
 */
export function useMimiChat(
  api: WorkbenchApi,
  pushes: MimiChatPushes,
  { online, visible }: { online: boolean; visible: boolean },
) {
  const [state, setState] = useState<MimiChatState>(EMPTY_MIMI_CHAT_STATE);
  /** The Mimi Session whose latest page has been read. */
  const [loaded, setLoaded] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [older, setOlder] = useState<{ loading: boolean; error?: string }>({ loading: false });
  const [reads, reread] = useReducer((count: number) => count + 1, 0);
  const version = useRef(0);
  const latest = useRef<AbortController | null>(null);
  const paging = useRef<AbortController | null>(null);
  const refreshWhenIdle = useCallback(() => {
    // A slow request (or its retry) will already bring the latest rows.
    if (!latest.current) reread();
  }, []);
  const [denied, setDenied] = useState(false);
  const invalidate = useCallback(() => {
    latest.current?.abort();
    paging.current?.abort();
    paging.current = null;
    setState(EMPTY_MIMI_CHAT_STATE);
    setOlder({ loading: false });
    setLoaded(undefined);
    setFailed(false);
    setDenied(true);
  }, []);
  const held = useRef(state.petSessionId);
  held.current = state.petSessionId;

  useEffect(
    () =>
      pushes((params) => {
        const change = readMimiChatChange(params);
        if (!change || denied) return;
        version.current++;
        // Her Session was replaced: what it said before these lines is unread.
        if (held.current !== undefined && held.current !== change.petSessionId) reread();
        held.current = change.petSessionId;
        setState((current) => receiveMimiChatChange(current, change));
      }),
    [pushes, denied],
  );

  // A reconnect may reach an updated desktop.
  useEffect(() => {
    if (!online) setUnsupported(false);
  }, [online]);

  useEffect(() => {
    if (!online || !visible || unsupported) return;
    const controller = new AbortController();
    latest.current = controller;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      if (controller.signal.aborted) return;
      const started = version.current;
      void api.read(MIMI_CHAT_PATH, undefined, controller.signal).then(
        (value) => {
          if (controller.signal.aborted) return;
          const page = readMimiChatPage(value);
          if (!page) return retry();
          const pushed = started !== version.current;
          if (pushed && held.current !== page.petSessionId) return reread();
          if (!pushed && !page.entries.length && !page.hasMore) {
            paging.current?.abort();
            paging.current = null;
            setOlder({ loading: false });
          }
          latest.current = null;
          setDenied(false);
          setState((current) => receiveLatestMimiChat(current, page, pushed));
          setLoaded(page.petSessionId);
          setFailed(false);
        },
        (error) => {
          if (controller.signal.aborted) return;
          if (error instanceof HostAccessLost) {
            invalidate();
            if (error instanceof WorkbenchCapabilityMissing) setUnsupported(true);
          } else retry();
        },
      );
    };
    const retry = () => {
      setFailed(true);
      timer = setTimeout(read, mimiChatRetryDelay(++failures));
    };
    read();
    return () => {
      latest.current = null;
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, online, visible, unsupported, reads, invalidate]);

  const { petSessionId, view } = state;
  useEffect(() => {
    setOlder({ loading: false });
    return () => {
      paging.current?.abort();
      paging.current = null;
    };
  }, [api, online, petSessionId]);
  const loadOlder = useCallback(async () => {
    const before = view.oldestSeq;
    if (!online || denied || paging.current || before === undefined || !view.hasMore) return;
    const controller = new AbortController();
    paging.current = controller;
    setOlder({ loading: true });
    try {
      const page = readMimiChatPage(
        await api.read(`${MIMI_CHAT_PATH}?beforeSeq=${before}`, undefined, controller.signal),
      );
      if (controller.signal.aborted) return;
      if (!page || (page.hasMore && !page.entries.some((entry) => entry.seq < before)))
        throw new Error(phoneText("historyReadFailed"));
      setState((current) => receiveMimiChatPage(current, page, before));
      setOlder({ loading: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HostAccessLost) return invalidate();
      setOlder({
        loading: false,
        error:
          error instanceof Error && error.message
            ? error.message
            : phoneText("earlierRecordsFailed"),
      });
    } finally {
      if (paging.current === controller) paging.current = null;
    }
  }, [api, view.oldestSeq, view.hasMore, online, denied, invalidate]);

  return {
    view,
    petSessionId,
    denied,
    /** Her latest rows have been read at least once (pushes alone may be partial). */
    loaded: loaded !== undefined && loaded === petSessionId,
    /** The last read failed; another one is on its way. */
    failed,
    /** This desktop predates Mimi's chat log. */
    unsupported,
    reread,
    refreshWhenIdle,
    /** Older rows, in the shape the history list pages with. */
    paging: {
      historyHasEarlier: view.hasMore,
      historyLoadingEarlier: older.loading,
      historyEarlierError: older.error,
      loadEarlierHistory: loadOlder,
    },
  };
}
export type MimiChatFeed = ReturnType<typeof useMimiChat>;
