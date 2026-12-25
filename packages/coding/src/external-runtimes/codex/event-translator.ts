/**
 * Codex app-server notifications → CodeShell `StreamEvent`.
 *
 * Shapes come from the generated bindings of a real codex-cli 0.145.0
 * (`codex app-server generate-ts`). The ordering rules below are NOT inferred
 * from the schema — they are the expensive lessons recorded in the
 * `makecindy/cindy` reference implementation (design §16), which we read rather
 * than rediscover:
 *
 *  - `turn/completed` **can be delivered more than once**. Only the first may
 *    close the turn.
 *  - Items **arrive after `turn/completed`**. Clearing the current turn id is not
 *    enough; a late item would re-open a turn whose completion was already
 *    consumed, leaving the session permanently "busy".
 *  - `turn/started` for a turn can arrive **before** the `turn/start` RPC
 *    response, and so can `turn/completed`. Neither may resurrect a turn that has
 *    already reached a terminal state.
 *
 * Hence: a per-turn tombstone that outlives the turn, for completed AND errored
 * turns alike. Dropping a stale event is always preferable to reopening a turn.
 *
 * §15.2 also applies: a CodeShell Host Tool already emits its own lifecycle
 * through `ToolExecutor`, so this translator must NOT emit a second tool card for
 * it. Third-party MCP servers have no CodeShell-side lifecycle and do get cards.
 */
import {
  codexItemPresentation,
  type StreamEvent,
  type TerminalReason,
} from "@cjhyy/code-shell-core/extension";
import { externalItemSource as itemSource, visiblePresentation } from "../shared/item-source.js";
import { parseCodexFileChanges } from "./file-changes.js";

type FileChange = NonNullable<
  Extract<StreamEvent, { type: "tool_result" }>["result"]["fileChanges"]
>[number];
const FILE_STATUS = { add: "added", delete: "deleted", update: "modified" } as const;

/** The app-server's own change list, structured once here for every consumer. */
function fileChangesOf(changes: unknown): FileChange[] | undefined {
  const files = parseCodexFileChanges(changes);
  return files?.length
    ? files.map(({ path, kind, movePath, diff, diffFormat, added, removed }) => ({
        path,
        status: FILE_STATUS[kind],
        ...(movePath ? { movePath } : {}),
        ...(diff !== undefined ? { diff } : {}),
        ...(diffFormat ? { diffFormat } : {}),
        added,
        removed,
      }))
    : undefined;
}

/** MCP server name CodeShell advertises its own tools under. */
const CODESHELL_MCP_SERVER = "codeshell_tools";

/** Cap on remembered finished turns — a session is long-lived, the set is not. */
const MAX_TOMBSTONES = 256;

/** Thread items that represent observable runtime work rather than prose/state. */
const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "sleep",
  "imageGeneration",
]);

/** Open command streams remembered per translator; a turn rarely has more. */
const MAX_COMMAND_STREAMS = 64;

/**
 * One `item/commandExecution/outputDelta` piece of a visible, still-running
 * command. `turnId` is the CLI's own turn id; the Host maps it to its run id
 * where it trusts the binding. `offset` counts UTF-16 code units already
 * forwarded for this command.
 */
export interface CodexCommandOutputChunk {
  threadId: string;
  turnId: string;
  itemId: string;
  offset: number;
  delta: string;
}

export interface CodexEventTranslatorOptions {
  onAsyncQuestions?: (turnId: string, itemId: string, questions: unknown) => boolean;
  /** The ONE Codex thread this translator serves. */
  threadId: string;
  /** CodeShell business session id, for correlating logs. */
  sessionId: string;
  /** Override the suppressed MCP server name (tests). */
  codeshellServerName?: string;
  /**
   * Private live command output. Never part of the event stream: it is not
   * assistant text, not tool arguments, and the completed item still carries
   * the whole output exactly once.
   */
  onCommandOutput?: (chunk: CodexCommandOutputChunk) => void;
}

type TurnTokenUsage = {
  promptTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * A thread item's fields minus its identity, i.e. the tool's arguments. Output
 * fields are excluded so a completed item's arguments can be compared against
 * the ones seen when it opened.
 */
const ITEM_OUTPUT_KEYS = new Set([
  "id",
  "type",
  "aggregatedOutput",
  "output",
  "text",
  "result",
  "changes",
  "error",
  "status",
  "startedAtMs",
  "completedAtMs",
  "exitCode",
  "durationMs",
]);

function toolArgsOf(item: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (!ITEM_OUTPUT_KEYS.has(key)) args[key] = value;
  }
  return args;
}

