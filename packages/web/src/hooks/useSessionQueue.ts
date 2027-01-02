import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { useEffect, useMemo, useRef, useState } from "react";
import { remotePlatform } from "../lib/platform.js";
import { MobileInputNotSent } from "./mobileSessionReads.js";
import { SessionQueue, type QueueItem, type QueueSnapshot, type SessionClient } from "../session/client.js";

type Delivery = "delivered" | "unconfirmed";
type Binding = { queue: SessionQueue; state: QueueSnapshot };
type WorkQueue = {
  state?: QueueSnapshot;
  display?: MobileTurnQueueState;
  guideRunId?: string;
  guideQueued?: () => void;
  selected(sessionId: string): void;
  /**
   * Read the queue and return the one call that adds this message to it, or
   * nothing when the Host has no queue. A rejection means nothing was sent.
   * `resend`: a person is sending a missing message again under its own key.
   */
  prepare(
    sessionId: string,
    key: string,
    text: string,
    input: object,
    resend?: boolean,
    guideRunId?: string,
  ): Promise<(() => Promise<void>) | undefined>;
  edit(action: (queue: SessionQueue) => Promise<void>): void;
  copyText(id: string): Promise<string>;
  clear(): void;
};

function displayQueue(snapshot: QueueSnapshot): MobileTurnQueueState {
  return {
    target: { kind: "session", sessionId: snapshot.sessionId },
    ...(snapshot.hostDispatch && { hostDispatch: true as const }),
    epoch: snapshot.generation,
    revision: snapshot.version,
    paused: snapshot.paused ? "stopped" : undefined,
    entries: snapshot.items.map((i) => ({
      id: i.id,
      clientMessageId: i.inputId,
      text: i.text,
      createdAt: i.createdAt,
      ownDevice: i.mine,
      attachments: Array.isArray(i.payload?.attachments)
        ? i.payload.attachments.flatMap((a) => {
            if (!a || typeof a !== "object" || Array.isArray(a)) return [];
            const { name, size, mime, clientId } = a;
            return typeof name === "string" &&
              typeof size === "number" &&
              typeof clientId === "string" &&
              typeof mime === "string"
              ? [{ clientId, name, size, mime }]
              : [];
          })
        : [],
      status:
        i.status === "unconfirmed" && i.wait !== "insert"
          ? "uncertain"
          : i.status === "rejected" ? "failed" : "queued",
      held: i.held,
      copyable: i.copyable,
      wait: i.wait,
      removable: i.removable,
      retryable: i.retryable,
    })),
  };
}

/** A selected, authorized work session. No room state, no offline spool.
 * Only older queues need a live client to claim and submit the head. */
export function useSessionQueue(
  client: SessionClient | undefined,
  sessionId: string | undefined,
  blocked: boolean,
  running: boolean,
  deliver: (entry: QueueItem) => Promise<Delivery>,
  failed: () => void,
): WorkQueue {
  const current = useRef<SessionQueue | undefined>(undefined);
  const [view, setView] = useState<Binding>();
  const latest = useRef({ blocked, running, deliver, failed, sessionId, client });
  latest.current = { blocked, running, deliver, failed, sessionId, client };
  useEffect(() => {
    setView(undefined);
    if (!client || !sessionId) return;
    const queue = new SessionQueue(client, sessionId, state => {
      if (current.current === queue) setView(state && { queue, state });
    });
    current.current = queue;
    return () => { current.current = undefined; queue.close(); };
  }, [client, sessionId]);

  const bound = view?.queue.sessionId === sessionId && view?.queue === current.current ? view : undefined;
  const submitting = useRef(new Set<SessionQueue>()).current;
  useEffect(() => {
    const entry = bound?.state.items[0];
    if (!bound || bound.state.hostDispatch || blocked || bound.state.paused || !entry?.mine || entry.status !== "queued")
      return;
    const { queue, state } = bound;
    const currentSelection = () =>
      current.current === queue &&
      latest.current.sessionId === sessionId &&
      latest.current.client === client &&
      !latest.current.blocked &&
      (running || !latest.current.running);
    const claimHead = () => {
      if (submitting.has(queue) || queue.state !== state || !currentSelection()) return;
      // Stay quiet in the background while the last known turn is still active.
      if (running && remotePlatform().isHidden()) return;
      submitting.add(queue);
      void (async () => {
        const finish = await queue.claim(entry.id, "send");
        if (!currentSelection()) return finish("queued");
        let outcome: Delivery = "unconfirmed";
        try {
          outcome = await latest.current.deliver(entry);
        } finally {
          await finish(outcome);
        }
      })()
        .catch(() => {
          if (currentSelection() && queue.state?.items[0]?.status === "unconfirmed")
            latest.current.failed();
        })
        .finally(() => submitting.delete(queue));
    };
    // A lost idle notification can leave the last visible turn running forever.
    // The Host checks live activity, approvals, ownership and the queue version
    // atomically on claim. A timer can only ask for that claim, never replay input.
    if (!running) claimHead();
    const timer = setInterval(claimHead, 3000);
    return () => clearInterval(timer);
  }, [bound, sessionId, blocked, running, client, submitting]);

  const turn = client?.selectedSessionId === sessionId ? client?.current?.state.turns.at(-1) : undefined;
  const guideRunId = bound && !bound.state.paused && turn?.status === "inProgress" ? turn.turnId : undefined;
  const guideQueued = guideRunId && bound?.state.items.length &&
    bound.state.items.every(i => i.mine && i.status === "queued")
      ? () => edit(q => q.guide(guideRunId)) : undefined;
  async function prepare(id: string, key: string, text: string, input: object, resend = false, targetRun?: string) {
    const queue = current.current;
    if (!queue || queue.sessionId !== id || latest.current.sessionId !== id)
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
    if (!queue.state) await queue.refresh();
    if (queue !== current.current || queue.sessionId !== latest.current.sessionId)
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
    if (targetRun && (guideRunId !== targetRun || queue.state !== bound?.state))
      throw new MobileInputNotSent("mobile.notice.checkSession");
    if (queue.unsupported) return;
    if (!queue.state) throw new MobileInputNotSent("mobile.notice.queueUnread");
    const item = { id: key, inputId: key, text, payload: JSON.parse(JSON.stringify(input)) };
    return () => targetRun ? queue.guide(targetRun, item, resend) : queue.enqueue(item, undefined, resend);
  }
  function edit(action: (queue: SessionQueue) => Promise<void>) {
    if (!bound || bound.queue !== current.current || bound.state !== bound.queue.state) return failed();
    void action(bound.queue).catch(failed);
  }
  const display = useMemo(() => bound && displayQueue(bound.state), [bound]);
  function clear() {
    const ids = bound?.state.items.filter(i => i.status !== "unconfirmed").map(i => i.id) ?? [];
    edit(async q => { for (const id of ids) await q.cancel(id); });
  }
  async function copyText(id: string) {
    if (!bound || bound.queue !== current.current || bound.state !== bound.queue.state)
      throw Error("Session changed");
    const text = await bound.queue.copyText(id);
    if (bound.queue !== current.current || bound.state !== bound.queue.state)
      throw Error("Session changed");
    return text;
  }
  function selected(id: string) {
    const queue = current.current;
    if (queue?.sessionId === id && latest.current.sessionId === id) void queue.refreshIfMissing();
  }
  return { state: bound?.state, display, guideRunId, guideQueued, prepare, edit, clear, copyText, selected };
}
