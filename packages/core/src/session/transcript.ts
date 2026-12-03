/**
 * Transcript — JSONL event log (NOT chat history).
 * toMessages() derives Message[] from events for sending to LLM.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import type { TranscriptEvent, TranscriptEventType, Message, ContentBlock } from "../types.js";
import type { EngineResult } from "../engine/types.js";
import { logger } from "../logging/logger.js";
import {
  openForDurableRead,
  syncDirectoryAncestors,
} from "../model-request-boundary/durability.js";
import {
  contextMessageMark,
  isContextMessageEvent,
  isDisplayOnlyMessageEvent,
  markReplayedContextMessage,
  readHookReminderData,
  revokedLedgerEvents,
  type ContextLedgerEventData,
  type HookReminderEventData,
} from "./context-messages.js";
import {
  modelContentOf,
  promptRewritesOf,
  type PromptRewriteEventData,
} from "./prompt-rewrites.js";

import {
  defaultTranscriptWriter,
  readAppendEvents,
  withVerifiedAppend,
} from "./transcript-append.js";

const openedTranscript = Symbol("opened transcript");

type TranscriptWriter = (filePath: string, data: string, encoding: "utf-8") => void;

type ParsedEvents = { events: TranscriptEvent[]; malformedLineCount: number };

const DEFAULT_CONTEXT_TAIL_SCAN_BYTES = 32 * 1024 * 1024;

export interface TranscriptFlushFailure {
  errno: string | number;
  code?: string;
  message: string;
  timestamp: number;
  attempts: 1 | 2;
  recoverable: false;
  filePath: string;
}

export interface ContextEventRange {
  fromEventId: string;
  toEventId: string;
}

export interface SelectedContextRange {
  events: TranscriptEvent[];
  messages: Message[];
  sourceEventCount: number;
}

/** Host-generated replay state. Models supply the note text, never this snapshot. */
export interface ContextCheckpointSnapshot {
  version: 1;
  noteId: string;
  coveredThroughEventId: string;
  messages: Message[];
  clientMessageIds: Array<[string, number]>;
}

function checkpointHash(snapshot: ContextCheckpointSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

/** Complete, ordered provider pairs are required before a checkpoint can commit. */
export function hasCompleteContextToolPairs(messages: readonly Message[]): boolean {
  const pending = new Set<string>();
  const used = new Set<string>();
  for (const message of messages) {
    if (
      pending.size > 0 &&
      (message.role !== "user" ||
        !Array.isArray(message.content) ||
        message.content.length === 0 ||
        message.content.some((block) => block.type !== "tool_result"))
    )
      return false;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        if (message.role !== "assistant" || !block.id || used.has(block.id)) return false;
        used.add(block.id);
        pending.add(block.id);
      } else if (block.type === "tool_result") {
        if (message.role !== "user" || !block.tool_use_id || !pending.delete(block.tool_use_id)) {
          return false;
        }
      }
    }
  }
  return pending.size === 0;
}

function readCheckpoint(
  event: TranscriptEvent,
  precedingEvents: readonly TranscriptEvent[],
): ContextCheckpointSnapshot | undefined {
  if (event.type !== "context_checkpoint") return undefined;
  const data = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    data.version !== 1 ||
    typeof data.noteId !== "string" ||
    typeof data.coveredThroughEventId !== "string" ||
    !Array.isArray(data.messages) ||
    data.messages.length === 0 ||
    !Array.isArray(data.clientMessageIds)
  )
    return undefined;
  const noteIndex = precedingEvents.findIndex((candidate) => candidate.id === data.noteId);
  const cursorIndex = precedingEvents.findIndex(
    (candidate) => candidate.id === data.coveredThroughEventId,
  );
  const note = precedingEvents[noteIndex];
  if (
    cursorIndex < 0 ||
    noteIndex <= cursorIndex ||
    note?.type !== "context_note" ||
    !note.data ||
    typeof note.data.text !== "string" ||
    note.data.text.trim().length === 0 ||
    note.data.coveredThroughEventId !== data.coveredThroughEventId
  )
    return undefined;
  for (const value of data.messages) {
    if (!value || typeof value !== "object") return undefined;
    const message = value as Message;
    if (!["user", "assistant", "system", "tool"].includes(message.role)) return undefined;
    if (!validCheckpointContent(message.content)) return undefined;
  }
  const seen = new Set<string>();
  for (const pair of data.clientMessageIds) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      seen.has(pair[0]) ||
      !Number.isSafeInteger(pair[1]) ||
      pair[1] < 0 ||
      pair[1] >= data.messages.length
    )
      return undefined;
    seen.add(pair[0]);
  }
  const snapshot: ContextCheckpointSnapshot = {
    version: 1,
    noteId: data.noteId,
    coveredThroughEventId: data.coveredThroughEventId,
    messages: data.messages,
    clientMessageIds: data.clientMessageIds,
  };
  if (
    data.checksum !== checkpointHash(snapshot) ||
    !hasCompleteContextToolPairs(snapshot.messages)
  ) {
    return undefined;
  }
  return snapshot;
}

export function validCheckpointContent(content: unknown, depth = 0): boolean {
  if (typeof content === "string") return true;
  if (!Array.isArray(content) || depth > 8) return false;
  return content.every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const block = value as ContentBlock;
    switch (block.type) {
      case "text":
      case "reasoning":
        return (
          (block.text === undefined || typeof block.text === "string") &&
          (block.reasoningContent === undefined || typeof block.reasoningContent === "string")
        );
      case "image":
        return (
          block.source?.type === "base64" &&
          typeof block.source.media_type === "string" &&
          typeof block.source.data === "string"
        );
      case "tool_use":
        return (
          depth === 0 &&
          typeof block.id === "string" &&
          (block.name === undefined || typeof block.name === "string") &&
          (block.input === undefined ||
            (block.input !== null &&
              typeof block.input === "object" &&
              !Array.isArray(block.input)))
        );
      case "tool_result":
        return (
          depth === 0 &&
          typeof block.tool_use_id === "string" &&
          (block.content === undefined || validCheckpointContent(block.content, depth + 1))
        );
      default:
        return false;
    }
  });
}

export type SummaryAppendMetadata =
  | { fromTurn: number; toTurn: number; eventCount: number }
  | {
      trigger: "context_transfer";
      sourceRange: {
        sessionId: string;
        fromEventId: string;
        toEventId: string;
      };
      sourceEventCount: number;
      estimatedTokens: number;
      summaryVersion: number;
      summaryHash: string;
    };

const CONTEXT_EVENT_TYPES: ReadonlySet<TranscriptEventType> = new Set([
  "message",
  "tool_use",
  "tool_result",
  "summary",
  "context_transfer",
  "range_archive",
  "prompt_rewrite",
]);

