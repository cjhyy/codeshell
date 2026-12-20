import { randomUUID } from "node:crypto";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  isStreamDelta,
  OutputDeltaJournal,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";

/** Where a CLI room's output came from: its own driver, or the CLI's transcript file. */
export type RoomOutputChannel = "roomAgent" | "fileTracker";

export interface RoomJournalOptions {
  /** The sessions root that holds `room-<id>`. */
  root: string;
  sessionId: string;
  channel: RoomOutputChannel;
  /** Live publication of each event, durable ones with their cursor. */
  publish(event: StreamEvent): void;
  /** Writing stopped; the room keeps running and the reason is reported once. */
  failed?(error: unknown): void;
}

/**
 * The output journal of one CLI room Session. Every provider event is written
 * here before the room driver lowers it to room messages, so history and the
 * live view read the same items a native or external-runtime Session has.
 * Item ids are the CLI's own (`itemSource.itemId`), so the same message from
 * the room driver and from the transcript follower is one item.
 */
export class RoomSessionJournal {
  private deltas?: OutputDeltaJournal;
  private broken = false;
  private readonly producer = { kind: "host" as const, id: randomUUID() };

  constructor(private readonly options: RoomJournalOptions) {}

  get sessionId(): string {
    return this.options.sessionId;
  }

  /** One provider turn, opened by the user's message. */
  turn(input: { text: string; clientMessageId?: string }): RoomJournalTurn {
    return new RoomJournalTurn(this, input);
  }

  write(raw: StreamEvent): void {
    if (this.broken) return;
    const event = this.prepare(raw);
    try {
      const deltas = this.open();
      if (isStreamDelta(event)) return deltas.push(event);
      this.options.publish({ ...event, outputCursor: deltas.commitWith(event) });
    } catch (error) {
      this.fail(error);
    }
  }

  /** Make streamed text durable now, as a lifecycle fence would. */
  flush(): void {
    if (this.broken || !this.deltas?.hasPending) return;
    try {
      this.deltas.flush();
    } catch (error) {
      this.fail(error);
    }
  }

  private open(): OutputDeltaJournal {
    if (this.deltas) return this.deltas;
    const journal = new SessionOutputJournal(
      this.options.root,
      this.options.sessionId,
      this.producer,
    );
    return (this.deltas = new OutputDeltaJournal({
      commit: (batch) => journal.appendBatch(batch),
      publish: (event) => this.options.publish(event),
      failed: (error) => this.fail(error),
    }));
  }

  private prepare(event: StreamEvent): StreamEvent {
    const source = event.itemSource;
    return {
      ...event,
      ...(typeof event.timestamp === "number" ? {} : { timestamp: Date.now() }),
      ...(source && source.channel !== "native"
        ? { itemSource: { ...source, channel: this.options.channel } }
        : {}),
    };
  }

  private fail(error: unknown): void {
    if (this.broken) return;
    this.broken = true;
    this.options.failed?.(error);
  }
}

/**
 * A provider turn's run in the room Session: its start, its events, one
 * terminal. Nothing is written until the provider reports something, so an
 * input the provider never took leaves no turn behind.
 */
export class RoomJournalTurn {
  readonly runId = randomUUID();
  private opened = false;
  private ended = false;

  constructor(
    private readonly journal: RoomSessionJournal,
    private readonly input: { text: string; clientMessageId?: string },
  ) {}

  observe(event: StreamEvent): void {
    // The room opens this run itself; a provider's own start would open another.
    if (this.ended || event.type === "session_started") return;
    this.open();
    if (event.type === "turn_complete") this.ended = true;
    this.journal.write({ ...event, runId: this.runId });
  }

  /** Close a run the provider never ended, so the turn does not stay open. */
  finish(reason: Extract<StreamEvent, { type: "turn_complete" }>["reason"]): void {
    if (this.ended) return;
    this.open();
    this.ended = true;
    this.journal.write({ type: "turn_complete", reason, runId: this.runId });
  }

  private open(): void {
    if (this.opened) return;
    this.opened = true;
    const { text, clientMessageId } = this.input;
    const origin = clientMessageId ? { clientMessageId } : {};
    this.journal.write({
      type: "session_started",
      sessionId: this.journal.sessionId,
      promptTokens: 0,
      runId: this.runId,
      ...origin,
    });
    this.journal.write({ type: "session_user_message", text, runId: this.runId, ...origin });
  }
}
