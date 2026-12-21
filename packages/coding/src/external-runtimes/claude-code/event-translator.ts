/**
 * Claude Code `--output-format stream-json` → CodeShell `StreamEvent`.
 *
 * Shapes measured against real `claude 2.1.220`, not inferred. The stream is a
 * mix of two vocabularies:
 *
 *  - CodeShell-ish envelopes: `system` (with `subtype: "init"`), `assistant`,
 *    `user` (carrying tool results), `result`, `rate_limit_event`.
 *  - Raw Anthropic streaming events under `type: "stream_event"` →
 *    `event.type: message_start | content_block_start | content_block_delta | …`.
 *
 * Tool lifecycle comes from the RAW events, because only they carry the tool id
 * at `content_block.id`. This translator emits text deltas for the direct
 * stream. The runtime reconciles those deltas with assistant envelopes on resume.
 *
 * Item identity is Claude's own: text and thinking are the API message id from
 * `message_start` plus the block's original `index`; tools are the `tool_use`
 * id. A frame `uuid` names one frame, never a message. Raw indexes restart in
 * every message and every sub-agent (`parent_tool_use_id`), so blocks are kept
 * per parent and replaced by each `message_start`.
 *
 * §15.2 still applies: a CodeShell Host Tool already emits its own lifecycle
 * through `ToolExecutor`, so a `mcp__codeshell_tools__*` tool_use must NOT get a
 * second card here. Claude namespaces MCP tools with that prefix, which is what
 * makes the distinction reliable.
 */
import {
  claudeCodeToolPresentation,
  type StreamEvent,
  type TerminalReason,
} from "@cjhyy/code-shell-core/extension";
import { externalItemSource as itemSource, visiblePresentation } from "../shared/item-source.js";

export interface ClaudeEventTranslatorOptions {
  /** CodeShell business session id, for correlating logs. */
  sessionId: string;
  /** MCP server name whose tool cards this translator suppresses. */
  codeshellServerName?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * One Anthropic usage object, normalised to CodeShell's contract.
 *
 * Anthropic reports uncached input, cache reads and cache writes as three
 * DISJOINT counters, while `promptTokens` is the whole prompt everywhere in
 * CodeShell — the same normalisation the native Anthropic client performs
 * (`tokenUsageFromAnthropic` in core). Without it a prompt served mostly from
 * cache looks almost empty to context, budget and cost accounting.
 */
interface NormalisedUsage {
  promptTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

function normaliseUsage(usage: Record<string, unknown> | undefined): NormalisedUsage | undefined {
  const input = count(usage?.input_tokens);
  if (input === undefined) return undefined;
  const cacheReadTokens = count(usage?.cache_read_input_tokens);
  const cacheCreationTokens = count(usage?.cache_creation_input_tokens);
  return {
    promptTokens: input + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

interface ResultUsage extends NormalisedUsage {
  completionTokens?: number;
}

/** Sum two results' usage; a counter absent from both stays absent. */
function addResultUsage(a?: ResultUsage, b?: ResultUsage): ResultUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x?: number, y?: number): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const cacheReadTokens = sum(a.cacheReadTokens, b.cacheReadTokens);
  const cacheCreationTokens = sum(a.cacheCreationTokens, b.cacheCreationTokens);
  const completionTokens = sum(a.completionTokens, b.completionTokens);
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
  };
}

/**
 * Map Claude's terminal reason onto CodeShell's.
 *
 * `error_max_turns` is distinct from a model error: reporting the wrong one sends
 * a reader looking for an outage that never happened.
 */
function terminalReasonFor(subtype: string | undefined, isError: boolean): TerminalReason {
  if (subtype === "error_max_turns") return "max_turns";
  if (subtype === "error_during_execution" || isError) return "model_error";
  return subtype === "success" ? "completed" : "replay_incomplete";
}

export class ClaudeEventTranslator {
  private readonly codeshellServer: string;
  private turnNumber = 0;
  private sessionStarted = false;
  private terminal = false;
  /** Accumulates `input_json_delta` per tool block so args land as one object. */
  private readonly toolInput = new Map<string, { name: string; json: string }>();
  /**
   * The open message of each parent (root is `""`): its API id, when the CLI
   * sent one, and which `tool_use` id each raw block index belongs to.
   */
  private readonly messages = new Map<string, { id?: string; tools: Map<number, string> }>();
  /**
   * Prompt usage of the latest top-level model request in this turn. A
   * `result.usage` sums every request since the previous `result`, which is
   * right for accounting but overstates the context N-fold (each request
   * re-reads the cache), so the context anchor comes from here.
   */
  private lastRequestUsage?: NormalisedUsage;
  /** Usage of the latest `result`, until the turn ends or is reopened. */
  private resultUsage?: ResultUsage;
  /**
   * Usage of earlier results of this turn's process. `result.usage` is not
   * cumulative across the results of one process (measured, claude 2.1.328),
   * so a superseded result's share would otherwise go unaccounted.
   */
  private supersededUsage?: ResultUsage;