const INTERRUPTED_TOOL_RESULT_ERROR = "[Tool result missing due to interrupted session]";

function isSyntheticInterruptedToolResult(event: TranscriptEvent): boolean {
  return (
    event.type === "tool_result" &&
    event.data.toolName === "unknown" &&
    event.data.error === INTERRUPTED_TOOL_RESULT_ERROR
  );
}

function toolResultContentBlock(event: TranscriptEvent): ContentBlock {
  const { toolCallId, result, error, contentBlocks } = event.data as {
    toolCallId: string;
    result?: string;
    error?: string;
    contentBlocks?: ContentBlock[];
  };
  return {
    type: "tool_result",
    tool_use_id: toolCallId,
    content: error
      ? `Error: ${error}`
      : Array.isArray(contentBlocks) && contentBlocks.length > 0
        ? structuredClone(contentBlocks)
        : (result ?? "(no output)"),
    // As the live block (toolResultToBlock): a replayed request must match it.
    ...(error ? { is_error: true } : {}),
  };
}

/**
 * Choose at most one result for every declared tool call. A real late result
 * wins over the legacy synthetic "interrupted" placeholder that an older
 * reader could persist while the tool was merely waiting for approval.
 */
function preferredToolResults(events: readonly TranscriptEvent[]): Map<string, TranscriptEvent> {
  const toolUseIds = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_use" && typeof event.data.toolCallId === "string") {
      toolUseIds.add(event.data.toolCallId);
    }
    if (
      event.type === "message" &&
      event.data.role === "assistant" &&
      Array.isArray(event.data.content)
    ) {
      for (const block of event.data.content as ContentBlock[]) {
        if (block.type === "tool_use" && typeof block.id === "string") {
          toolUseIds.add(block.id);
        }
      }
    }
  }

  const preferred = new Map<string, TranscriptEvent>();
  for (const event of events) {
    if (event.type !== "tool_result") continue;
    const toolCallId = event.data.toolCallId;
    if (typeof toolCallId !== "string" || !toolUseIds.has(toolCallId)) continue;
    const current = preferred.get(toolCallId);
    if (
      !current ||
      isSyntheticInterruptedToolResult(current) ||
      !isSyntheticInterruptedToolResult(event)
    ) {
      preferred.set(toolCallId, event);
    }
  }
  return preferred;
}

export class Transcript {
  private events: TranscriptEvent[] = [];
  private filePath: string;
  private currentTurn = 0;
  private readonly writer: TranscriptWriter;
  private readonly persistent: boolean;
  private dirty = false;
  private lastFlushFailure: TranscriptFlushFailure | undefined;

  getFilePath(): string {
    return this.filePath;
  }

  constructor(
    filePath: string,
    writer: TranscriptWriter = defaultTranscriptWriter,
    options: { persistent?: boolean; [openedTranscript]?: true } = {},
  ) {
    this.filePath = filePath;
    this.writer = writer;
    this.persistent = options.persistent !== false;
    if (!this.persistent || options[openedTranscript]) return;
    mkdirSync(dirname(filePath), { recursive: true });
    if (!existsSync(filePath)) {
      writeFileSync(filePath, "", { encoding: "utf-8", mode: 0o600 });
    } else if (process.platform !== "win32") {
      // Tighten transcripts created by older releases on first use.
      chmodSync(filePath, 0o600);
    }
  }

  /** A process-local transcript that never creates or appends a file. */
  static inMemory(label: string): Transcript {
    return new Transcript(`<memory:${label}>`, () => undefined, { persistent: false });
  }

  /** Rehydrate a process-local fork without serializing its copied history. */
  static fromMemoryEvents(label: string, events: readonly TranscriptEvent[]): Transcript {
    const transcript = Transcript.inMemory(label);
    transcript.loadEvents(events);
    return transcript;
  }

  /** Preserve checkpoint provenance when a fork assigns fresh event ids. */
  static remapContextForkReferences(
    sourceEvents: readonly TranscriptEvent[],
    copiedEvents: TranscriptEvent[],
  ): void {
    if (!sourceEvents.some((event) => event.type === "context_note")) return;
    const eventIds = new Map(
      sourceEvents.map((event, index) => [event.id, copiedEvents[index]!.id]),
    );
    for (const [index, source] of sourceEvents.entries()) {
      const copied = copiedEvents[index]!;
      // An inherited note can cite old event ids. Resolve those aliases only
      // against the copied prefix, never by reaching into the parent session.
      copied.data.contextHistorySourceIds = [
        ...(Array.isArray(source.data.contextHistorySourceIds)
          ? source.data.contextHistorySourceIds.filter((id): id is string => typeof id === "string")
          : []),
        source.id,
      ];
      if (source.type === "context_note") {
        const cursor = source.data.coveredThroughEventId;
        if (typeof cursor === "string" && eventIds.has(cursor)) {
          copied.data.coveredThroughEventId = eventIds.get(cursor);
        }
      }
      if (source.type !== "context_checkpoint") continue;
      const snapshot = readCheckpoint(source, sourceEvents.slice(0, index));
      if (!snapshot) continue; // Never turn a corrupt source checkpoint into a valid one.
      const noteId = eventIds.get(snapshot.noteId);
      const coveredThroughEventId = eventIds.get(snapshot.coveredThroughEventId);
      if (!noteId || !coveredThroughEventId) continue;
      const remapped = { ...snapshot, noteId, coveredThroughEventId };
      Object.assign(copied.data, remapped, { checksum: checkpointHash(remapped) });
    }
  }

  isPersistent(): boolean {
    return this.persistent;
  }

  append(type: TranscriptEventType, data: Record<string, unknown>): TranscriptEvent {
    const event: TranscriptEvent = {
      id: nanoid(12),
      type,
      timestamp: Date.now(),
      turnNumber: this.currentTurn,
      data,
    };
    this.events.push(event);
    this.flush(event);
    return event;
  }

  /** Commit already-appended input/history before a host starts external work. */
  sync(): void {
    if (this.dirty) throw new Error("Transcript persistence is incomplete");
    if (!this.persistent || this.writer !== defaultTranscriptWriter) return;
    try {
      const fd = openForDurableRead(this.filePath);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectoryAncestors(dirname(this.filePath));
    } catch (error) {
      this.dirty = true;
      this.lastFlushFailure = {
        errno: this.errorErrno(error),
        message: "Transcript sync failed",
        timestamp: Date.now(),
        attempts: 1,
        recoverable: false,
        filePath: this.filePath,
      };
      throw new Error("Transcript persistence is incomplete", { cause: error });
    }
  }

  /** Failed note/checkpoint writes never change the replay; `compaction` marks a host note. */
  appendContextNote(text: string, coveredThroughEventId: string, compaction?: string) {
    const data = { text, coveredThroughEventId, ...(compaction ? { compaction } : {}) };
    return this.appendDurableContextEvent("context_note", data);
  }

