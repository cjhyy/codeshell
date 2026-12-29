import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { useEffect, useMemo, useRef, useState } from "react";
import { MobileInputNotSent } from "./mobileSessionReads.js";
import { SessionQueue, type QueueItem, type QueueSnapshot, type SessionClient } from "../session/client.js";

type Delivery = "delivered" | "unconfirmed";
type Binding = { queue: SessionQueue; state: QueueSnapshot };
type WorkQueue = {
  state?: QueueSnapshot;
  display?: MobileTurnQueueState;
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
  ): Promise<(() => Promise<void>) | undefined>;
  edit(action: (queue: SessionQueue) => Promise<void>): void;
  copyText(id: string): Promise<string>;
  clear(): void;
};

function displayQueue(snapshot: QueueSnapshot): MobileTurnQueueState {
  return {
    target: { kind: "session", sessionId: snapshot.sessionId },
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
        i.status === "unconfirmed" ? "uncertain" : i.status === "rejected" ? "failed" : "queued",
      held: i.held,
      copyable: i.copyable,
      removable: i.removable,
      retryable: i.retryable,
    })),
  };
}

/** A selected, authorized work session. No room state, no offline spool.
 * Each submission stays on the connection and principal that claimed it. */
export function useSessionQueue(
  client: SessionClient | undefined,
  sessionId: string | undefined,
  busy: boolean,
  deliver: (entry: QueueItem) => Promise<Delivery>,
  failed: () => void,
): WorkQueue {
  const current = useRef<SessionQueue | undefined>(undefined);
  const [view, setView] = useState<Binding>();
  const [revision, wake] = useState(0);
  const latest = useRef({ busy, deliver, failed, sessionId, client });
  latest.current = { busy, deliver, failed, sessionId, client };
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
    if (!bound || busy || bound.state.paused || !entry?.mine || entry.status !== "queued") return;
    const { queue, state } = bound;
    if (submitting.has(queue) || queue.state !== state) return;
    const currentSelection = () => current.current === queue && latest.current.sessionId === sessionId &&
      latest.current.client === client && !latest.current.busy;
    submitting.add(queue);
    void (async () => {
      const finish = await queue.claim(entry.id, "send");
      if (!currentSelection()) return finish("queued");
      let outcome: Delivery = "unconfirmed";
      try { outcome = await latest.current.deliver(entry); }
      finally { await finish(outcome); }
    })().catch(() => {
      if (currentSelection() && queue.state?.items[0]?.status === "unconfirmed") latest.current.failed();
    }).finally(() => {
      submitting.delete(queue);
      if (current.current === queue && state !== queue.state) wake(n => n + 1);
    });
    // A busy Host can outlive its last visible turn. Recheck the head, never retry a submit.
    const timer = setInterval(() => {
      if (currentSelection() && !submitting.has(queue)) wake(n => n + 1);
    }, 3000);
    return () => clearInterval(timer);
  }, [bound, sessionId, busy, revision, client, submitting]);

  async function prepare(id: string, key: string, text: string, input: object, resend = false) {
    const queue = current.current;
    if (!queue || queue.sessionId !== id || latest.current.sessionId !== id)
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
    if (!queue.state) await queue.refresh();
    if (queue !== current.current || queue.sessionId !== latest.current.sessionId)
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
    if (queue.unsupported) return;
    if (!queue.state) throw new MobileInputNotSent("mobile.notice.queueUnread");
    const item = { id: key, inputId: key, text, payload: JSON.parse(JSON.stringify(input)) };
    return () => queue.enqueue(item, undefined, resend);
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
  return { state: bound?.state, display, prepare, edit, clear, copyText };
}
