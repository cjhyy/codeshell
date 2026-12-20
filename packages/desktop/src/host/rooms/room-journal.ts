import { randomUUID } from "node:crypto";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  isStreamDelta,
  OutputDeltaJournal,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";

import {
  boundedTerminalText,
  EXTERNAL_TERMINAL_TEXT_MAX,
} from "../../shared/external-terminal-text.js";

/** Where a CLI room's output came from: its own driver, or the CLI's transcript file. */
export type RoomOutputChannel = "roomAgent" | "fileTracker";

export interface RoomJournalOptions {
  /** The sessions root that holds `room-<id>`. */
  root: string;
  sessionId: string;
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
 * the room driver and from the transcript follower is one item. One instance
 * serves one room: its driver and its transcript follower share the writer.
 */
export class RoomSessionJournal {
  private deltas?: OutputDeltaJournal;
  private broken = false;
  private readonly producer = { kind: "host" as const, id: randomUUID() };
  /** CLI item ids the room driver journaled; the follower never repeats them. */
  private readonly driven = new Map<string, true>();
  /** Prompts the room driver sent; the CLI echoes them into its transcript. */
  private readonly prompts: { text: string; at: number }[] = [];
  private readonly replies = { roomAgent: new RoomReply(), fileTracker: new RoomReply() };
  private follower?: RoomTranscriptJournal;

  constructor(private readonly options: RoomJournalOptions) {}

  get sessionId(): string {
    return this.options.sessionId;
  }

  /** One provider turn, opened by the user's message. */
  turn(input: { text: string; clientMessageId?: string }): RoomJournalTurn {
    // The driver takes over: an observed turn left open ends here.
    this.follower?.close();
    return new RoomJournalTurn(this, input);
  }

  /** The writer for what the CLI's own transcript file shows. */
  transcript(): RoomTranscriptJournal {
    return (this.follower ??= new RoomTranscriptJournal(this));
  }

  /** @internal The driver sent this prompt; its transcript echo is not a new turn. */
  prompted(text: string): void {
    this.prompts.push({ text: text.trim(), at: Date.now() });
    if (this.prompts.length > 16) this.prompts.shift();
  }

  /** @internal Consume the driver's prompt this transcript prompt echoes. */
  echoed(text: string): boolean {
    const cutoff = Date.now() - 10 * 60_000;
    while (this.prompts.length && this.prompts[0]!.at < cutoff) this.prompts.shift();
    const index = this.prompts.findIndex((prompt) => prompt.text === text.trim());
    if (index < 0) return false;
    this.prompts.splice(index, 1);
    return true;
  }

  /** @internal The driver already journaled this CLI item. */
  driverWrote(event: StreamEvent): boolean {
    const key = itemKey(event);
    return key !== undefined && this.driven.has(key);
  }

