import { randomUUID } from "node:crypto";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  historyAttachmentInput,
  type InputAttachmentMeta,
  isStreamDelta,
  readOutputJournal,
  OutputDeltaJournal,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";

import {
  boundedTerminalText,
  EXTERNAL_TERMINAL_TEXT_MAX,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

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
 * here. All readers use the same projection as native and external-runtime Sessions.
 * Item ids are the CLI's own (`itemSource.itemId`), so the same message from
 * the room driver and from the transcript follower is one item. One instance
 * serves one room: its driver and its transcript follower share the writer.
 */
export class RoomSessionJournal {
  private deltas?: OutputDeltaJournal;
  private driver?: RoomJournalTurn;
  private broken = false;
  private readonly producer = { kind: "host" as const, id: randomUUID() };
  /** CLI item ids the room driver journaled; the follower never repeats them. */
  private readonly driven = new Set<string>();
  /** Prompts the room driver sent; the CLI echoes them into its transcript. */
  private readonly prompts: { text: string; at: number }[] = [];
  private readonly replies = { roomAgent: new RoomReply(), fileTracker: new RoomReply() };
  private follower?: RoomTranscriptJournal;
  private restored = false;
  private readonly observed = new Set<string>();

  recordTranscript(events: readonly StreamEvent[]): void {
    this.transcript().write(events);
    this.flush();
    if (this.broken) throw Error("Room journal did not commit");
  }

  // A new Host has neither the previous driver's ids nor the last observed
  // run in memory. Recover both from the same frozen journal prefix.
  private restore() {
    if (this.restored) return;
    const { root, sessionId } = this.options;
    let page = readOutputJournal(root, sessionId);
    let active: string | undefined;
    for (;;) {
      for (const { event } of page.frames) {
        if (!event) continue;
        if (event.type === "session_started") active = undefined;
        if (event.itemSource?.channel === "fileTracker" && event.runId) active = event.runId;
        if (event.type === "turn_complete" && event.agentId === undefined) active = undefined;
        if (event.itemSource?.channel === "fileTracker") {
          this.rememberObserved(event);
          this.replies.fileTracker.observe(event);
        } else if (event.itemSource?.channel === "roomAgent") {
          const key = eventKey(event);
          if (key !== undefined) this.driven.add(key);
        }
      }
      if (page.status === "unavailable" && !page.from) break;
      if (page.status !== "ok" || (!page.complete && !page.next))
        throw Error("Could not restore room journal");
      if (page.complete) break;
      page = readOutputJournal(root, sessionId, { after: page.next, through: page.through });
    }
    this.restored = true;
    this.follower = new RoomTranscriptJournal(this, active);
  }

  rememberObserved(event: StreamEvent) {
    const marker = eventKey(event);
    if (marker === undefined) return true;
    if (this.observed.has(marker)) return false;
    this.observed.add(marker);
    return true;
  }

  constructor(private readonly options: RoomJournalOptions) {}

  get sessionId(): string {
    return this.options.sessionId;
  }

  /** One provider turn, opened by the user's message. */
  turn(input: {
    text: string;
    clientMessageId?: string;
    attachments?: readonly import("@cjhyy/code-shell-host/external-rooms").RoomAttachment[];
  }): RoomJournalTurn {
    // The driver takes over: an observed turn left open ends here.
    this.restore();
    this.follower?.close();
    // A failed writer belongs to the previous turn. Reopen against the
    // published head before either provider can accept another message.
    if (this.broken) {
      this.deltas = undefined;
      this.broken = false;
      try {
        this.open();
      } catch (error) {
        this.fail(error);
        throw new Error("会话日志暂时无法写入，消息未发送，请稍后重试。", { cause: error });
      }
    }
    return (this.driver = new RoomJournalTurn(this, input));
  }

  release(turn: RoomJournalTurn) {
    if (this.driver === turn) this.driver = undefined;
  }

  /** A native permission prompt may be the first output of an accepted turn. */
  requestApproval(requestId: string, toolName: string, action: string) {
    const turn = this.driver;
    if (!turn || this.broken) return;
    turn.observe({ type: "approval_requested", requestId, toolName, action });
    return this.broken ? undefined : turn.runId;
  }

  resolveApproval(event: Extract<StreamEvent, { type: "approval_resolved" }>) {
    this.write(event, "roomAgent");
    return !this.broken;
  }

  /** The writer for what the CLI's own transcript file shows. */
  transcript(): RoomTranscriptJournal {
    this.restore();
    return this.follower!;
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
    const key = eventKey(event);
    return key !== undefined && this.driven.has(key);
  }

  write(raw: StreamEvent, channel: RoomOutputChannel): void {
    if (this.broken) return;
    const key = channel === "roomAgent" ? eventKey(raw) : undefined;
    if (key !== undefined && this.observed.has(key)) return;
    const event = this.prepare(this.replies[channel].observe(raw), channel);
    if (key !== undefined) this.driven.add(key);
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
      ...(source?.channel !== "native" ? { itemSource: { ...source, channel } } : {}),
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
    private readonly input: {
      text: string;
      clientMessageId?: string;
      attachments?: readonly import("@cjhyy/code-shell-host/external-rooms").RoomAttachment[];
    },
  ) {}

  private end() {
    this.ended = true;
    this.journal.release(this);
  }

  observe(event: StreamEvent): void {
    // The room opens this run itself; a provider's own start would open another.
    if (this.ended || event.type === "session_started") return;
    this.open();
    if (event.type === "turn_complete" && event.agentId === undefined) this.end();
    this.journal.write({ ...event, runId: this.runId }, "roomAgent");
  }

  /** Close a run the provider never ended, so the turn does not stay open. */
  finish(reason: Extract<StreamEvent, { type: "turn_complete" }>["reason"]): void {
    if (this.ended) return;
    this.end();
    if (!this.opened) return;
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
    const historyAttachments = historyAttachmentInput(
      this.input.attachments as readonly InputAttachmentMeta[] | undefined,
      this.journal.sessionId,
      text,
    );
    this.journal.write(
      {
        type: "session_user_message",
        text,
        runId,
        ...origin,
        ...(historyAttachments && { historyAttachments }),
      },
      "roomAgent",
    );
  }
}

/**
 * What an observed CLI's transcript file adds to the room Session. A prompt
 * opens a turn, the CLI's turn end closes it. A prompt the room driver sent,
 * and any item the driver already journaled, are the same content again and
 * are not written twice.
 */
export class RoomTranscriptJournal {
  constructor(
    private readonly journal: RoomSessionJournal,
    private runId?: string,
  ) {}

  write(events: readonly StreamEvent[]): void {
    for (const event of events) {
      if (event.type === "session_user_message") {
        if (!this.journal.rememberObserved(event) || this.journal.echoed(event.text)) continue;
        this.close();
        this.open(event);
      } else if (event.type === "turn_complete" && event.agentId === undefined) {
        if (this.runId === undefined) continue;
        this.journal.write({ ...event, runId: this.runId }, "fileTracker");
        this.runId = undefined;
      } else if (!this.journal.driverWrote(event) && this.journal.rememberObserved(event)) {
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

// A tool call and its result share one item id but are distinct journal events.
function eventKey(event: StreamEvent): string | undefined {
  const key = itemKey(event);
  return key === undefined ? undefined : event.type + "\0" + key;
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