  appendContextCheckpoint(snapshot: ContextCheckpointSnapshot): TranscriptEvent | undefined {
    const frozen = structuredClone(snapshot);
    const data = { ...frozen, checksum: checkpointHash(frozen) };
    const candidate: TranscriptEvent = {
      id: "validation",
      type: "context_checkpoint",
      timestamp: Date.now(),
      turnNumber: this.currentTurn,
      data,
    };
    if (!readCheckpoint(candidate, this.events)) return undefined;
    return this.appendDurableContextEvent("context_checkpoint", data);
  }

  /** Before-send audit records must reach durable storage before becoming visible. */
  appendModelRequestEvent(
    type: "model_request_boundary" | "model_request_attempt",
    data: Record<string, unknown>,
  ): TranscriptEvent | undefined {
    if (this.dirty) return undefined;
    const event: TranscriptEvent = {
      id: nanoid(12),
      type,
      timestamp: Date.now(),
      turnNumber: this.currentTurn,
      data,
    };
    if (!this.flush(event)) return undefined;
    // The production writer uses append+close. Explicitly commit the file and
    // its directory before a model request is allowed to leave this process.
    // Injected writers own their durability contract (including failure tests).
    if (this.persistent && this.writer === defaultTranscriptWriter) {
      try {
        const fd = openForDurableRead(this.filePath);
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        syncDirectoryAncestors(dirname(this.filePath));
      } catch (error) {
        this.dirty = true;
        this.lastFlushFailure = {
          errno: this.errorErrno(error),
          message: "Model request audit sync failed",
          timestamp: Date.now(),
          attempts: 1,
          recoverable: false,
          filePath: this.filePath,
        };
        return undefined;
      }
    }
    this.events.push(event);
    return event;
  }

  private appendDurableContextEvent(
    type: "context_note" | "context_checkpoint",
    data: Record<string, unknown>,
  ): TranscriptEvent | undefined {
    // A missing earlier event makes a durable cursor unreliable, even when
    // this particular append would succeed.
    if (this.dirty) return undefined;
    const event: TranscriptEvent = {
      id: nanoid(12),
      type,
      timestamp: Date.now(),
      turnNumber: this.currentTurn,
      data,
    };
    if (!this.flush(event)) return undefined;
    this.events.push(event);
    return event;
  }

  /**
   * Append a chat message to the transcript.
   *
   * `injected` marks a synthetic system-reminder turn (e.g. a background-job
   * completion notification) that is submitted to the model as `role:"user"`
   * but is NOT the user's own input. The disk reader uses this flag to skip
   * rendering it as a user bubble on replay (matching the live UI, which never
   * shows it as a bubble — only the assistant's reply). Real user input and
   * step-gap steering messages are left unmarked so they render normally.
   */
  appendMessage(
    role: string,
    content: string | ContentBlock[],
    opts?: {
      injected?: boolean;
      steerId?: string;
      clientMessageId?: string;
      displayText?: string;
      authority?: "user" | "agent" | "system" | "policy";
      source?: "agent-direction" | "goal-control";
      envelopeIds?: string[];
      correlationIds?: string[];
      /** Context-ledger snapshot/update (see context-messages.ts). Always injected. */
      contextLedger?: ContextLedgerEventData;
      /** Lifecycle hook reminder (see context-messages.ts). Always injected. */
      hookReminder?: HookReminderEventData;
      /** Host record the live model never saw; replay keeps it out of context. */
      displayOnly?: boolean;
    },
  ): TranscriptEvent {
    if (opts?.clientMessageId) {
      const existing = this.findMessageByClientId(opts.clientMessageId);
      if (existing) {
        logger.info("steer.submit.duplicate_ignored", {
          clientMessageId: opts.clientMessageId,
          role,
          transcript: this.filePath,
        });
        return existing;
      }
    }
    return this.append("message", {
      role,
      content,
      ...(opts?.injected || opts?.contextLedger || opts?.hookReminder ? { injected: true } : {}),
      ...(opts?.steerId ? { steerId: opts.steerId } : {}),
      ...(opts?.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
      ...(opts?.displayText ? { displayText: opts.displayText } : {}),
      ...(opts?.authority ? { authority: opts.authority } : {}),
      ...(opts?.source ? { source: opts.source } : {}),
      ...(opts?.envelopeIds ? { envelopeIds: opts.envelopeIds } : {}),
      ...(opts?.correlationIds ? { correlationIds: opts.correlationIds } : {}),
      ...(opts?.contextLedger ? { contextLedger: opts.contextLedger } : {}),
      ...(opts?.hookReminder ? { hookReminder: opts.hookReminder } : {}),
      ...(opts?.displayOnly ? { displayOnly: true } : {}),
    });
  }

  hasClientMessageId(clientMessageId: string): boolean {
    return this.findMessageByClientId(clientMessageId) !== undefined;
  }

  /**
   * Persist the exact response associated with one idempotent submit. The
   * receipt stays outside toMessages(), so replay support does not change the
   * model's conversation history.
   */
  appendRunResult(clientMessageId: string, result: EngineResult): TranscriptEvent {
    return this.append("run_result", { clientMessageId, result });
  }

  /** Return the newest valid durable response for an idempotent submit. */
  findRunResultByClientMessageId(clientMessageId: string): EngineResult | undefined {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      const event = this.events[index]!;
      if (event.type !== "run_result" || event.data.clientMessageId !== clientMessageId) continue;
      const result = event.data.result;
      if (!isEngineResultReceipt(result)) return undefined;
      return result;
    }
    return undefined;
  }

  appendToolUse(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    wireToolName?: "CallTool",
  ): TranscriptEvent {
    return this.append("tool_use", {
      toolName,
      toolCallId,
      args,
      ...(wireToolName ? { wireToolName } : {}),
    });
  }

  appendToolResult(
    toolCallId: string,
    toolName: string,
    result?: string,
    error?: string,
    contentBlocks?: ContentBlock[],
  ): TranscriptEvent {
    return this.append("tool_result", {
      toolCallId,
      toolName,
      result,
      error,
      ...(contentBlocks && contentBlocks.length > 0 ? { contentBlocks } : {}),
    });
  }

  /** Anchor for a spawned sub-agent (see TranscriptEventType "subagent").
   *  Written at spawn time so replay can rebuild the sub-agent's card from
   *  sessions/<agentId>/ — agentId === the sub-agent's session id. */
  /** Persist a hook's rewrite of a user prompt (session/prompt-rewrites.ts). */
  appendPromptRewrite(data: PromptRewriteEventData): TranscriptEvent {
    return this.append("prompt_rewrite", { ...data });
  }

