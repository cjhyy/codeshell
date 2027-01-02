/**
 * The messages a host sends into a run that is already going. They belong to
 * that run: it accepts them from the moment it owns its Session until its loop
 * stops reading, and hands back any it never read. No later run receives them.
 */
import { logger } from "../logging/logger.js";
import type { InputAttachmentMeta, StreamCallback } from "../types.js";
import {
  consumeSteerItems,
  enqueueSteerItem,
  hasSteerItem,
  removeSteerItem,
  type SteerItem,
} from "./steer-queue.js";

export interface EnqueueSteerResult {
  accepted: boolean;
  id: string;
}

/** Handed-back messages a withdrawal already on its way may still ask about. */
const RETURNED_LIMIT = 256;

export class RunSteering {
  private run?: {
    sessionId: string;
    answersOnly: boolean;
    /** Whether the conversation already contains this message. */
    hasClientMessageId(clientMessageId: string): boolean;
    items: SteerItem[];
  };
  /** Session of each message handed back, by entry id. */
  private readonly returned = new Map<string, string>();

  open(
    sessionId: string,
    hasClientMessageId: (clientMessageId: string) => boolean,
    answersOnly = false,
  ): void {
    this.run = { sessionId, hasClientMessageId, answersOnly, items: [] };
  }

  get acceptsFollowUps(): boolean {
    return this.run?.answersOnly === false;
  }

  enqueue(
    sessionId: string,
    text: string,
    id: string,
    clientMessageId?: string,
    attachments?: InputAttachmentMeta[],
    source: "input" | "answer" = "input",
  ): EnqueueSteerResult {
    const run = this.running(sessionId);
    const entryId = id || `steer-${run?.items.length ?? 0}`;
    if (!sessionId) return { accepted: false, id: entryId };
    if (!run) {
      logger.info("steer.enqueue.idle_rejected", {
        sessionId,
        id: entryId,
        clientMessageId,
        attachmentCount: attachments?.length ?? 0,
        activeRunSessionId: this.run?.sessionId ?? null,
      });
      return { accepted: false, id: entryId };
    }
    // A host that lost the reply may deliver the same message again.
    if (
      hasSteerItem(run.items, entryId, clientMessageId) ||
      (clientMessageId && run.hasClientMessageId(clientMessageId))
    ) {
      logger.info("steer.enqueue.duplicate_ignored", { sessionId, id: entryId, clientMessageId });
      return { accepted: true, id: entryId };
    }
    // A new task needs new recipients. It must not inherit the lead's current
    // selection or become part of an assignee's automatic report. Only the
    // matching question's own continuation may join this run.
    if (run.answersOnly && source !== "answer") return { accepted: false, id: entryId };
    const next = enqueueSteerItem(run.items, entryId, text, clientMessageId, attachments);
    if (next === run.items) return { accepted: false, id: entryId }; // blank text dropped
    run.items = next;
    this.returned.delete(entryId);
    logger.info("steer.enqueue.accepted", {
      sessionId,
      id: entryId,
      clientMessageId,
      attachmentCount: attachments?.length ?? 0,
      queueLength: next.length,
    });
    return { accepted: true, id: entryId };
  }

  /** True when no run read the message: it was still waiting, or already handed back. */
  withdraw(sessionId: string, id: string): boolean {
    const run = this.running(sessionId);
    if (run) {
      const { list, removed } = removeSteerItem(run.items, id);
      run.items = list;
      if (removed) return true;
    }
    return this.returned.get(id) === sessionId;
  }

  /** Everything waiting, for the turn loop's next step. */
  take(
    sessionId: string,
    source: "normal_step" | "finalize_backfill" = "normal_step",
  ): SteerItem[] {
    const run = this.running(sessionId);
    if (!run?.items.length) return [];
    const { drained, rest } = consumeSteerItems(run.items);
    run.items = rest;
    logger.info("steer.consume.drained", {
      sessionId,
      source,
      count: drained.length,
      ids: drained.map((item) => item.id),
      clientMessageIds: drained.flatMap((item) =>
        item.clientMessageId ? [item.clientMessageId] : [],
      ),
      queueLength: rest.length,
    });
    return drained;
  }

  /** Put failed preparation back ahead of messages queued while it was being prepared. */
  restore(sessionId: string, items: SteerItem[]): void {
    const run = this.running(sessionId);
    if (run) run.items = [...items, ...run.items];
  }

  /** The run reads no more. Reports what it never read before its `turn_complete`. */
  close(publish: StreamCallback | undefined): void {
    const run = this.run;
    this.run = undefined;
    if (!run?.items.length) return;
    const items = run.items.map(({ id, clientMessageId }) => ({
      id,
      ...(clientMessageId && { clientMessageId }),
    }));
    for (const { id } of items) this.returned.set(id, run.sessionId);
    while (this.returned.size > RETURNED_LIMIT)
      this.returned.delete(this.returned.keys().next().value!);
    logger.info("steer.undelivered", { sessionId: run.sessionId, ids: items.map(({ id }) => id) });
    try {
      publish?.({ type: "steer_undelivered", sessionId: run.sessionId, items });
    } catch (error) {
      // The run's own result still has to be reported.
      logger.warn("steer.undelivered.publish_failed", {
        sessionId: run.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private running(sessionId: string) {
    return this.run?.sessionId === sessionId ? this.run : undefined;
  }
}