  constructor(private readonly options: ClaudeEventTranslatorOptions) {
    this.codeshellServer = options.codeshellServerName ?? "codeshell_tools";
  }

  /** Reset turn-scoped state while preserving the durable Claude session id. */
  beginTurn(): void {
    this.terminal = false;
    this.toolInput.clear();
    this.messages.clear();
    this.lastRequestUsage = undefined;
    this.resultUsage = undefined;
    this.supersededUsage = undefined;
  }

  /** Activity followed a `result` in the same process; the next one is terminal. */
  reopenTurn(): void {
    this.terminal = false;
    this.supersededUsage = addResultUsage(this.supersededUsage, this.resultUsage);
    this.resultUsage = undefined;
  }

  /** Claude session id, learned from the `system/init` line. */
  runtimeSessionId?: string;

  /**
   * Translate one NDJSON line. Zero events is a normal outcome (housekeeping,
   * unknown type). Deliberately total: an unrecognised or malformed line must not
   * take the session down.
   */
  translate(line: unknown): StreamEvent[] {
    const message = asRecord(line);
    if (!message) return [];
    switch (str(message.type)) {
      case "system":
        return this.onSystem(message);
      case "stream_event":
        return this.onStreamEvent(message);
      case "user":
        return this.onUser(message);
      case "result":
        return this.onResult(message);
      default:
        // Assistant envelopes are handled by the runtime's resume collector.
        // Direct streams render their text deltas once.
        return [];
    }
  }

  private onSystem(message: Record<string, unknown>): StreamEvent[] {
    if (
      str(message.subtype) !== "init" ||
      message.parent_tool_use_id != null ||
      this.sessionStarted
    )
      return [];
    const runtimeSessionId = str(message.session_id);
    if (runtimeSessionId) this.runtimeSessionId = runtimeSessionId;
    this.sessionStarted = true;
    if (!runtimeSessionId) return [];
    // promptTokens is unknown at init; the field is required, and 0 is honest
    // here rather than a guess. The StreamEvent identity is CodeShell's stable
    // business session id; Claude's id is a resume key only and must never
    // replace the renderer's engineSessionId.
    return [{ type: "session_started", sessionId: this.options.sessionId, promptTokens: 0 }];
  }

  private onStreamEvent(message: Record<string, unknown>): StreamEvent[] {
    const event = asRecord(message.event);
    const type = str(event?.type);
    if (!event || !type) return [];

    const parent = typeof message.parent_tool_use_id === "string" ? message.parent_tool_use_id : "";
    if (type === "message_start") {
      const id = str(asRecord(event.message)?.id);
      this.messages.set(parent, { ...(id ? { id } : {}), tools: new Map() });
      // A sub-agent's request (Task tool) carries its parent tool id; its prompt
      // is not this conversation's context.
      if (message.parent_tool_use_id == null) {
        const usage = normaliseUsage(asRecord(asRecord(event.message)?.usage));
        if (usage) this.lastRequestUsage = usage;
      }
      this.turnNumber += 1;
      return [{ type: "stream_request_start", turnNumber: this.turnNumber }];
    }

    const index =
      Number.isSafeInteger(event.index) && (event.index as number) >= 0
        ? (event.index as number)
        : undefined;
    if (type === "content_block_start") {
      const block = asRecord(event.content_block);
      if (str(block?.type) !== "tool_use") return [];
      const id = str(block?.id);
      const name = str(block?.name);
      if (!id || !name) return [];
      // Track it even when suppressed, so its input deltas do not leak into
      // another block's arguments.
      this.toolInput.set(id, { name, json: "" });
      if (index !== undefined) this.messageOf(parent).tools.set(index, id);
      if (this.isCodeshellHostTool(name)) return [];
      return [
        {
          type: "tool_use_start",
          toolCall: { id, toolName: name, args: {}, presentation: presentationOf(name) },
          itemSource: itemSource(id),
        },
      ];
    }

    if (type === "content_block_delta") {
      const delta = asRecord(event.delta);
      const deltaType = str(delta?.type);
      if (deltaType === "text_delta") {
        const text = str(delta?.text);
        return text ? [{ type: "text_delta", text, ...this.blockSource(parent, index) }] : [];
      }
      if (deltaType === "thinking_delta") {
        // Same event the native engine emits for extended thinking. The
        // accompanying `signature_delta` is an opaque integrity token, not text.
        const text = str(delta?.thinking);
        return text ? [{ type: "thinking_delta", text, ...this.blockSource(parent, index) }] : [];
      }
      if (deltaType === "input_json_delta") {
        // Arguments stream as JSON fragments; buffer and emit once complete.
        // The fragment belongs to the tool at this index of this parent's
        // message, never to whichever tool opened last.
        const partial = typeof delta?.partial_json === "string" ? delta.partial_json : "";
        const id = index === undefined ? undefined : this.messages.get(parent)?.tools.get(index);
        const pending = id === undefined ? undefined : this.toolInput.get(id);
        if (pending) pending.json += partial;
        return [];
      }
      return [];
    }

    if (type === "content_block_stop") {
      const tools = this.messages.get(parent)?.tools;
      const id = index === undefined ? undefined : tools?.get(index);
      if (id === undefined) return [];
      tools!.delete(index!);
      return this.flushToolArgs(id);
    }
    return [];
  }

