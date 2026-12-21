import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { SessionClient, SessionView } from "@cjhyy/code-shell-session-client";
import { workbenchClient } from "../session-connection";

/**
 * Watch one Session beside the main chat's selected Session (quick chats,
 * CLI rooms). Its history comes from the Host through the shared Session
 * client; the renderer keeps none of it. `gate` falsy: not watched; a new
 * truthy value watches again. Unmounting releases the watch, but never the
 * Session the main chat has selected.
 */
export function useWatchedSession(
  sessionId: string,
  gate: unknown,
): {
  client: SessionClient | undefined;
  view: SessionView | undefined;
  /** The last watch was rejected; `retry` watches again. */
  failure: unknown;
  retry: () => void;
} {
  const client = workbenchClient();
  const hello = useSyncExternalStore(
    useCallback((notify: () => void) => client?.observe(notify) ?? (() => {}), [client]),
    () => client?.hello,
  );
  const [view, setView] = useState<SessionView>();
  const [failure, setFailure] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!client || !hello || !gate) return;
    let alive = true;
    void client.watch(sessionId).then(
      (next) => {
        if (alive) setView(next);
      },
      (error: unknown) => {
        if (alive) setFailure(error ?? new Error("Session unavailable"));
      },
    );
    return () => {
      alive = false;
      setView(undefined);
      setFailure(undefined);
      if (client.selectedSessionId !== sessionId) client.close(sessionId);
    };
  }, [client, hello, gate, sessionId, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { client, view, failure, retry };
}