  write(raw: StreamEvent, channel: RoomOutputChannel): void {
    if (this.broken) return;
    const event = this.prepare(this.replies[channel].observe(raw), channel);
    const key = channel === "roomAgent" ? itemKey(event) : undefined;
    if (key !== undefined) {
      this.driven.delete(key);
      this.driven.set(key, true);
      if (this.driven.size > 4096) this.driven.delete(this.driven.keys().next().value!);
    }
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

  private prepare(event: StreamEvent, channel: RoomOutputChannel): StreamEvent {
    const source = event.itemSource;
    return {
      ...event,
      ...(typeof event.timestamp === "number" ? {} : { timestamp: Date.now() }),
      ...(source && source.channel !== "native" ? { itemSource: { ...source, channel } } : {}),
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
    if (event.type === "turn_complete" && event.agentId === undefined) this.ended = true;
    this.journal.write({ ...event, runId: this.runId }, "roomAgent");
  }

  /** Close a run the provider never ended, so the turn does not stay open. */
  finish(reason: Extract<StreamEvent, { type: "turn_complete" }>["reason"]): void {
    if (this.ended) return;
    this.open();
    this.ended = true;
    this.journal.write({ type: "turn_complete", reason, runId: this.runId }, "roomAgent");
  }

  private open(): void {
    if (this.opened) return;
    this.opened = true;
    const { text, clientMessageId } = this.input;
    const origin = clientMessageId ? { clientMessageId } : {};
    this.journal.prompted(text);
    const runId = this.runId;
    const started = { type: "session_started" as const, promptTokens: 0, runId, ...origin };
    this.journal.write({ ...started, sessionId: this.journal.sessionId }, "roomAgent");
    this.journal.write({ type: "session_user_message", text, runId, ...origin }, "roomAgent");
  }
}

/**
 * What an observed CLI's transcript file adds to the room Session. A prompt
 * opens a turn, the CLI's turn end closes it. A prompt the room driver sent,
 * and any item the driver already journaled, are the same content again and
 * are not written twice.
 */
export class RoomTranscriptJournal {
  private runId?: string;
  /** Items this follower started, so a replayed record does not start them again. */
  private readonly started = new Map<string, true>();

  constructor(private readonly journal: RoomSessionJournal) {}

  write(events: readonly StreamEvent[]): void {
    for (const event of events) {
      if (event.type === "session_user_message") {
        if (this.journal.echoed(event.text)) continue;
        this.close();
        this.open(event);
      } else if (event.type === "turn_complete" && event.agentId === undefined) {
        if (this.runId === undefined) continue;
        this.journal.write({ ...event, runId: this.runId }, "fileTracker");
        this.runId = undefined;
      } else if (!this.journal.driverWrote(event) && this.first(event)) {
        const runId = this.runId ?? this.open();
        this.journal.write({ ...event, runId }, "fileTracker");
      }
    }
  }

  /** End an observed turn whose end the file never showed. */
  close(): void {
    if (this.runId === undefined) return;
    this.journal.write(
      { type: "turn_complete", reason: "completed", runId: this.runId },
      "fileTracker",
    );
    this.runId = undefined;
  }

  /** Text and tool starts are whole records here; a second one is the same record again. */
  private first(event: StreamEvent): boolean {
    const key = itemKey(event);
    if (key === undefined || event.type === "tool_result") return true;
    const seen = `${event.type}\u0000${key}`;
    if (this.started.has(seen)) return false;
    this.started.set(seen, true);
    if (this.started.size > 4096) this.started.delete(this.started.keys().next().value!);
    return true;
  }

  private open(prompt?: Extract<StreamEvent, { type: "session_user_message" }>): string {
    const runId = (this.runId = randomUUID());
    const sessionId = this.journal.sessionId;
    this.journal.write(
      { type: "session_started", sessionId, promptTokens: 0, runId },
      "fileTracker",
    );
    if (prompt) this.journal.write({ ...prompt, runId }, "fileTracker");
    return runId;
  }
}

/** The fold's id for a CLI item, when the event names one. */
function itemKey(event: StreamEvent): string | undefined {
  const source = event.itemSource;
  if (!source?.itemId || source.channel === "native") return undefined;
  return source.blockIndex === undefined
    ? source.itemId
    : `${source.itemId}:block:${source.blockIndex}`;
}

/** CLI terminals normally carry only a reason. Mark just the last top-level
 * message block after the last tool, preserving the full journaled deltas. */
class RoomReply {
  private key?: string;
  private text = "";

  observe(event: StreamEvent): StreamEvent {
    if ("agentId" in event && event.agentId !== undefined) return event;
    switch (event.type) {
      case "session_started":
      case "stream_request_start":
      case "tool_use_start":
      case "tool_result":
      case "error":
        this.text = "";
        break;
      case "text_delta": {
        const key = itemKey(event);
        if (key !== this.key) this.text = "";
        this.key = key;
        const remaining = EXTERNAL_TERMINAL_TEXT_MAX + 1 - this.text.length;
        if (remaining > 0) this.text += event.text.slice(0, remaining);
        break;
      }
      case "turn_complete": {
        const text = this.text;
        this.text = "";
        if (event.reason === "completed" && event.text === undefined && text.trim())
          return { ...event, ...boundedTerminalText(text) };
        break;
      }
    }
    return event;
  }
}
