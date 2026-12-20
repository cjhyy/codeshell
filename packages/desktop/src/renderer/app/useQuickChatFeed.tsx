import React, { useEffect, useState, useSyncExternalStore } from "react";
import type { SessionView } from "@cjhyy/code-shell-session-client";
import { workbenchClient } from "../session-connection";
import { SessionMessages, type SessionMessageActions } from "../messages/session/SessionMessages";

/** Live quick-chat views by engine Session id, for Stop's latest-turn fence. */
const views = new Map<string, SessionView>();
export function quickChatView(sessionId: string): SessionView | undefined {
  return views.get(sessionId);
}

type Feed = (
  sendEpoch: number,
  trailing: React.ReactNode,
  interaction: SessionMessageActions,
) => React.ReactNode;

/**
 * A quick chat is an ordinary hidden Session (Codex /side): its history comes
 * from the Host through the Session client, watched beside the main chat's
 * selected Session. It shows only its own turns; inherited parent context
 * stays in the child Engine's model context.
 */
export function useQuickChatFeed({
  sessionId,
  projectId,
  bucket,
  ready,
  setBusyForKey,
}: {
  sessionId: string;
  /** null: the unassigned project. */
  projectId: string | null;
  bucket: string;
  ready: boolean;
  setBusyForKey: (bucket: string, busy: boolean) => void;
}): Feed | undefined {
  const client = workbenchClient();
  const project = projectId ?? window.codeshell.sessionV3?.unassignedProject;
  const hello = useSyncExternalStore(
    React.useCallback((notify: () => void) => client?.observe(notify) ?? (() => {}), [client]),
    () => client?.hello,
  );
  const [view, setView] = useState<SessionView>();
  useEffect(() => {
    if (!client || !hello || !ready || !project) return;
    let alive = true;
    let watched: SessionView | undefined;
    void client
      .watch(sessionId)
      .then((next) => {
        if (!alive) return;
        watched = next;
        views.set(sessionId, next);
        setView(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
      setView(undefined);
      if (watched && views.get(sessionId) === watched) views.delete(sessionId);
      if (client.selectedSessionId !== sessionId) client.close(sessionId);
    };
  }, [client, hello, ready, project, sessionId]);
  // A run started elsewhere (or still running after a remount) is the Host's.
  useEffect(() => {
    if (!client || !view) return;
    let running: string | undefined;
    const update = () => {
      const turn = view.state.turns.at(-1);
      if (turn?.status === "inProgress") {
        if (running === turn.turnId) return;
        running = turn.turnId;
        setBusyForKey(bucket, true);
      } else if (running !== undefined) {
        running = undefined;
        setBusyForKey(bucket, false);
      }
    };
    const stop = client.observe(update);
    update();
    return stop;
  }, [client, view, bucket, setBusyForKey]);
  const empty = useSyncExternalStore(
    React.useCallback((notify: () => void) => client?.observe(notify) ?? (() => {}), [client]),
    () => {
      const state = view?.state;
      return (
        !state || (state.phase !== "failed" && !state.turns.length && !state.optimistic.length)
      );
    },
  );
  if (!client || !view || empty) return undefined;
  return (sendEpoch, trailing, interaction) => (
    <SessionMessages
      key={bucket}
      client={client}
      inspection={view}
      sendEpoch={sendEpoch}
      trailing={trailing}
      actions={interaction}
    />
  );
}