  private messageOf(parent: string): { id?: string; tools: Map<number, string> } {
    let open = this.messages.get(parent);
    if (!open) this.messages.set(parent, (open = { tools: new Map() }));
    return open;
  }

  /** Message id and original block index; nothing when either is unknown. */
  private blockSource(parent: string, index: number | undefined) {
    const id = this.messages.get(parent)?.id;
    return id === undefined || index === undefined ? {} : { itemSource: itemSource(id, index) };
  }

  private flushToolArgs(id: string): StreamEvent[] {
    const pending = this.toolInput.get(id);
    if (!pending || this.isCodeshellHostTool(pending.name)) return [];
    if (!pending.json) return [];
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(pending.json) as unknown;
      args = asRecord(parsed) ?? {};
    } catch {
      // A truncated fragment is not worth failing a turn over; the tool_use_start
      // already told the UI which tool is running.
      return [];
    }
    return [{ type: "tool_use_args_delta", toolCallId: id, args, itemSource: itemSource(id) }];
  }

  /** Tool results arrive as a `user` message carrying `tool_result` blocks. */
  private onUser(message: Record<string, unknown>): StreamEvent[] {
    const inner = asRecord(message.message);
    const content = Array.isArray(inner?.content) ? inner.content : [];
    const events: StreamEvent[] = [];
    for (const raw of content) {
      const block = asRecord(raw);
      if (str(block?.type) !== "tool_result") continue;
      const id = str(block?.tool_use_id);
      if (!id) continue;
      const known = this.toolInput.get(id);
      // Suppress the CodeShell side; ToolExecutor already reported this call.
      if (known && this.isCodeshellHostTool(known.name)) continue;
      const text =
        typeof block?.content === "string"
          ? block.content
          : Array.isArray(block?.content)
            ? block.content
                .map((part) => str(asRecord(part)?.text) ?? "")
                .filter(Boolean)
                .join("\n")
            : undefined;
      const toolName = known?.name ?? "unknown";
      events.push({
        type: "tool_result",
        result: {
          id,
          toolName,
          presentation: presentationOf(toolName),
          ...(text !== undefined ? { result: text } : {}),
          ...(block?.is_error === true ? { isError: true } : {}),
        },
        itemSource: itemSource(id),
      });
    }
    return events;
  }

  private onResult(message: Record<string, unknown>): StreamEvent[] {
    const resultSessionId = str(message.session_id);
    if (
      message.parent_tool_use_id != null ||
      (resultSessionId && this.runtimeSessionId && resultSessionId !== this.runtimeSessionId)
    ) {
      return [];
    }
    // `result` is the single terminal line. Guard against a duplicate closing the
    // turn twice — the same hazard Codex has with turn/completed.
    if (this.terminal) return [];
    this.terminal = true;
    const events: StreamEvent[] = [];
    const usage = asRecord(message.usage);
    const own = normaliseUsage(usage);
    if (own) {
      this.resultUsage = { ...own, completionTokens: count(usage?.output_tokens) };
      const total = addResultUsage(this.supersededUsage, this.resultUsage)!;
      // `promptTokens`/`cache*` describe the latest request (the context, as in
      // the native stream); `singleTurn*` carry this submission's aggregate, which
      // is what accounting adds up. Without a per-request reading the aggregate is
      // the best available context estimate.
      const latest = this.lastRequestUsage ?? own;
      const completionTokens = total.completionTokens;
      events.push({
        type: "usage_update",
        promptTokens: latest.promptTokens,
        singleTurnPromptTokens: total.promptTokens,
        promptTokensSource: "provider_usage",
        promptTokensConfidence: "high",
        ...(completionTokens !== undefined ? { completionTokens } : {}),
        ...(latest.cacheReadTokens !== undefined
          ? { cacheReadTokens: latest.cacheReadTokens }
          : {}),
        ...(total.cacheReadTokens !== undefined
          ? { singleTurnCacheReadTokens: total.cacheReadTokens }
          : {}),
        ...(latest.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: latest.cacheCreationTokens }
          : {}),
        ...(total.cacheCreationTokens !== undefined
          ? { singleTurnCacheCreationTokens: total.cacheCreationTokens }
          : {}),
      });
    }
    const reason = terminalReasonFor(str(message.subtype), message.is_error === true);
    if (reason === "model_error") {
      const detail = str(message.result) ?? str(message.error);
      if (detail) events.push({ type: "error", error: detail });
    }
    events.push({ type: "turn_complete", reason });
    return events;
  }

  private isCodeshellHostTool(toolName: string): boolean {
    return toolName.startsWith(`mcp__${this.codeshellServer}__`);
  }
}

function presentationOf(toolName: string) {
  return visiblePresentation(claudeCodeToolPresentation(toolName));
}
