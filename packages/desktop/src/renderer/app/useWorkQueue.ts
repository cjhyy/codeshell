import { SessionQueue } from "@cjhyy/code-shell-session-client";
import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import {
  type QueuedInputState,
  type QueuedItem,
  canSteerQueuedItem,
  enqueueSerialTask,
} from "../queuedInput";
import { workbenchClient } from "../session-connection";
import { workbenchDirectory } from "../workbenchDirectory";
import { isQuickChatBucket } from "../quickChatSession";
import { parsePanelBucket } from "./appUtils";
import { withdrawWork } from "./sessionControls";

type Options = {
  set: Dispatch<SetStateAction<QueuedInputState>>;
  injected: Set<string>;
  confirmed?: (bucket: string, ids: ReadonlySet<string>) => void;
  failed: () => void;
};

// One view per displayed or outstanding Session. It only shows and edits the
// queue: the Host alone decides when and how a message reaches its runtime.
class QueueView {
  readonly queue: SessionQueue;
  private readonly serial = { tail: Promise.resolve() };
  /** Messages the Host may not have yet. */
  enqueuing = 0;
  get hasBacklog() {
    return !!this.enqueuing || !!this.queue.state?.items.some((i) => i.status !== "rejected");
  }
  private closed = false;
  constructor(readonly bucket: string, sessionId: string, private options: Options) {
    this.queue = new SessionQueue(workbenchClient()!, sessionId, state => this.publish(state));
  }
  private publish(state = this.queue.state) {
    if (this.closed) return;
    const items: QueuedItem[] = [];
    for (const entry of state?.items ?? []) {
      const { id, inputId, text, mine, payload, status } = entry;
      if (mine && this.options.injected.has(id)) continue;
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
        ...(status === "unconfirmed" && entry.wait !== "insert" && { unconfirmed: true }),
        ...(entry.wait && { wait: entry.wait }),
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
  close() {
    this.closed = true;
    this.queue.close();
  }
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
      else
        await this.queue.enqueue(
          input,
          goalReplyKey ? "goal" : undefined,
          false,
          canSteerQueuedItem(item) ? "current" : undefined,
        );
    }).finally(() => {
      this.enqueuing--;
    });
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
  resume() {
    void this.queue.resume().catch(this.options.failed);
  }
  private async remove(id: string) {
    const now = () => this.queue.state?.items.find((item) => item.id === id);
    if (now()?.wait !== "insert") {
      try {
        return await this.queue.cancel(id);
      } catch (error) {
        // The Host may have handed it to the running turn meanwhile.
        await this.queue.refresh();
        if (!now()) return;
        if (now()!.wait !== "insert") throw error;
      }
    }
    // Once the turn gives it back, the Host drops it from the queue. Otherwise
    // the turn has just read it, or is about to get it: look again.
    for (let tries = 0; tries < 3 && now()?.wait === "insert"; tries++) {
      if (tries) await new Promise((resolve) => setTimeout(resolve, 300));
      await withdrawWork(this.queue.sessionId, id);
      await this.queue.refresh();
    }
  }
  cancel(id: string) {
    void enqueueSerialTask(this.serial, () => this.remove(id)).catch(this.options.failed);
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
      if (
        !view.enqueuing &&
        bucket !== active &&
        !projection[bucket]?.length &&
        !view.queue.state?.items.length
      ) {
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