/**
 * The name a tool card shows. An MCP call is named like every other MCP tool
 * (`mcp__<server>__<tool>`) instead of by its item type, which says nothing
 * about what was called.
 */
function toolNameOf(item: Record<string, unknown>, type: string): string {
  if (type !== "mcpToolCall") return type;
  const server = str(item.server);
  const tool = str(item.tool);
  return server && tool ? `mcp__${server}__${tool}` : type;
}

function toolErrorOf(item: Record<string, unknown>, type: string): string | undefined {
  const detail = str(asRecord(item.error)?.message) ?? str(item.error);
  if (detail) return detail;
  // A completed app-server item means the operation settled, not that its
  // command succeeded. In particular, nonzero exits often have no error object.
  if (type === "commandExecution" && Number.isInteger(item.exitCode) && item.exitCode !== 0) {
    return `Command exited with code ${item.exitCode}.`;
  }
  if (item.status === "failed") return `${type} failed.`;
  if (item.status === "declined") return `${type} was declined.`;
  return undefined;
}

/**
 * Map a Codex turn status onto a CodeShell `TerminalReason`.
 *
 * `interrupted` must not become `completed`: a stopped turn that reports success
 * makes downstream notifications ("done!") actively wrong.
 */
function terminalReasonFor(status: string | undefined): TerminalReason {
  switch (status) {
    case "interrupted":
    case "cancelled":
      return "aborted_streaming";
    case "failed":
      return "model_error";
    case "completed":
      return "completed";
    default:
      return "replay_incomplete";
  }
}

export class CodexEventTranslator {
  private readonly threadId: string;
  private readonly codeshellServer: string;
  private turnNumber = 0;
  private threadStatus?: Extract<StreamEvent, { type: "runtime_thread_status" }>["status"];
  private activeTurnId: string | undefined;
  private usageTurnId: string | undefined;
  private cumulativeUsage: TurnTokenUsage = {};
  private turnUsageBaseline: TurnTokenUsage = {};
  private turnUsage: TurnTokenUsage = {};
  /** Turns that reached a terminal state. Late events for these are dropped. */
  private readonly finishedTurns = new Set<string>();
  /**
   * Serialized arguments each tool item was OPENED with, keyed by item id.
   * Codex allocates an item before its arguments are known (a webSearch opens
   * with `query: ""`), so on completion we compare and emit the settled values
   * when they differ — otherwise the transcript keeps the empty snapshot.
   */
  private readonly openedToolArgs = new Map<string, string>();
  /** Text streamed so far for each agentMessage item of the current turn. */
  private readonly agentText = new Map<string, string>();
  /** agentMessage items already settled by `item/completed` this turn. */
  private readonly settledMessages = new Set<string>();
  /** Visible commands that started in the active turn and have not completed. */
  private readonly commandStreams = new Map<string, { turnId: string; offset: number }>();
  /**
   * Every tool item settled by `item/completed` in the active turn, by id only.
   * A start the CLI replays after completion, however late in the turn, must
   * not reopen the item or take an output slot. Exact for the whole turn: its
   * memory is the total length of the distinct ids settled in this turn, and
   * it is released with the rest of the turn state, never carried over.
   */
  private readonly settledTools = new Set<string>();
  private readonly onCommandOutput?: (chunk: CodexCommandOutputChunk) => void;
  private readonly onAsyncQuestions?: CodexEventTranslatorOptions["onAsyncQuestions"];

  constructor(options: CodexEventTranslatorOptions) {
    this.threadId = options.threadId;
    this.codeshellServer = options.codeshellServerName ?? CODESHELL_MCP_SERVER;
    this.onCommandOutput = options.onCommandOutput;
    this.onAsyncQuestions = options.onAsyncQuestions;
  }