  appendSubagent(agentId: string, name: string | undefined, description: string): TranscriptEvent {
    return this.append("subagent", { agentId, name, description });
  }

  appendTurnBoundary(): TranscriptEvent {
    this.currentTurn++;
    return this.append("turn_boundary", { turnNumber: this.currentTurn });
  }

  /**
   * Mark the in-flight turn as user-interrupted (Stop). Persisted so a resume
   * rebuilds the renderer's "stopped" marker (foldTranscript) — otherwise the
   * interrupted turn folds behind the process-card header on reload.
   * Idempotent: a no-op if the last event is already a turn_stopped (the loop
   * can hit more than one abort return for a single Stop).
   */
  appendTurnStopped(): TranscriptEvent | undefined {
    const last = this.events[this.events.length - 1];
    if (last && last.type === "turn_stopped") return undefined;
    return this.append("turn_stopped", {});
  }

  appendSummary(summary: string, metadata: SummaryAppendMetadata): TranscriptEvent {
    if ("trigger" in metadata) {
      const { trigger: _trigger, ...provenance } = metadata;
      return this.append("context_transfer", { summary, ...provenance });
    }
    return this.append("summary", {
      summary,
      trigger: "auto",
      compactedRange: metadata,
      preservedSegment: {
        headEventId: this.events[0]?.id,
        tailEventId: this.events[this.events.length - 1]?.id,
      },
    });
  }

  /**
   * Persist a range-archival boundary. Span is [fromClientMessageId,
   * toClientMessageId) over message events; an absent from means "from the
   * beginning". Idempotent on segmentId so a crash-replayed closure cannot
   * double-archive.
   */
  appendRangeArchive(data: {
    summary: string;
    toClientMessageId: string;
    fromClientMessageId?: string;
    segmentId?: string;
  }): TranscriptEvent | undefined {
    if (
      data.segmentId &&
      this.events.some((e) => e.type === "range_archive" && e.data.segmentId === data.segmentId)
    ) {
      return undefined;
    }
    return this.append("range_archive", { ...data });
  }

  appendError(error: string, details?: Record<string, unknown>): TranscriptEvent {
    return this.append("error", { error, ...details });
  }

  /**
   * Derive Message[] from transcript events for sending to the LLM.
   * This is the critical boundary: the LLM never sees the event log directly.
   */
  toMessages(): Message[] {
    return this.toMessagesWithIndex().messages;
  }

  /** toMessages() without engine context (ledger, hook reminders): what was said. */
  toConversationMessages(): Message[] {
    return this.toMessages().filter((message) => contextMessageMark(message) === undefined);
  }

