import { SessionQueue } from "@cjhyy/code-shell-session-client";
import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { type QueuedInputState, type QueuedItem, enqueueSerialTask } from "../queuedInput";
import { workbenchClient } from "../session-connection";
import { workbenchDirectory } from "../workbenchDirectory";
import { isQuickChatBucket } from "../quickChatSession";
import { parsePanelBucket } from "./appUtils";
import { offerWork } from "./sessionControls";

type Resolve = Awaited<ReturnType<SessionQueue["claim"]>>;
type Options = {
  set: Dispatch<SetStateAction<QueuedInputState>>;
  injected: Set<string>;
  /** The Host lists an offered message as waiting again: its run never read it. */
  returned: (id: string) => void;
  confirmed?: (bucket: string, ids: ReadonlySet<string>) => void;
  failed: () => void;
  wake: () => void;
};

// One view per displayed or outstanding Session. Discarding a view never
// cancels a Host entry. A claim token is kept only for its originating call.
class QueueView {
  readonly queue: SessionQueue;
  private readonly tokens = new Map<string, Resolve>();
  private readonly serial = { tail: Promise.resolve() };
  private retry?: ReturnType<typeof setTimeout>;
  /** Messages the Host may not have yet. */
  enqueuing = 0;
  get hasBacklog() { return !!this.enqueuing || !!this.queue.state?.items.some(i => i.status !== "rejected"); }
  get occupied() { return this.sending || this.enqueuing || this.tokens.size; }
  private sending = false;
  private closed = false;
  constructor(readonly bucket: string, sessionId: string, private options: Options) {
    this.queue = new SessionQueue(workbenchClient()!, sessionId, state => this.publish(state));
  }
  private publish(state = this.queue.state) {
    if (this.closed) return;
    // The Host can merge multiple unread offers into one guided message.
    // Tokens for absorbed entries are no longer valid.
    for (const id of this.tokens.keys()) {
      if (!state?.items.some(item => item.id === id)) {
        this.tokens.delete(id);
        this.options.returned(id);
      }
    }
    const items: QueuedItem[] = [];
    for (const entry of state?.items ?? []) {
      const { id, inputId, text, mine, payload, status } = entry;
      if (mine && this.options.injected.has(id)) continue;
      if (status === "queued" && this.tokens.delete(id)) this.options.returned(id);
      const data = payload as
        | Pick<QueuedItem, "goalReplyKey" | "attachments" | "displayText" | "suppressGoal">
        | undefined;
      items.push({
        id,
        text,
        clientMessageId: inputId,
        hostQueued: true,
        ...(!mine && { otherSender: true }),
        ...(state?.paused && { paused: true }),
        ...(status === "rejected" && { rejected: true }),
        ...(status === "unconfirmed" && !this.tokens.has(id) && { unconfirmed: true }),
        held: entry.held,
        copyable: entry.copyable,
        removable: entry.removable,
        retryable: entry.retryable,
        ...(data?.displayText && { displayText: data.displayText }),
        ...(data?.attachments && { attachments: data.attachments }),
        ...(data?.suppressGoal === true && { suppressGoal: true }),
        ...(data?.goalReplyKey && { goalReplyKey: data.goalReplyKey }),
      });
    }
    if (state) this.options.confirmed?.(this.bucket, new Set(state.items.filter(i => i.mine).map(i => i.inputId)));
    this.options.set(prev => {
      const before = prev[this.bucket] ?? [];
      if (!items.length && !before.some(i => i.hostQueued)) return prev;
      const next = { ...prev };
      const list = [...before.filter(i => !i.hostQueued && !items.some(e => e.id === i.id)), ...items];
      if (list.length) next[this.bucket] = list;
      else delete next[this.bucket];
      return next;
    });
  }
  close() { this.closed = true; clearTimeout(this.retry); this.queue.close(); }
  guide(expectedRunId: string) {
    const shown = this.queue.state;
    void enqueueSerialTask(this.serial, () => {
      if (!shown || shown !== this.queue.state) throw Error("Queue changed before guide");
      return this.queue.guide(expectedRunId);
    }).catch(this.options.failed);
  }
  enqueue(item: QueuedItem, guideRunId?: string) {
    const {
      id,
      clientMessageId: inputId,
      text,
      displayText,
      attachments,
      goalReplyKey,
      suppressGoal,
    } = item;
    this.enqueuing++;
    return enqueueSerialTask(this.serial, async () => {
      const input = { id, inputId, text,
        payload: JSON.parse(JSON.stringify({ displayText, attachments, goalReplyKey, suppressGoal })),
      };
      if (guideRunId) await this.queue.guide(guideRunId, input);
      else await this.queue.enqueue(input, goalReplyKey ? "goal" : undefined);
    }).finally(() => { this.enqueuing--; });
  }
  resend(id: string) {
    void this.queue.retry(id).catch(this.options.failed);
  }
  pause() {
    if (!this.hasBacklog) return;
    void enqueueSerialTask(this.serial, () => this.queue.pause()).catch(this.options.failed);
  }
  moveUp(id: string) {
    const index = this.queue.state?.items.findIndex(i => i.id === id) ?? -1;
    if (index > 0) void this.queue.move(id, index - 1).catch(this.options.failed);
  }
  resume() { void this.queue.resume().catch(this.options.failed); }
  cancel(id: string, withdrawn = false) {
    void enqueueSerialTask(this.serial, async () => {
      const resolve = this.tokens.get(id);
      if (withdrawn && resolve) {
        this.tokens.delete(id);
        await resolve("withdrawn").catch(async () => {
          // Its run may have ended, which put it back in the queue.
          await this.queue.refresh();
          await this.queue.cancel(id);
        });
      } else await this.queue.cancel(id);
    }).catch(this.options.failed);
  }
  settle(id: string, result: Parameters<Resolve>[0]) {
    const resolve = this.tokens.get(id);
    if (!resolve) return;
    this.tokens.delete(id);
    void resolve(result).catch(() => void this.queue.refresh());
  }
  async offer(item: QueuedItem, turn: string, queueOnly: boolean) {
    let result = "queued";
    await enqueueSerialTask(this.serial, async () => {
      const resolve = await this.queue.claim(item.id, "offer");
      this.tokens.set(item.id, resolve);
      result = "unknown";
      const kind = await offerWork(this.queue.sessionId, turn, item, queueOnly);
      result = kind;
      if (kind === "pending" && !this.options.injected.has(item.id)) {
        this.publish();
        return;
      }
      this.tokens.delete(item.id);
      await resolve(kind === "inserted" || this.options.injected.has(item.id) ? "delivered" :
        kind === "queued" || kind === "stale" ? "queued" : "unconfirmed");
    }).catch(() => void this.queue.refresh());
    return result;
  }
  send(item: QueuedItem, start: (accepted: () => void, unsent: () => void) => Promise<void>) {
    if (this.queue.state?.hostDispatch || this.sending || this.retry || this.closed) return;
    this.sending = true;
    void this.queue.claim(item.id, "send").then(async resolve => {
      if (this.closed) return;
      this.tokens.set(item.id, resolve);
      try {
        await start(() => this.settle(item.id, "delivered"), () => this.settle(item.id, "queued"));
      } finally {
        this.settle(item.id, "unconfirmed");
      }
    }).catch(() => {
      // Only the unclaimed head is eligible. A lost claim reply leaves an
      // uncertain entry in storage, never a replayable submission.
      if (!this.closed) this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.queue.refresh().then(() => { if (!this.closed) this.options.wake(); });
      }, 2000);
    }).finally(() => {
      this.sending = false;
      if (!this.closed && !this.retry) this.options.wake();
    });
  }
  acknowledge() {
    for (const id of this.tokens.keys())
      if (this.options.injected.has(id)) this.settle(id, "delivered");
  }
}