  /**
   * Translate one notification. Returns zero or more events — zero is a normal,
   * common outcome (unknown method, other thread, stale turn), never an error.
   *
   * Deliberately total: the app-server is experimental and adds notifications
   * between versions, so an unrecognised or malformed one must not take a session
   * down.
   */
  translate(notification: unknown): StreamEvent[] {
    const envelope = asRecord(notification);
    if (!envelope) return [];
    const method = str(envelope.method);
    const params = asRecord(envelope.params);
    if (!method || !params) return [];

    // Thread scoping. `thread/started` is the documented exception: it carries
    // the id at `params.thread.id` rather than the usual top-level field.
    const nestedThread = asRecord(params.thread);
    const threadId = str(params.threadId) ?? str(nestedThread?.id);
    if (threadId && threadId !== this.threadId) return [];

    switch (method) {
      case "turn/started":
        return this.onTurnStarted(params);
      case "turn/completed":
        return this.onTurnCompleted(params);
      case "error":
        return this.onError(params);
      case "item/agentMessage/delta":
        return this.onAgentDelta(params);
      case "item/commandExecution/outputDelta":
        return threadId === this.threadId ? this.onCommandOutputDelta(params) : [];
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.onReasoningDelta(params);
      case "thread/status/changed":
        return threadId === this.threadId ? this.onThreadStatus(params) : [];
      case "thread/tokenUsage/updated":
        return this.onTokenUsage(params);
      case "item/started":
        return this.onItemStarted(params);
      case "item/completed":
        return this.onItemCompleted(params);
      default:
        // Rate limits, plan updates and MCP status are not chat events.
        return [];
    }
  }

  private onThreadStatus(params: Record<string, unknown>): StreamEvent[] {
    const raw = asRecord(params.status);
    if (!this.activeTurnId || !raw || this.isStale(str(params.turnId))) return [];
    let next: typeof this.threadStatus;
    if (raw.type === "systemError") next = "system_error";
    else if (raw.type === "active" && Array.isArray(raw.activeFlags)) {
      if (raw.activeFlags.includes("waitingOnApproval")) next = "waiting_approval";
      else if (raw.activeFlags.includes("waitingOnUserInput")) next = "waiting_input";
      else if (raw.activeFlags.length === 0) next = "active";
    }
    if (!next || next === this.threadStatus) return [];
    const previous = this.threadStatus;
    this.threadStatus = next;
    if (!previous && next === "active") return [];
    return [{ type: "runtime_thread_status", status: next }];
  }

  /** True when an event belongs to a turn that has already finished. */
  private isStale(turnId: string | undefined): boolean {
    if (!turnId) return false;
    if (this.finishedTurns.has(turnId)) return true;
    // A turn id we have never seen, while another turn is live, is a straggler
    // from a superseded turn — not an implicit new turn.
    return this.activeTurnId !== undefined && turnId !== this.activeTurnId;
  }

  private tombstone(turnId: string): void {
    this.finishedTurns.add(turnId);
    if (this.finishedTurns.size > MAX_TOMBSTONES) {
      const oldest = this.finishedTurns.values().next().value;
      if (oldest !== undefined) this.finishedTurns.delete(oldest);
    }
  }

  /**
   * A terminal that names a turn other than the live one. It finishes that
   * turn only: the live turn keeps its ownership, streams and settled items.
   */
  private endsOtherTurn(turnId: string | undefined): boolean {
    if (!turnId || this.activeTurnId === undefined || turnId === this.activeTurnId) return false;
    this.tombstone(turnId);
    return true;
  }

  private remember(turnId: string): void {
    this.tombstone(turnId);
    // A tool item opened but never completed (interrupt, crash) would otherwise
    // keep its entry forever on this long-lived translator.
    this.openedToolArgs.clear();
    this.clearTurnItems();
  }

  /** Per-turn item state; a finished or superseded turn streams nothing more. */
  private clearTurnItems(): void {
    this.agentText.clear();
    this.settledMessages.clear();
    this.commandStreams.clear();
    this.settledTools.clear();
  }

  private onTurnStarted(params: Record<string, unknown>): StreamEvent[] {
    const turn = asRecord(params.turn);
    const turnId = str(turn?.id) ?? str(params.turnId);
    // A `turn/started` for an already-finished turn is an orphan (its RPC failed
    // and the daemon created the turn anyway, or completion beat it here). It
    // must not reactivate the session.
    if (turnId && this.finishedTurns.has(turnId)) return [];
    if (turnId && turnId === this.activeTurnId) return [];
    this.activeTurnId = turnId;
    this.clearTurnItems();
    this.threadStatus = undefined;
    // Usage may arrive before turn/started. Keep the counts already attributed
    // to this turn, and reset only when a different user turn begins.
    if (!turnId || turnId !== this.usageTurnId) this.resetTurnUsage(turnId);
    this.turnNumber += 1;
    return [{ type: "stream_request_start", turnNumber: this.turnNumber }];
  }

