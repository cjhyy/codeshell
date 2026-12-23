import React, { useEffect, useSyncExternalStore } from "react";
import { quickChatBusy, type QuickChatPanelView } from "./quickChatPanelView";
import { SessionMessages, type SessionMessageActions } from "../messages/session/SessionMessages";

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
  binding,
  busy: initialBusy = false,
  bucket,
  setBusyForKey,
}: {
  binding?: QuickChatPanelView;
  busy?: boolean;
  bucket: string;
  setBusyForKey: (bucket: string, busy: boolean) => void;
}): Feed | undefined {
  const { client, view } = binding ?? {};
  // Reconcile on mount. A stream start can precede the first SDK turn, so
  // a busy hint alone must not trigger a fresh subscription and clear it.
  const last = React.useRef(initialBusy);
  // The tab owns the watch. A React remount must not close the shared history.
  useEffect(() => {
    if (!client || !view) return;
    const update = () => {
      const busy = quickChatBusy(view);
      if (busy === last.current) return;
      last.current = busy;
      setBusyForKey(bucket, busy);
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