  /**
   * Marker-aware replay that ALSO reports, for every emitted message event
   * carrying a clientMessageId, the LIVE index (its position in the returned
   * messages array) of its FIRST emission. This is how the engine resolves an
   * anchored archival window: raw transcript indices grow forever and go stale
   * the moment a range_archive marker trims the replay, so any caller-held
   * index range is meaningless — only client-message-id anchors resolved over
   * THIS replay identify the right span.
   *
   * Contract details:
   * - Messages dropped inside an archived span get NO index entry — they are
   *   not in the live list, so a window anchored on them cannot be built
   *   (the engine fails open in that case).
   * - Only the FIRST emission of a duplicated clientMessageId is recorded
   *   (duplicates replay as plain messages per the one-shot span rule; the
   *   first index is the meaningful one).
   * - The clientMessageId is deliberately NOT attached to the Message objects
   *   themselves: Message[] is exactly what gets serialized into LLM request
   *   payloads, and transport metadata must not leak into them.
   */
  toMessagesWithIndex(): {
    messages: Message[];
    liveIndexByClientMessageId: Map<string, number>;
  } {
    const events = this.contextReplayEvents().filter((e) => !isDisplayOnlyMessageEvent(e));
    const messages: Message[] = [];
    const liveIndexByClientMessageId = new Map<string, number>();
    const selectedToolResults = preferredToolResults(events);
    const hasRangeArchive = events.some((e) => e.type === "range_archive");

    // Range-archive pre-pass: collect valid markers keyed by their span-opening
    // client message id. A marker whose to-anchor no longer resolves to a
    // message event is ignored (fail open to full history rather than
    // swallowing the tail of the conversation). Skipped entirely for the
    // (common) case of a session with no archive markers at all, so the
    // resume hot path for non-Mimi sessions does not pay for two extra scans.
    interface ArchiveSpan {
      summary: string;
      toClientMessageId: string;
    }
    const spansByFromId = new Map<string, ArchiveSpan>();
    let openingSpan: ArchiveSpan | undefined;
    if (hasRangeArchive) {
      // First-occurrence event index per client message id, so a marker whose
      // `to` does not come strictly after its `from` (out of order, or a
      // degenerate from === to) can be rejected. Without this check the span
      // opens at `from` but its close condition (`to`) was already passed
      // while scanning forward, so it would never close — silently swallowing
      // the rest of the conversation. Fail open instead: ignore the marker.
      const firstIndexByClientId = new Map<string, number>();
      for (const [index, event] of events.entries()) {
        if (event.type === "message" && typeof event.data.clientMessageId === "string") {
          if (!firstIndexByClientId.has(event.data.clientMessageId)) {
            firstIndexByClientId.set(event.data.clientMessageId, index);
          }
        }
      }
      const presentClientIds = new Set(firstIndexByClientId.keys());
      for (const event of events) {
        if (event.type !== "range_archive") continue;
        const { summary, toClientMessageId, fromClientMessageId } = event.data as {
          summary: string;
          toClientMessageId: string;
          fromClientMessageId?: string;
        };
        if (typeof summary !== "string" || !presentClientIds.has(toClientMessageId)) continue;
        if (fromClientMessageId === undefined) {
          // Multiple from-less markers compete for this single opening-span
          // slot; the LAST one wins (matching spansByFromId's Map.set
          // semantics below). Last-wins is CORRECT by construction, not
          // merely a tiebreak: the engine resolves a from-less archival
          // window as [0, to) over the LIVE replay, so the window that
          // produced a LATER from-less marker began with the EARLIER
          // marker's replayed summary message, and summarizeRange merge-fed
          // that prior summary (extractAnchoredSummary) into the new one.
          // The later summary therefore already contains the earlier one's
          // content — dropping the earlier marker here loses nothing. (And
          // in production from-less windows only advance: each new marker
          // ends at a later boundary, so the surviving span is the widest.)
          openingSpan = { summary, toClientMessageId };
        } else if (presentClientIds.has(fromClientMessageId)) {
          const fromIndex = firstIndexByClientId.get(fromClientMessageId)!;
          const toIndex = firstIndexByClientId.get(toClientMessageId)!;
          if (toIndex <= fromIndex) continue; // out of order or degenerate: fail open
          spansByFromId.set(fromClientMessageId, { summary, toClientMessageId });
        }
      }
    }

    // Hook reminders are appended after the user message they precede.
    // Replay puts each back in front of its target; one whose target is not
    // an earlier message of this replay stays where it was written.
    const remindersBefore = new Map<string, TranscriptEvent[]>();
    const movedReminders = new Set<TranscriptEvent>();
    const seenMessageIds = new Set<string>();
    for (const event of events) {
      if (event.type !== "message") continue;
      const target = readHookReminderData(event)?.beforeEventId;
      if (target !== undefined && seenMessageIds.has(target)) {
        remindersBefore.set(target, [...(remindersBefore.get(target) ?? []), event]);
        movedReminders.add(event);
      }
      seenMessageIds.add(event.id);
    }
    const rewrites = promptRewritesOf(events);
    const revokedLedger = revokedLedgerEvents(events);
    const pushMessageEvent = (event: TranscriptEvent): void => {
      const role = event.data.role as string;
      const content = modelContentOf(event, rewrites);
      // Tool results can be merged into this array below. Never mutate
      // the source event (or a checkpoint) during a read-only replay.
      const message = { role: role as Message["role"], content: structuredClone(content) };
      markReplayedContextMessage(message, event);
      messages.push(message);
    };

    let activeSpan: ArchiveSpan | null = null;
    if (openingSpan) {
      activeSpan = openingSpan;
      messages.push({ role: "user", content: openingSpan.summary });
    }

    // tool_use ids actually emitted into assistant message content blocks so
    // far. A tool_result whose tool_use_id isn't in this set — e.g. because
    // its opening tool_use fell inside an archived span while the (later,
    // preferred) real result landed outside it — would be an orphaned block
    // that breaks provider validation; skip it instead of emitting it.
    const emittedToolUseIds = new Set<string>();

    for (const event of events) {
      if (revokedLedger.has(event)) continue; // context told for another workspace
      // Span bookkeeping runs on message events only: exit before entry so
      // adjacent spans (A.to === B.from) hand over on the boundary message.
      if (event.type === "message") {
        const clientMessageId =
          typeof event.data.clientMessageId === "string" ? event.data.clientMessageId : undefined;
        if (activeSpan && clientMessageId === activeSpan.toClientMessageId) {
          activeSpan = null;
        }
        // Before a span this message may open: the reminder precedes it and
        // is therefore outside that span. Inside a span it is archived too.
        if (!activeSpan) remindersBefore.get(event.id)?.forEach(pushMessageEvent);
        if (movedReminders.has(event)) continue;
        if (!activeSpan && clientMessageId && spansByFromId.has(clientMessageId)) {
          activeSpan = spansByFromId.get(clientMessageId)!;
          // One-shot: a duplicate `from` message (e.g. from a torn JSONL
          // reload) must not reopen this span a second time — it would have
          // no more `to` ahead of it and swallow the rest of the transcript.
          spansByFromId.delete(clientMessageId);
          messages.push({ role: "user", content: activeSpan.summary });
        }
      }
      if (activeSpan) continue; // archived span: drop every context event inside

      switch (event.type) {
        case "message": {
          const { role, content, clientMessageId } = event.data as {
            role: string;
            content: string | ContentBlock[];
            clientMessageId?: unknown;
          };
          // Record the live index of this message's FIRST emission before
          // pushing it (the index it is about to occupy). Dropped-in-span
          // messages never reach this point, so they get no entry.
          if (
            typeof clientMessageId === "string" &&
            !liveIndexByClientMessageId.has(clientMessageId)
          ) {
            liveIndexByClientMessageId.set(clientMessageId, messages.length);
          }
          if (role === "assistant" && Array.isArray(content)) {
            for (const block of content as ContentBlock[]) {
              if (block.type === "tool_use" && typeof block.id === "string") {
                emittedToolUseIds.add(block.id);
              }
            }
          }
          pushMessageEvent(event);
          break;
        }
        case "tool_use": {
          // Tool use is part of assistant message content blocks
          // Already included via the assistant message event
          break;
        }
        case "tool_result": {
          const eventToolCallId = event.data.toolCallId;
          if (
            typeof eventToolCallId !== "string" ||
            selectedToolResults.get(eventToolCallId) !== event ||
            !emittedToolUseIds.has(eventToolCallId)
          ) {
            break;
          }
          // Find if there's already a user message with tool_results to append to
          const lastMsg = messages[messages.length - 1];
          const block = toolResultContentBlock(event);

          if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
            (lastMsg.content as ContentBlock[]).push(block);
          } else {
            messages.push({ role: "user", content: [block] });
          }
          break;
        }
        case "summary": {
          // Content replacement: inject summary as system-reminder
          const { summary } = event.data as { summary: string };
          messages.push({
            role: "user",
            content: `<system-reminder>Previous conversation was summarized:\n${summary}</system-reminder>`,
          });
          break;
        }
        case "context_transfer": {
          const { summary, handoffId } = event.data as { summary: string; handoffId?: string };
          messages.push({
            role: "user",
            content: handoffId
              ? `<system-reminder>Session handoff received:\n${summary}</system-reminder>`
              : `<system-reminder>Background context transferred from a selected conversation range:\n${summary}</system-reminder>`,
          });
          break;
        }
        // turn_boundary, run_result, session_meta, file_history, plan_operation, error
        // are not included in LLM messages. range_archive is handled entirely
        // by the pre-pass above (it emits the summary at span entry and drops
        // events inside the span); it never falls through to this switch.
      }
    }