  private onTurnCompleted(params: Record<string, unknown>): StreamEvent[] {
    const turn = asRecord(params.turn);
    const turnId = str(turn?.id) ?? str(params.turnId);
    // Duplicate delivery is expected; only the first completion closes the turn.
    if (turnId && this.finishedTurns.has(turnId)) return [];
    if (this.endsOtherTurn(turnId)) return [];
    if (turnId) this.remember(turnId);
    this.activeTurnId = undefined;
    const reason = terminalReasonFor(str(turn?.status));
    if (reason === "model_error") {
      const error = asRecord(turn?.error);
      const detail = str(error?.message) ?? str(error?.additionalDetails);
      if (detail) {
        return [
          { type: "error", error: detail },
          { type: "turn_complete", reason },
        ];
      }
    }
    return [{ type: "turn_complete", reason }];
  }

  private onError(params: Record<string, unknown>): StreamEvent[] {
    // A retryable error is not terminal. Reporting completion here would close
    // the turn in the UI while Codex is still working on it — and 401 retries in
    // particular fire about once a second, so this would also storm.
    if (params.willRetry === true) return [];
    const turnId = str(params.turnId);
    if (turnId && this.finishedTurns.has(turnId)) return [];
    if (this.endsOtherTurn(turnId)) return [];
    if (turnId) this.remember(turnId);
    this.activeTurnId = undefined;
    const error = asRecord(params.error);
    const message = str(error?.message) ?? str(error?.additionalDetails) ?? "Codex turn failed";
    return [
      { type: "error", error: message },
      { type: "turn_complete", reason: "model_error" },
    ];
  }

  private onAgentDelta(params: Record<string, unknown>): StreamEvent[] {
    if (this.isStale(str(params.turnId))) return [];
    const delta = str(params.delta);
    if (!delta) return [];
    const itemId = str(params.itemId);
    if (!itemId) return [{ type: "text_delta", text: delta }];
    // The completion already published this item's whole text.
    if (this.settledMessages.has(itemId)) return [];
    this.agentText.set(itemId, (this.agentText.get(itemId) ?? "") + delta);
    return [{ type: "text_delta", text: delta, itemSource: itemSource(itemId) }];
  }

  private onReasoningDelta(params: Record<string, unknown>): StreamEvent[] {
    if (this.isStale(str(params.turnId))) return [];
    const delta = str(params.delta);
    if (!delta) return [];
    const itemId = str(params.itemId);
    return [
      {
        type: "thinking_delta",
        text: delta,
        ...(itemId ? { itemSource: itemSource(itemId) } : {}),
      },
    ];
  }

  /**
   * Reconcile a completed agentMessage with what streamed: only the missing
   * suffix is new text; a completion alone carries the whole reply; a
   * completion that contradicts the stream settles the item to its final text.
   */
  private onAgentMessageCompleted(item: Record<string, unknown>, itemId: string): StreamEvent[] {
    if (this.settledMessages.has(itemId)) return [];
    const text = typeof item.text === "string" ? item.text : undefined;
    if (text === undefined) return [];
    this.settledMessages.add(itemId);
    const streamed = this.agentText.get(itemId) ?? "";
    this.agentText.delete(itemId);
    if (text.startsWith(streamed)) {
      const rest = text.slice(streamed.length);
      return rest ? [{ type: "text_delta", text: rest, itemSource: itemSource(itemId) }] : [];
    }
    return [
      {
        type: "assistant_message",
        message: { role: "assistant", content: [{ type: "text", text }] },
        itemSource: itemSource(itemId),
      },
    ];
  }

