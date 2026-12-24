import { useEffect, useLayoutEffect } from "react";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { MobileMessageDraft } from "./message-draft";
import { sessionQueueView } from "./room-queue-view";
import type { PendingInputs, ShowLatest } from "./WorkSessionTranscript";

type Selection = NonNullable<RemoteApp["workSessionRead"]["selection"]>;

/**
 * Follows the messages one Session's composer sent until the Host answers
 * for them. The composer, the transcript and the queue each show a message
 * only while the others do not. Lookups never send anything.
 */
export function useSessionDelivery({
  app,
  sessionId,
  selection,
  composer,
  refreshDraft,
  online,
  draftKey,
  latest,
}: {
  app: RemoteApp;
  sessionId: string;
  selection?: Selection;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  /** The Session is open on this connection and accepts input. */
  online: boolean;
  draftKey?: string;
  latest?: ShowLatest;
}): { inputs: PendingInputs; send(): Promise<void> } {
  const session = selection?.phase === "ready" ? selection.session : undefined;
  const lastTurn = session?.turns.at(-1);
  const optimistic = selection?.session?.optimistic;
  useLayoutEffect(() => {
    if (composer.project(new Set(optimistic?.map((input) => input.clientMessageId))))
      refreshDraft();
  }, [composer, composer.sending, composer.deliveryUncertain, optimistic, refreshDraft]);

  const items = session?.visibleItems;
  useEffect(() => {
    const ids = items?.flatMap((item) =>
      item.type === "userMessage" && item.clientMessageId ? [item.clientMessageId] : [],
    );
    if (ids?.length && composer.recorded(new Set(ids))) refreshDraft();
  }, [
    composer,
    composer.sending,
    composer.deliveryUncertain,
    composer.awaiting.length,
    items,
    refreshDraft,
  ]);

  useEffect(() => {
    if (composer.reconcile(app, sessionId)) refreshDraft();
  }, [
    composer,
    app.chat,
    app.turnQueue,
    app.activeSessionId,
    sessionId,
    refreshDraft,
    composer.sending,
    composer.unsent.length,
    composer.awaiting.length,
  ]);

  // An open question is asked again on every connection and whenever a turn
  // moves on. It does not wait for a turn to end: the Host may have refused
  // the message, and then no turn ever comes from it.
  useEffect(() => {
    if (online) void composer.verify(app.checkDelivery, "session", sessionId, refreshDraft);
  }, [
    composer,
    composer.deliveryUncertain,
    composer.awaiting.length,
    online,
    lastTurn?.turnId,
    lastTurn?.status,
    sessionId,
    app.checkDelivery,
    refreshDraft,
  ]);

  const queued = sessionQueueView(app, sessionId)?.entries;
  const inputs: PendingInputs = {
    elsewhere: (id, status) =>
      composer.holds(id) ||
      (status === "unknown" && !!queued?.some((entry) => entry.clientMessageId === id)),
    awaiting: composer.awaiting,
    ...(online &&
      composer.awaiting.length > 0 && {
        verify: () => void composer.verify(app.checkDelivery, "session", sessionId, refreshDraft),
      }),
  };
  return {
    inputs,
    send() {
      // The person wants to see what they just sent, wherever they were reading.
      latest?.current?.();
      return composer.send(
        app.sendChat,
        sessionId,
        refreshDraft,
        app.permissionMode,
        "session",
        draftKey,
      );
    },
  };
}
