/**
 * Streamed deltas go to live subscribers at once and without a cursor. The
 * Session output journal keeps one merged record per contiguous run of
 * deltas, written together with the next durable event, or on a bounded
 * timer followed by a live `output_checkpoint` carrying the new cursor.
 *
 * Replaying one merged text/thinking delta folds to the same state as the
 * run it replaces; tool argument deltas already carry the complete
 * arguments so far, so only the newest one per call is kept.
 */
import type { StreamEvent } from "../types.js";

import { isRetriableOutputFailure } from "./output-journal-records.js";

type Delta = Extract<
  StreamEvent,
  { type: "text_delta" | "thinking_delta" | "tool_use_args_delta" }
>;

export function isStreamDelta(event: StreamEvent): event is Delta {
  return (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "tool_use_args_delta"
  );
}

/** One merged record stays well under the journal's single-event chunking. */
const MAX_RUN_BYTES = 64 * 1024;
/** A multi-event append is bounded at 256 KiB and 64 events by the journal. */
const MAX_BATCH_BYTES = 192 * 1024;
const MAX_BATCH_EVENTS = 64;
export const OUTPUT_DELTA_FLUSH_MS = 1000;
/** Timed flushes that may fail in a row before the run is told. */
const MAX_DEFERRED_FLUSHES = 5;

function sameRun(a: Delta, b: Delta): boolean {
  if (a.type !== b.type || a.agentId !== b.agentId) return false;
  if (a.runId !== b.runId || a.clientMessageId !== b.clientMessageId) return false;
  if (
    a.itemSource?.channel !== b.itemSource?.channel ||
    a.itemSource?.itemId !== b.itemSource?.itemId ||
    a.itemSource?.blockIndex !== b.itemSource?.blockIndex
  )
    return false;
  if (a.type === "tool_use_args_delta")
    return a.toolCallId === (b as Extract<Delta, { type: "tool_use_args_delta" }>).toolCallId;
  return true;
}

function deltaBytes(event: Delta): number {
  return event.type === "tool_use_args_delta"
    ? Buffer.byteLength(JSON.stringify(event.args))
    : Buffer.byteLength(event.text);
}

export class OutputDeltaJournal {
  private pending: { event: Delta; bytes: number }[] = [];
  private pendingBytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private deferred = 0;

  constructor(
    private readonly options: {
      /**
       * Durable append; returns one cursor per event, in order. With `retried`
       * a retriable failure is not final: the text is kept and sent again.
       */
      commit(events: StreamEvent[], retried?: boolean): string[];
      /** Live delivery to subscribers. */
      publish(event: StreamEvent): void;
      /** A timer flush failed for good; the commit wrapper has already fenced storage. */
      failed?(error: unknown): void;
      flushMs?: number;
    },
  ) {}

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** Publish a delta live now; journal it later as part of its merged run. */
  push(event: Delta): void {
    // Buffer before publishing: a consumer exception must not lose the text.
    this.buffer(event);
    try {
      this.options.publish({ ...event, outputCursor: undefined });
    } finally {
      // A bound flush follows the live delta, so its checkpoint covers it.
      this.afterGrow();
    }
  }

  private buffer(event: Delta): void {
    const bytes = deltaBytes(event);
    const last = this.pending.at(-1);
    if (last && sameRun(last.event, event)) {
      if (event.type === "tool_use_args_delta") {
        this.pendingBytes += bytes - last.bytes;
        last.event = { ...event, timestamp: last.event.timestamp ?? event.timestamp };
        last.bytes = bytes;
        return;
      }
      if (last.bytes + bytes <= MAX_RUN_BYTES) {
        const merged = last.event as Extract<Delta, { type: "text_delta" | "thinking_delta" }>;
        const tokens =
          merged.type === "text_delta" &&
          (merged.tokens !== undefined ||
            (event as Extract<Delta, { type: "text_delta" }>).tokens !== undefined)
            ? (merged.tokens ?? 0) + ((event as Extract<Delta, { type: "text_delta" }>).tokens ?? 0)
            : undefined;
        last.event = {
          ...merged,
          text: merged.text + (event as typeof merged).text,
          ...(tokens !== undefined ? { tokens } : {}),
        } as Delta;
        last.bytes += bytes;
        this.pendingBytes += bytes;
        return;
      }
    }
    this.pending.push({ event: { ...event, outputCursor: undefined }, bytes });
    this.pendingBytes += bytes;
  }

  /**
   * Commit a durable event, preceded by every pending merged run in the same
   * append when the batch bounds allow. Returns the event's own cursor.
   */
  commitWith(event: StreamEvent): string {
    if (!this.pending.length) return this.options.commit([event])[0];
    const eventBytes = Buffer.byteLength(JSON.stringify(event));
    if (
      this.pending.length + 1 <= MAX_BATCH_EVENTS &&
      this.pendingBytes + eventBytes <= MAX_BATCH_BYTES
    ) {
      const events = this.take();
      const cursors = this.options.commit([...events, event]);
      return cursors[cursors.length - 1];
    }
    this.commitPending(false);
    return this.options.commit([event])[0];
  }

  /** Make pending runs durable and tell live subscribers where they end. */
  flush(): void {
    const checkpoint = this.commitPending(true);
    if (checkpoint) this.options.publish(checkpoint);
  }

  private afterGrow(): void {
    if (this.pending.length >= MAX_BATCH_EVENTS || this.pendingBytes >= MAX_BATCH_BYTES)
      this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      let checkpoint: StreamEvent | undefined;
      const kept = { pending: this.pending, bytes: this.pendingBytes };
      const retried = this.deferred < MAX_DEFERRED_FLUSHES;
      try {
        checkpoint = this.commitPending(true, retried);
        this.deferred = 0;
      } catch (error) {
        // Nothing durable waits on this text yet. Keep it for the next flush.
        if (retried && isRetriableOutputFailure(error)) {
          this.deferred++;
          this.pending = kept.pending;
          this.pendingBytes = kept.bytes;
          this.schedule();
          return;
        }
        this.options.failed?.(error);
        return;
      }
      // A consumer failure is not a storage failure; the commit stands.
      try {
        if (checkpoint) this.options.publish(checkpoint);
      } catch {
        /* the next live event reaches the consumer again */
      }
    }, this.options.flushMs ?? OUTPUT_DELTA_FLUSH_MS);
    this.timer.unref?.();
  }

  private take(): StreamEvent[] {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const events = this.pending.map(({ event }) => event);
    this.pending = [];
    this.pendingBytes = 0;
    return events;
  }

  private commitPending(checkpoint: boolean, retried = false): StreamEvent | undefined {
    const events = this.take();
    if (!events.length) return undefined;
    const cursors = this.options.commit(events, retried);
    if (!checkpoint) return undefined;
    const last = events[events.length - 1] as Delta;
    return {
      type: "output_checkpoint",
      ...(last.agentId ? { agentId: last.agentId } : {}),
      outputCursor: cursors[cursors.length - 1],
    };
  }
}
