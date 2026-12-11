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
  const held = useRef(state.petSessionId);
  held.current = state.petSessionId;

  useEffect(
    () =>
      pushes((params) => {
        const change = readMimiChatChange(params);
        if (!change) return;
        // Her Session was replaced: what it said before these lines is unread.
        if (held.current !== undefined && held.current !== change.petSessionId) reread();
        held.current = change.petSessionId;
        setState((current) => receiveMimiChatChange(current, change));
      }),
    [pushes],
  );

  // A reconnect may reach an updated desktop.
  useEffect(() => {
    if (!online) setUnsupported(false);
  }, [online]);

  useEffect(() => {
    if (!online || !visible || unsupported) return;
    let active = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () =>
      void api.read(MIMI_CHAT_PATH).then(
        (value) => {
          if (!active) return;
          const page = readMimiChatPage(value);
          if (!page) return retry();
          setState((current) => receiveMimiChatPage(current, page));
          setLoaded(page.petSessionId);
          setFailed(false);
        },
        (error) => {
          if (!active) return;
          if (error instanceof WorkbenchCapabilityMissing) setUnsupported(true);
          else retry();
        },
      );
    const retry = () => {
      setFailed(true);
      timer = setTimeout(read, mimiChatRetryDelay(++failures));
    };
    read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, online, visible, unsupported, reads]);

  const { petSessionId, view } = state;
  const loadOlder = useCallback(async () => {
    if (view.oldestSeq === undefined || !view.hasMore) return;
    setOlder({ loading: true });
    try {
      const page = readMimiChatPage(
        await api.read(`${MIMI_CHAT_PATH}?beforeSeq=${view.oldestSeq}`),
      );
      if (!page) throw new Error("电脑返回的记录无法读取");
      // Her Session may have been replaced while this page was on its way.
      setState((current) =>
        current.petSessionId === page.petSessionId ? receiveMimiChatPage(current, page) : current,
      );
      setOlder({ loading: false });
    } catch (error) {
      setOlder({
        loading: false,
        error: error instanceof Error && error.message ? error.message : "没能加载更早的记录",
      });
    }
  }, [api, view.oldestSeq, view.hasMore]);

  return {
    view,
    /** Her latest rows have been read at least once (pushes alone may be partial). */
    loaded: loaded !== undefined && loaded === petSessionId,
    /** The last read failed; another one is on its way. */
    failed,
    /** This desktop predates Mimi's chat log. */
    unsupported,
    reread,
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