    return { messages, liveIndexByClientMessageId };
  }

  private contextReplayEvents(): TranscriptEvent[] {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      const event = this.events[index]!;
      if (event.type !== "context_checkpoint") continue;
      const snapshot = readCheckpoint(event, this.events.slice(0, index));
      if (!snapshot) continue; // Corrupt or truncated checkpoints fail open.
      const clientIdByIndex = new Map(snapshot.clientMessageIds.map(([id, i]) => [i, id]));
      const snapshotEvents = snapshot.messages.map(
        (message, messageIndex): TranscriptEvent => ({
          id: `${event.id}:${messageIndex}`,
          type: "message",
          timestamp: event.timestamp,
          turnNumber: event.turnNumber,
          data: {
            role: message.role,
            content: structuredClone(message.content),
            ...(clientIdByIndex.has(messageIndex)
              ? { clientMessageId: clientIdByIndex.get(messageIndex) }
              : {}),
          },
        }),
      );
      const tail = this.events.slice(index + 1);
      const lateResults = preferredToolResults([...snapshotEvents, ...tail]);
      const completedIds = new Set<string>();
      for (const snapshotEvent of snapshotEvents) {
        const content = snapshotEvent.data.content;
        if (!Array.isArray(content)) continue;
        snapshotEvent.data.content = content.map((block: ContentBlock) => {
          if (block.type !== "tool_result" || !block.tool_use_id) return block;
          completedIds.add(block.tool_use_id);
          const late = lateResults.get(block.tool_use_id);
          // Reconcile late duplicates in the original result position, so a
          // result cannot become orphaned or split an unrelated later batch.
          return late && !isSyntheticInterruptedToolResult(late)
            ? toolResultContentBlock(late)
            : block;
        });
      }
      return [
        ...snapshotEvents,
        ...tail.filter(
          (candidate) =>
            candidate.type !== "tool_result" ||
            !completedIds.has(candidate.data.toolCallId as string),
        ),
      ];
    }
    return this.events;
  }

  getEvents(type?: TranscriptEventType): TranscriptEvent[] {
    if (!type) return [...this.events];
    return this.events.filter((e) => e.type === type);
  }

  get turnNumber(): number {
    return this.currentTurn;
  }

  get eventCount(): number {
    return this.events.length;
  }

  /** True once any event failed both persistence attempts. Sticky by design. */
  flushFailed(): boolean {
    return this.dirty;
  }

  /** Structured details for the most recent unrecoverable flush failure. */
  getFlushFailure(): TranscriptFlushFailure | undefined {
    return this.lastFlushFailure ? { ...this.lastFlushFailure } : undefined;
  }

  private findMessageByClientId(clientMessageId: string): TranscriptEvent | undefined {
    return this.events.find(
      (event) =>
        event.type === "message" &&
        (event.data as { clientMessageId?: unknown }).clientMessageId === clientMessageId,
    );
  }

  private flush(event: TranscriptEvent): boolean {
    if (!this.persistent) return true;
    const line = JSON.stringify(event) + "\n";
    try {
      this.writer(this.filePath, line, "utf-8");
      return true;
    } catch (firstError) {
      try {
        this.writer(this.filePath, line, "utf-8");
        logger.warn("transcript.flush_retry_recovered", {
          filePath: this.filePath,
          errno: this.errorErrno(firstError),
          message: this.errorMessage(firstError),
        });
        return true;
      } catch (retryError) {
        const err = retryError as NodeJS.ErrnoException;
        const failure: TranscriptFlushFailure = {
          errno: this.errorErrno(retryError),
          ...(typeof err?.code === "string" ? { code: err.code } : {}),
          message: this.errorMessage(retryError),
          timestamp: Date.now(),
          attempts: 2,
          recoverable: false,
          filePath: this.filePath,
        };
        // Sticky: a later successful append cannot restore an earlier missing
        // JSONL event, so the transcript remains degraded for this instance.
        this.dirty = true;
        this.lastFlushFailure = failure;
        logger.error("transcript.flush_failed", { ...failure });
        return false;
      }
    }
  }

  private errorErrno(error: unknown): string | number {
    const err = error as NodeJS.ErrnoException;
    if (typeof err?.errno === "number" || typeof err?.errno === "string") return err.errno;
    if (typeof err?.code === "string") return err.code;
    return "UNKNOWN";
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Normalize tool_result pairing in this detached in-memory snapshot:
   * - orphaned results are removed;
   * - duplicate results collapse to one, preferring a real result over the
   *   legacy synthetic interrupted placeholder;
   * - missing results remain missing. The run-resume boundary patches those
   *   in its request-local Message[] after it has established ownership.
   *
   * This method must never append to the JSONL file. loadFromFile is used by
   * read-only/background consumers while another run may be waiting for tool
   * approval; persisting a synthetic result there races the real executor.
   */
  repairToolResultPairs(): void {
    const selectedToolResults = preferredToolResults(this.events);
    this.events = this.events.filter((event) => {
      if (event.type !== "tool_result") return true;
      const toolCallId = event.data.toolCallId;
      return typeof toolCallId === "string" && selectedToolResults.get(toolCallId) === event;
    });
  }

  static readEvents(filePath: string): ParsedEvents {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf-8");
    } catch {
      return { events: [], malformedLineCount: 0 };
    }
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    const events: TranscriptEvent[] = [];
    let malformedLineCount = 0;
    for (const line of lines) {
      try {
        events.push(JSON.parse(line));
      } catch {
        malformedLineCount++;
      }
    }
    return { events, malformedLineCount };
  }

  static eventsToMessages(events: readonly TranscriptEvent[]): Array<{
    role: string;
    content: string | ContentBlock[];
  }> {
    const messages: Array<{ role: string; content: string | ContentBlock[] }> = [];
    const rewrites = promptRewritesOf(events);
    for (const event of events) {
      switch (event.type) {
        case "message": {
          if (isDisplayOnlyMessageEvent(event)) break;
          const role = event.data.role as string;
          const content = modelContentOf(event, rewrites);
          messages.push({ role, content: Array.isArray(content) ? [...content] : content });
          break;
        }
        case "tool_use":
          break;
        case "tool_result": {
          const { toolCallId, result, error, contentBlocks } = event.data as {
            toolCallId: string;
            result?: string;
            error?: string;
            contentBlocks?: ContentBlock[];
          };
          const block: ContentBlock = {
            type: "tool_result",
            tool_use_id: toolCallId,
            content: error
              ? `Error: ${error}`
              : Array.isArray(contentBlocks) && contentBlocks.length > 0
                ? contentBlocks
                : (result ?? "(no output)"),
          };
          const last = messages[messages.length - 1];
          if (last?.role === "user" && Array.isArray(last.content)) {
            (last.content as ContentBlock[]).push(block);
          } else {
            messages.push({ role: "user", content: [block] });
          }
          break;
        }
        case "summary": {
          const { summary } = event.data as { summary: string };
          messages.push({
            role: "user",
            content: `<system-reminder>Previous conversation was summarized:\n${summary}</system-reminder>`,
          });
          break;
        }
        case "context_transfer": {
          const { summary, handoffId } = event.data as { summary: string; handoffId?: string };
          messages.push({
            role: "user",
            content: handoffId
              ? `<system-reminder>Session handoff received:\n${summary}</system-reminder>`
              : `<system-reminder>Background context transferred from a selected conversation range:\n${summary}</system-reminder>`,
          });
          break;
        }
        case "range_archive": {
          // A hand-picked context range is an explicit user selection: inject
          // the archive summary as context but do NOT replace/drop the
          // messages inside its span the way toMessages() does — the caller
          // asked for exactly this range and expects to see it in full.
          const { summary } = event.data as { summary: string };
          messages.push({
            role: "user",
            content: `<system-reminder>Archived summary for part of this range:\n${summary}</system-reminder>`,
          });
          break;
        }
      }
    }
    return messages;
  }

  /**
   * Select one inclusive, stable event-id range and project only LLM-context
   * events from it. Audit/UI events remain part of sourceEventCount but never
   * enter the package prompt.
   */
  static selectContextRange(
    events: readonly TranscriptEvent[],
    range: ContextEventRange,
    options: {
      includeTurnBoundaries?: boolean;
      includeToolHistory?: boolean;
      normalizeExternalToolOrder?: boolean;
    } = {},
  ): SelectedContextRange {
    const fromMatches = events
      .map((event, index) => (event.id === range.fromEventId ? index : -1))
      .filter((index) => index >= 0);
    const toMatches = events
      .map((event, index) => (event.id === range.toEventId ? index : -1))
      .filter((index) => index >= 0);
    if (fromMatches.length !== 1 || toMatches.length !== 1) {
      throw new Error("Context range endpoints must each identify exactly one source event");
    }
    const fromIndex = fromMatches[0]!;
    const toIndex = toMatches[0]!;
    if (fromIndex > toIndex) throw new Error("Context range endpoints are out of order");

    const frozen = events.slice(fromIndex, toIndex + 1);
    if (frozen[0]?.type === "session_meta" || frozen.at(-1)?.type === "session_meta") {
      throw new Error("Context range cannot use session metadata as a boundary");
    }
    // A hand-picked range carries the conversation, not the engine's context.
    const selected = frozen.filter(
      (event) =>
        (options.includeTurnBoundaries && event.type === "turn_boundary") ||
        (CONTEXT_EVENT_TYPES.has(event.type) &&
          !isContextMessageEvent(event) &&
          !isDisplayOnlyMessageEvent(event)),
    );
    let replay: TranscriptEvent[];
    if (options.includeToolHistory === false) {
      replay = selected.flatMap(withoutToolHistory);
    } else {
      const normalized = options.normalizeExternalToolOrder
        ? normalizeExternalToolRounds(selected)
        : selected;
      if (!normalized)
        throw new Error("Context range contains an incomplete or mismatched tool round");
      validateSelectedToolPairs(normalized);
      replay = normalized;
    }
    const detached = structuredClone(replay);
    return {
      events: detached,
      messages: Transcript.eventsToMessages(detached) as Message[],
      sourceEventCount: frozen.length,
    };
  }

  static loadFromFile(filePath: string): Transcript {
    const transcript = new Transcript(filePath);
    if (!existsSync(filePath)) return transcript;

    const content = readFileSync(filePath, "utf-8");
    const lines = content.split("\n").filter((l) => l.trim());

    const events: TranscriptEvent[] = [];
    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as TranscriptEvent);
      } catch {
        // Skip malformed lines
      }
    }
    transcript.loadEvents(events);

    // Repair pairing on load
    transcript.repairToolResultPairs();

    return transcript;
  }

  /**
   * Load only the newest `maxTailBytes` for idempotent host appends. Callers
   * dedupe ids written moments earlier, which always sit in the tail; the
   * full audit file is never parsed. Small files use the normal loader.
   * Event ids are random (nanoid), so a partial history cannot collide; the
   * turn number is floored at the newest tail event's turn so appends never
   * regress it when no turn_boundary falls inside the window.
   */
  static loadTailForAppend(filePath: string, maxTailBytes: number = 4 * 1024 * 1024): Transcript {
    if (!existsSync(filePath)) return new Transcript(filePath);
    const fd = openSync(filePath, "r");
    try {
      return Transcript.readAppendTail(new Transcript(filePath), fd, maxTailBytes);
    } finally {
      closeSync(fd);
    }
  }

  /** Reconcile and append display receipts against one verified regular file. */
  static withTailForAppend(
    filePath: string,
    mutate: (transcript: Pick<Transcript, "appendMessage" | "hasClientMessageId">) => void,
    maxTailBytes = 4 * 1024 * 1024,
  ): void {
    withVerifiedAppend(filePath, (fd, appendLine, assertOpen) => {
      const transcript = new Transcript(filePath, (_, line) => appendLine(line), {
        [openedTranscript]: true,
      });
      Transcript.readAppendTail(transcript, fd, maxTailBytes);
      mutate({
        hasClientMessageId: (id) => transcript.hasClientMessageId(id),
        appendMessage: (...args) => {
          assertOpen();
          return transcript.appendMessage(...args);
        },
      });
      if (transcript.dirty) throw Error("Transcript receipt write failed");
    });
  }

  private static readAppendTail(
    transcript: Transcript,
    fd: number,
    maxTailBytes: number,
  ): Transcript {
    const { events, complete } = readAppendEvents(fd, maxTailBytes);
    transcript.loadEvents(events);
    if (complete) transcript.repairToolResultPairs();
    else
      for (const event of events) {
        if (typeof event.turnNumber === "number" && event.turnNumber > transcript.currentTurn)
          transcript.currentTurn = event.turnNumber;
      }
    return transcript;
  }

  /**
   * Load the active replay for a model run while leaving the append-only audit
   * transcript untouched on disk. A host-authored from-less range archive
   * replaces everything before its `to` anchor, so a large Mimi transcript can
   * retain only that boundary and the live tail in memory. If the boundary is
   * absent, too old, malformed, or not self-contained in the bounded tail, we
   * fail open to the full loader.
   */
  static loadContextFromFile(
    filePath: string,
    maxTailBytes: number = DEFAULT_CONTEXT_TAIL_SCAN_BYTES,
  ): Transcript {
    if (!existsSync(filePath)) return new Transcript(filePath);
    let tail: string;
    try {
      const fd = openSync(filePath, "r");
      try {
        const fileSize = fstatSync(fd).size;
        if (fileSize <= maxTailBytes) return Transcript.loadFromFile(filePath);
        const length = Math.min(fileSize, Math.max(1, maxTailBytes));
        const buffer = Buffer.allocUnsafe(length);
        const bytesRead = readSync(fd, buffer, 0, length, fileSize - length);
        let window = buffer.subarray(0, bytesRead);
        const newline = window.indexOf(0x0a);
        if (newline < 0) return Transcript.loadFromFile(filePath);
        window = window.subarray(newline + 1);
        tail = window.toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return Transcript.loadFromFile(filePath);
    }

    const events: TranscriptEvent[] = [];
    for (const line of tail.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as TranscriptEvent);
      } catch {
        // A malformed tail must not turn a partial window into authoritative
        // context. The normal loader keeps its established skip behavior.
        return Transcript.loadFromFile(filePath);
      }
    }
    // Checkpoint validity references its note and covered cursor. A bounded
    // range-archive tail may omit either, so use the full loader here.
    if (events.some((event) => event.type === "context_checkpoint")) {
      return Transcript.loadFromFile(filePath);
    }
    let markerIndex = -1;
    let toClientMessageId: string | undefined;
    for (const [index, event] of events.entries()) {
      if (event.type !== "range_archive") continue;
      const data = event.data as {
        summary?: unknown;
        toClientMessageId?: unknown;
        fromClientMessageId?: unknown;
      };
      if (
        data.fromClientMessageId === undefined &&
        typeof data.summary === "string" &&
        typeof data.toClientMessageId === "string"
      ) {
        markerIndex = index;
        toClientMessageId = data.toClientMessageId;
      }
    }
    if (markerIndex < 0 || !toClientMessageId) return Transcript.loadFromFile(filePath);
    const anchorIndex = events.findIndex(
      (event, index) =>
        index < markerIndex &&
        event.type === "message" &&
        (event.data as { clientMessageId?: unknown }).clientMessageId === toClientMessageId,
    );
    if (anchorIndex < 0) return Transcript.loadFromFile(filePath);

    let startIndex = anchorIndex;
    for (let index = anchorIndex - 1; index >= 0; index -= 1) {
      if (events[index]?.type !== "turn_boundary") continue;
      startIndex = index;
      break;
    }
    const transcript = new Transcript(filePath);
    transcript.loadEvents(events.slice(startIndex));
    transcript.repairToolResultPairs();
    return transcript;
  }

  private loadEvents(events: readonly TranscriptEvent[]): void {
    this.events = structuredClone([...events]);
    this.currentTurn = 0;
    for (const event of this.events) {
      if (event.type === "turn_boundary") {
        this.currentTurn =
          typeof event.data.turnNumber === "number" ? event.data.turnNumber : this.currentTurn + 1;
      }
    }
  }
}