export function useWorkQueue(active: string, projection: QueuedInputState, options: Options) {
  const transferring = useRef(new Set<string>()).current;
  const views = useRef(new Map<string, QueueView>()).current;
  const open = (bucket: string) => {
    const client = workbenchClient();
    if (!client || isQuickChatBucket(bucket)) return;
    const { projectId, sessionId } = parsePanelBucket(bucket);
    const row = workbenchDirectory.project(projectId).sessions.find(r => r.id === sessionId);
    if (!sessionId || !row || row.pendingFirstRun || row.archived || client.isRevoked(sessionId)) return;
    let view = views.get(bucket);
    if (!view) {
      view = new QueueView(bucket, sessionId, options);
      views.set(bucket, view);
    }
    return view;
  };
  useEffect(() => {
    open(active);
    for (const [bucket, items] of Object.entries(projection)) {
      for (const item of items) {
        if (!item.awaitingRegistration || transferring.has(item.id)) continue;
        const view = open(bucket);
        if (!view) continue;
        transferring.add(item.id);
        void view.enqueue(item).catch(() => {
          options.failed();
          options.set(prev => ({
            ...prev,
            [bucket]: (prev[bucket] ?? []).map(i => i.id === item.id && !i.hostQueued
              ? { ...i, awaitingRegistration: undefined, unconfirmed: true } : i),
          }));
        }).finally(() => transferring.delete(item.id));
      }
    }
    for (const [bucket, view] of views) {
      view.acknowledge();
      if (!view.occupied && bucket !== active && !projection[bucket]?.length && !view.queue.state?.items.length) {
        view.close();
        views.delete(bucket);
      }
    }
  });
  useEffect(() => () => {
    for (const v of views.values()) v.close();
    views.clear();
  }, [views]);
  return { open, get: (bucket: string) => views.get(bucket) };
}