  /**
   * Live output of a command this translator showed as started, in the active
   * turn of this thread, and not yet completed. Everything else — another
   * thread or turn, an unknown, hidden or finished item, a malformed frame —
   * is dropped. Nothing is returned as a `StreamEvent`.
   */
  private onCommandOutputDelta(params: Record<string, unknown>): StreamEvent[] {
    const turnId = str(params.turnId);
    const itemId = str(params.itemId);
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!turnId || !itemId || !delta || !this.activeTurnId || turnId !== this.activeTurnId)
      return [];
    const stream = this.commandStreams.get(itemId);
    if (!stream || stream.turnId !== turnId) return [];
    const offset = stream.offset;
    stream.offset += delta.length;
    try {
      this.onCommandOutput?.({ threadId: this.threadId, turnId, itemId, offset, delta });
    } catch {
      // The consumer owns its failures; translation must stay total.
    }
    return [];
  }

  private trackCommand(params: Record<string, unknown>, itemId: string): void {
    const turnId = this.activeTurnId;
    const announced = str(params.turnId);
    if (!turnId || (announced !== undefined && announced !== turnId)) return;
    if (this.commandStreams.has(itemId)) return; // A repeated start keeps its offset.
    if (this.commandStreams.size >= MAX_COMMAND_STREAMS) return;
    this.commandStreams.set(itemId, { turnId, offset: 0 });
  }

  private resetTurnUsage(turnId: string | undefined): void {
    this.usageTurnId = turnId;
    this.turnUsageBaseline = { ...this.cumulativeUsage };
    this.turnUsage = {};
  }

  private updateTurnUsage(
    key: keyof TurnTokenUsage,
    last: number | undefined,
    total: number | undefined,
  ): number | undefined {
    if (total !== undefined) {
      if (
        this.turnUsage[key] === undefined &&
        this.turnUsageBaseline[key] !== undefined &&
        total < this.turnUsageBaseline[key]
      ) {
        // A provider accounting window can restart between turns. Rebase the
        // first update only: a lower snapshot during the same turn may instead
        // be an out-of-order delivery, which must not count as fresh work.
        this.turnUsageBaseline[key] = 0;
        this.cumulativeUsage[key] = 0;
      }
      // A resumed thread has history, but no local baseline yet. Its first
      // update identifies that history as total - last. Subsequent updates use
      // cumulative differences, so repeated notifications never add usage twice
      // and intermediate model requests remain counted throughout the turn.
      this.turnUsageBaseline[key] ??= Math.max(0, total - (last ?? 0));
      this.turnUsage[key] = Math.max(this.turnUsage[key] ?? 0, total - this.turnUsageBaseline[key]);
      this.cumulativeUsage[key] = Math.max(this.cumulativeUsage[key] ?? 0, total);
    } else if (last !== undefined) {
      // Older/partial notifications have no reliable request identity. Preserve
      // the snapshot without adding it repeatedly as if each delivery were work.
      this.turnUsage[key] = Math.max(this.turnUsage[key] ?? 0, last);
    }
    return this.turnUsage[key];
  }

  private onTokenUsage(params: Record<string, unknown>): StreamEvent[] {
    const turnId = str(params.turnId) ?? this.activeTurnId;
    if (this.isStale(turnId)) return [];
    const usage = asRecord(params.tokenUsage);
    const total = asRecord(usage?.total);
    const last = asRecord(usage?.last);
    const number = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    const promptTokens = number(last?.inputTokens);
    if (promptTokens === undefined) return [];
    if (turnId && turnId !== this.usageTurnId) this.resetTurnUsage(turnId);
    const cacheReadTokens = number(last?.cachedInputTokens);
    const cumulativePromptTokens = number(total?.inputTokens);
    const cumulativeCacheReadTokens = number(total?.cachedInputTokens);
    const cacheCreationTokens = number(last?.cacheWriteInputTokens);
    const cumulativeCacheCreationTokens = number(total?.cacheWriteInputTokens);
    const completionTokens = number(last?.outputTokens);
    const cumulativeCompletionTokens = number(total?.outputTokens);
    const singleTurnPromptTokens = this.updateTurnUsage(
      "promptTokens",
      promptTokens,
      cumulativePromptTokens,
    );
    const singleTurnCacheReadTokens = this.updateTurnUsage(
      "cacheReadTokens",
      cacheReadTokens,
      cumulativeCacheReadTokens,
    );
    const singleTurnCacheCreationTokens = this.updateTurnUsage(
      "cacheCreationTokens",
      cacheCreationTokens,
      cumulativeCacheCreationTokens,
    );
    return [
      {
        type: "usage_update",
        promptTokens,
        promptTokensSource: "provider_usage",
        promptTokensConfidence: "high",
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
        singleTurnPromptTokens,
        ...(singleTurnCacheReadTokens !== undefined ? { singleTurnCacheReadTokens } : {}),
        ...(singleTurnCacheCreationTokens !== undefined ? { singleTurnCacheCreationTokens } : {}),
        ...(cumulativePromptTokens !== undefined ? { cumulativePromptTokens } : {}),
        ...(cumulativeCacheReadTokens !== undefined ? { cumulativeCacheReadTokens } : {}),
        ...(cumulativeCacheCreationTokens !== undefined ? { cumulativeCacheCreationTokens } : {}),
        ...(completionTokens !== undefined ? { completionTokens } : {}),
        ...(cumulativeCompletionTokens !== undefined ? { cumulativeCompletionTokens } : {}),
      },
    ];
  }

  /**
   * A CodeShell Host Tool call must not produce a card here — `ToolExecutor`
   * already emits one, and two unsynchronised sources for one operation is
   * exactly what §15.2 forbids. Only OUR server is suppressed; a third-party MCP
   * server has no CodeShell-side lifecycle, so dropping it would lose the card.
   */
  private isCodeshellHostTool(item: Record<string, unknown> | undefined): boolean {
    if (!item) return false;
    if (str(item.type) !== "mcpToolCall") return false;
    return str(item.server) === this.codeshellServer;
  }

  private onItemStarted(params: Record<string, unknown>): StreamEvent[] {
    if (this.isStale(str(params.turnId))) return [];
    const item = asRecord(params.item);
    const id = str(item?.id);
    const type = str(item?.type);
    if (!item || !id || !type) return [];
    if (!TOOL_ITEM_TYPES.has(type)) return [];
    if (this.isCodeshellHostTool(item)) return [];
    if (this.settledTools.has(id)) return [];
    const args = toolArgsOf(item);
    this.openedToolArgs.set(id, JSON.stringify(args));
    if (type === "commandExecution") this.trackCommand(params, id);
    const server = type === "mcpToolCall" ? str(item.server) : undefined;
    return [
      {
        type: "tool_use_start",
        toolCall: {
          id,
          toolName: toolNameOf(item, type),
          ...(server ? { serverName: server } : {}),
          args,
          presentation: presentationOf(type),
        },
        itemSource: itemSource(id),
      },
    ];
  }

  private onItemCompleted(params: Record<string, unknown>): StreamEvent[] {
    if (this.isStale(str(params.turnId))) return [];
    const item = asRecord(params.item);
    const id = str(item?.id);
    const type = str(item?.type);
    if (!item || !id || !type) return [];
    if (type === "agentMessage") {
      if (
        params.threadId === this.threadId &&
        typeof params.turnId === "string" &&
        params.turnId === this.activeTurnId &&
        !this.settledMessages.has(id) &&
        item.delivery === "async" &&
        this.onAsyncQuestions?.(params.turnId, id, item.questions)
      ) {
        this.settledMessages.add(id);
        this.agentText.delete(id);
        return [];
      }
      return this.onAgentMessageCompleted(item, id);
    }
    if (!TOOL_ITEM_TYPES.has(type)) return [];
    if (this.isCodeshellHostTool(item)) return [];
    if (type === "commandExecution") this.commandStreams.delete(id);
    this.settledTools.add(id);
    const rawOutput =
      item.aggregatedOutput ?? item.output ?? item.text ?? item.result ?? item.changes;
    let output: string | undefined;
    if (typeof rawOutput === "string") output = rawOutput;
    else if (rawOutput !== undefined && rawOutput !== null) {
      try {
        output = JSON.stringify(rawOutput);
      } catch {
        output = String(rawOutput);
      }
    }
    const errorMessage = toolErrorOf(item, type);
    const fileChanges = type === "fileChange" ? fileChangesOf(item.changes) : undefined;
    const events: StreamEvent[] = [];
    // Correct the arguments first when they only materialized now, so the
    // recorded call shows what actually ran before its result.
    const openedArgs = this.openedToolArgs.get(id);
    this.openedToolArgs.delete(id);
    if (openedArgs !== undefined) {
      const settledArgs = toolArgsOf(item);
      if (Object.keys(settledArgs).length > 0 && JSON.stringify(settledArgs) !== openedArgs) {
        events.push({
          type: "tool_use_args_delta",
          toolCallId: id,
          args: settledArgs,
          itemSource: itemSource(id),
        });
      }
    }
    events.push({
      type: "tool_result",
      result: {
        id,
        toolName: toolNameOf(item, type),
        presentation: presentationOf(type),
        ...(output !== undefined ? { result: output } : {}),
        ...(errorMessage ? { error: errorMessage, isError: true } : {}),
        ...(fileChanges ? { fileChanges } : {}),
      },
      itemSource: itemSource(id),
    });
    return events;
  }
}

function presentationOf(type: string) {
  return visiblePresentation(codexItemPresentation(type));
}