function isEngineResultReceipt(value: unknown): value is EngineResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Partial<EngineResult>;
  const usage = result.usage;
  return (
    typeof result.text === "string" &&
    typeof result.reason === "string" &&
    (result.completionKind === undefined ||
      result.completionKind === "background_wait" ||
      result.completionKind === "goal_control_stop" ||
      result.completionKind === "limit_stop") &&
    typeof result.sessionId === "string" &&
    typeof result.turnCount === "number" &&
    Number.isSafeInteger(result.turnCount) &&
    Boolean(usage) &&
    typeof usage?.promptTokens === "number" &&
    typeof usage?.completionTokens === "number" &&
    typeof usage?.totalTokens === "number"
  );
}

/**
 * External runtimes persist tool events as they arrive, including results
 * that arrive after a later assistant message. Core replay needs the entire
 * result batch immediately after its assistant message. Move the matching
 * tool events in the child only, within the same conversation turn.
 */
export function normalizeExternalToolRounds(
  events: readonly TranscriptEvent[],
): TranscriptEvent[] | undefined {
  const batches = new Map<TranscriptEvent, string[]>();
  const uses = new Map<string, TranscriptEvent>();
  const results = new Map<string, TranscriptEvent>();
  const pending = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_use" || event.type === "tool_result") {
      const id = event.data.toolCallId;
      if (typeof id !== "string" || !id) return undefined;
      if (event.type === "tool_use") {
        if (uses.has(id)) return undefined;
        uses.set(id, event);
      } else {
        if (!uses.has(id) || !pending.delete(id)) return undefined;
        results.set(id, event);
      }
    } else if (event.type === "message" && event.data.role === "assistant") {
      const content = event.data.content;
      if (!Array.isArray(content)) continue;
      const ids: string[] = [];
      for (const block of content as ContentBlock[]) {
        if (block.type !== "tool_use") continue;
        if (
          typeof block.id !== "string" ||
          !block.id ||
          pending.has(block.id) ||
          results.has(block.id)
        )
          return undefined;
        ids.push(block.id);
        pending.add(block.id);
      }
      if (ids.length > 0) batches.set(event, ids);
    } else if (
      (pending.size > 0 || uses.size !== results.size) &&
      (event.type === "message" ||
        event.type === "turn_boundary" ||
        event.type === "summary" ||
        event.type === "context_transfer" ||
        event.type === "context_checkpoint" ||
        event.type === "range_archive")
    ) {
      return undefined;
    }
  }
  if (pending.size > 0 || uses.size !== results.size) return undefined;

  const normalized: TranscriptEvent[] = [];
  for (const event of events) {
    if (event.type === "tool_use" || event.type === "tool_result") continue;
    normalized.push(event);
    const ids = batches.get(event);
    if (!ids) continue;
    for (const id of ids) normalized.push(uses.get(id)!, results.get(id)!);
  }
  return normalized;
}

function withoutToolHistory(event: TranscriptEvent): TranscriptEvent[] {
  if (event.type === "tool_use" || event.type === "tool_result") return [];
  if (event.type !== "message") return [event];
  if (event.data.role === "tool") return [];
  const content = event.data.content;
  if (!Array.isArray(content)) return [event];
  const blocks = (content as ContentBlock[]).filter(
    (block) => block.type !== "tool_use" && block.type !== "tool_result",
  );
  if (blocks.length === content.length) return [event];
  return blocks.length > 0 ? [{ ...event, data: { ...event.data, content: blocks } }] : [];
}

function validateSelectedToolPairs(events: readonly TranscriptEvent[]): void {
  const providerUses: string[] = [];
  const metadataUses: string[] = [];
  const results: string[] = [];

  for (const event of events) {
    if (event.type === "message") {
      const content = event.data.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as ContentBlock[]) {
        if (block.type === "tool_use" && typeof block.id === "string") providerUses.push(block.id);
      }
    } else if (event.type === "tool_use") {
      if (typeof event.data.toolCallId === "string") metadataUses.push(event.data.toolCallId);
    } else if (event.type === "tool_result") {
      if (typeof event.data.toolCallId === "string") results.push(event.data.toolCallId);
    }
  }

  if (new Set(providerUses).size !== providerUses.length) {
    throw new Error("Context range contains duplicate provider tool metadata");
  }
  if (new Set(metadataUses).size !== metadataUses.length) {
    throw new Error("Context range contains duplicate tool metadata");
  }
  if (new Set(results).size !== results.length) {
    throw new Error("Context range contains duplicate tool results");
  }
  if (
    providerUses.length !== metadataUses.length ||
    providerUses.some((id, index) => metadataUses[index] !== id)
  ) {
    throw new Error("Context range has orphaned or mismatched tool metadata");
  }

  const pending = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_use") {
      const id = event.data.toolCallId;
      if (typeof id === "string") pending.add(id);
    } else if (event.type === "tool_result") {
      const id = event.data.toolCallId;
      if (typeof id !== "string" || !pending.delete(id)) {
        throw new Error("Context range contains an orphaned or out-of-order tool result");
      }
    }
  }
  if (pending.size > 0) throw new Error("Context range ends with an unfinished tool round");
}
