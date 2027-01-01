/**
 * OpenAI GPT provider using openai SDK.
 *
 * Serves every OpenAI-compatible endpoint we support (OpenAI, DeepSeek,
 * OpenRouter, Z.AI, xAI, Mistral, Groq, Gemini-OpenAI-compat, Ollama,
 * custom). Per-(provider, model) request-shape divergence — token-limit
 * field name, rejected sampling params, thinking knob, reasoning echo —
 * is resolved through `capabilitiesFor()`, not hardcoded.
 */

import { RouterReasoning, routerFingerprint } from "../openrouter-replay.js";
import { noteStreamFrame, noteInterruption } from "../request-timing.js";
import { currentModelAttemptBudget } from "../model-attempt-budget.js";
import { createHash } from "node:crypto";
import OpenAI from "openai";
import type {
  Response,
  ResponseCreateParams,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { replayScope } from "../replay-scope.js";
import { responsesInput, responsesResult, responsesUsage } from "./openai-responses.js";
import { withProviderRequestProjection } from "../../model-request-boundary/context.js";
import {
  recordModelTraceAttemptError,
  recordModelTraceAttemptResult,
} from "../../model-traces/context.js";
import type {
  ClientDefaults,
  ContentBlock,
  LLMConfig,
  LLMResponse,
  OpenAIResponsesReplay,
  ToolCall,
  ToolDefinition,
  TokenUsage,
} from "../../types.js";
import type { CreateMessageOptions } from "../types.js";
import type { ReasoningSetting } from "../reasoning-setting.js";
import { LLMClientBase } from "../client-base.js";
import { ContextLimitError, LLMError, LLMQuotaError, LLMRateLimitError } from "../../exceptions.js";
import { logger } from "../../logging/logger.js";
import { countTokens } from "../token-counter.js";
import { capabilitiesForConfig, type Capability } from "../capabilities/index.js";
import { clampMaxTokens } from "../clamp-max-tokens.js";
import { resolveApiKey, resolveHeaders } from "../provider-auth.js";
import { stripVisionFromHistory } from "../strip-vision.js";
import {
  PromptCacheHistory,
  resolvePromptCachePolicy,
  uniquePromptCacheBreakpointIndexes,
  type PromptCachePolicy,
  type PromptCacheRequestContext,
  type PromptCacheStrategy,
} from "../prompt-cache.js";
import {
  disableExplicitCacheContent,
  explicitCacheContentDisabled,
  isExplicitCacheContentRejection,
  stabilizeExplicitCacheContent,
  usesExplicitCacheMarkers,
} from "./openai-cache-content.js";
import {
  prepareOpenAICacheHistory,
  sharedAuxPromptCacheHistory,
  sharedPromptCacheHistory,
} from "./openai-cache-history.js";
import { STREAM_WATCHDOG_CONFIG, StreamIdleTimeoutError } from "../stream-watchdog.js";
import { joinToolResultText } from "../../utils/tool-schema-discovery.js";
import { wireToolInputSchema } from "../tool-wire-schema.js";
import { requiresOpenAIResponsesApi } from "../openai-direct-responses.js";
import { isContextLimitRefusal } from "../context-limit.js";

/**
 * Extract prompt-cache counts from an OpenAI-compatible usage object.
 *
 * - Cache HITS live under `usage.prompt_tokens_details.cached_tokens` (NOT a
 *   top-level field). Both OpenAI and OpenRouter report this.
 * - Cache WRITES (first-time prefix ingestion) are reported by OpenRouter as
 *   `prompt_tokens_details.cache_write_tokens` (verified live 2026-07-02).
 *   Earlier OpenAI models omit it; GPT-5.6+ reports separately billed writes.
 *   We map it to `cacheCreationTokens` so the UI can show "writing cache" on the
 *   first turn, not just hits on later turns.
 *
 * Returns a spreadable partial so callers omit each key entirely when the API
 * reports no value — keeping the field `undefined` rather than a misleading 0.
 */
function cachedTokensOf(usage: unknown): {
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
} {
  const details = (
    usage as
      | { prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } }
      | undefined
  )?.prompt_tokens_details;
  const out: { cacheReadTokens?: number; cacheCreationTokens?: number } = {};
  if (typeof details?.cached_tokens === "number") out.cacheReadTokens = details.cached_tokens;
  if (typeof details?.cache_write_tokens === "number")
    out.cacheCreationTokens = details.cache_write_tokens;
  return out;
}

/** Read the effective output-token ceiling from a built Chat Completions request. */
function outputTokenLimitOf(requestBody: Record<string, unknown>): number | undefined {
  const value = requestBody.max_completion_tokens ?? requestBody.max_tokens;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Some OpenAI-compatible gateways return finish_reason `tool_calls` when the
 * output ceiling cuts a function-argument JSON string off. The malformed JSON
 * plus exact cap usage is the evidence that distinguishes this from an ordinary
 * completed tool call.
 */
function didHitToolArgumentOutputLimit(input: {
  finishReason: string | undefined;
  malformedToolArguments: boolean;
  completionTokens: number | undefined;
  outputTokenLimit: number | undefined;
}): boolean {
  return (
    input.finishReason === "tool_calls" &&
    input.malformedToolArguments &&
    input.outputTokenLimit !== undefined &&
    input.completionTokens !== undefined &&
    input.completionTokens >= input.outputTokenLimit
  );
}

interface RunStreamOpts {
  idleTimeoutMs?: number;
  requestId?: string;
  /**
   * Per-chunk handler — invoked synchronously with the raw chunk for the
   * provider to do its own parsing. Returns the text delta (or "") for
   * the watchdog-side text accumulator used in tests.
   */
  onChunk?: (chunk: any) => string;
  /**
   * Abort signal. Checked BEFORE handing each chunk to onChunk so a cancelled
   * turn stops emitting text_delta immediately — the SDK keeps yielding
   * already-buffered chunks after abort() until its HTTP teardown completes, and
   * without this guard those buffered deltas leak to the UI after the user hit
   * Stop ("content comes back after interrupt").
   */
  signal?: AbortSignal;
  /**
   * Per-call override of the watchdog. Leave undefined to follow the env
   * default (STREAM_WATCHDOG_CONFIG.enabled). Set false to force the fast
   * path even when the watchdog is enabled globally; passing idleTimeoutMs
   * still re-activates it (an explicit timeout means the caller wants it).
   */
  disableWatchdog?: boolean;
}

/**
 * Consume an async iterable of stream chunks with an idle watchdog.
 * Returns the accumulated text — either from onChunk return values, or
 * by extracting choices[0].delta.content from raw chunks (useful in tests
 * that call runStreamWithWatchdog directly without an onChunk handler).
 *
 * The watchdog is active whenever opts.idleTimeoutMs is explicitly provided,
 * or when STREAM_WATCHDOG_CONFIG.enabled is true. When active, each call to
 * iterator.next() races against an idle deadline; if the deadline fires first
 * the function rejects with StreamIdleTimeoutError.
 */
export async function runStreamWithWatchdog<T = any>(
  stream: AsyncIterable<T>,
  opts: RunStreamOpts = {},
): Promise<string> {
  // An explicit idleTimeoutMs always activates the watchdog. Otherwise follow
  // disableWatchdog (per-call override) if set, else the env default.
  const watchdogActive =
    opts.idleTimeoutMs !== undefined ||
    (opts.disableWatchdog === undefined ? STREAM_WATCHDOG_CONFIG.enabled : !opts.disableWatchdog);
  const idleTimeoutMs = opts.idleTimeoutMs ?? STREAM_WATCHDOG_CONFIG.idleTimeoutMs;
  let text = "";

  // Fast path: watchdog disabled AND caller did not override → no overhead.
  if (!watchdogActive) {
    for await (const chunk of stream) {
      // Stop consuming the moment the turn is aborted — do NOT forward more
      // chunks to onChunk (which emits text_delta to the UI). The SDK may still
      // be draining buffered chunks after abort(); this prevents them leaking
      // post-Stop. `break` from a for-await calls the iterator's return() for us,
      // letting the SDK tear the stream down.
      if (opts.signal?.aborted) break;
      if (opts.onChunk) {
        text += opts.onChunk(chunk) ?? "";
      } else {
        text += (chunk as any)?.choices?.[0]?.delta?.content ?? "";
      }
    }
    return text;
  }

  // Watchdog path: race each iterator.next() against a per-chunk idle timer.
  // This ensures the for-await cannot block forever between chunks.
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      // Abort short-circuit: stop before awaiting/forwarding the next chunk so
      // buffered post-abort deltas never reach onChunk. The finally below calls
      // iterator.return() to tear the SDK stream down.
      if (opts.signal?.aborted) break;
      const nextPromise = iterator.next();

      // Build a timeout promise that rejects if no chunk arrives in time.
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new StreamIdleTimeoutError(idleTimeoutMs, opts.requestId));
        }, idleTimeoutMs);
      });

      // Abort promise: resolve as soon as the signal fires so a cancel mid-chunk
      // (while awaiting the next delta) breaks out immediately instead of
      // waiting for the next chunk or the idle deadline.
      const abortCleanups: Array<() => void> = [];
      const abortPromise = new Promise<{ aborted: true }>((resolve) => {
        const sig = opts.signal;
        if (!sig) return; // never resolves → no effect on the race
        if (sig.aborted) {
          resolve({ aborted: true });
          return;
        }
        const onAbort = () => resolve({ aborted: true });
        sig.addEventListener("abort", onAbort, { once: true });
        abortCleanups.push(() => sig.removeEventListener("abort", onAbort));
      });

      let result: IteratorResult<T> | { aborted: true };
      try {
        result = await Promise.race([nextPromise, timeoutPromise, abortPromise]);
      } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
        for (const c of abortCleanups) c();
      }

      if ("aborted" in result) break;
      if (result.done) break;

      const chunk = result.value;
      if (opts.onChunk) {
        text += opts.onChunk(chunk) ?? "";
      } else {
        text += (chunk as any)?.choices?.[0]?.delta?.content ?? "";
      }
    }
  } finally {
    // Best-effort cleanup: signal iterator to stop. Do NOT await — if the
    // generator is stuck (e.g., wedged HTTP stream), awaiting return() would
    // itself hang. Fire-and-forget is intentional here.
    iterator.return?.();
  }
  return text;
}

const MISSING_TOOL_RESULT_WIRE_TEXT =
  "Error: Tool execution did not complete before the conversation resumed.";

/** Resolve the same actual message used by the wire marker and history hash. */
function promptCacheBoundaryIndex(
  messages: readonly OpenAI.ChatCompletionMessageParam[],
  index: number | undefined,
): number | undefined {
  if (index === undefined) return undefined;
  for (let cursor = Math.min(index, messages.length - 1); cursor >= 0; cursor--) {
    const content = messages[cursor]!.content;
    if (
      (typeof content === "string" && content.length > 0) ||
      (Array.isArray(content) && content.length > 0)
    ) {
      return cursor;
    }
  }
  return undefined;
}

/**
 * OpenAI requires each assistant tool_calls batch to be followed immediately
 * by exactly one role:tool message per id. Normalize at the provider boundary
 * as a final guard against legacy/corrupt transcripts: keep the latest result
 * for a duplicate id, synthesize a request-local result for a missing id, and
 * discard tool messages that were never declared by the preceding assistant.
 */
function normalizeOpenAIToolMessagePairs(
  messages: OpenAI.ChatCompletionMessageParam[],
): OpenAI.ChatCompletionMessageParam[] {
  const normalized: OpenAI.ChatCompletionMessageParam[] = [];

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "tool") continue;

    normalized.push(message);
    if (message.role !== "assistant") continue;
    const toolCalls = (
      message as OpenAI.ChatCompletionAssistantMessageParam & {
        tool_calls?: Array<{ id?: string }>;
      }
    ).tool_calls;
    const expectedIds = Array.isArray(toolCalls)
      ? toolCalls
          .map((toolCall) => toolCall.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (expectedIds.length === 0) continue;

    const expected = new Set(expectedIds);
    const latestResultById = new Map<string, OpenAI.ChatCompletionToolMessageParam>();
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor]?.role === "tool") {
      const toolMessage = messages[cursor] as OpenAI.ChatCompletionToolMessageParam;
      if (expected.has(toolMessage.tool_call_id)) {
        latestResultById.set(toolMessage.tool_call_id, toolMessage);
      }
      cursor++;
    }

    for (const id of expectedIds) {
      normalized.push(
        latestResultById.get(id) ?? {
          role: "tool",
          tool_call_id: id,
          content: MISSING_TOOL_RESULT_WIRE_TEXT,
        },
      );
    }
    index = cursor - 1;
  }

  return normalized;
}

export class OpenAIClient extends LLMClientBase {
  private _client: OpenAI | null = null;
  private readonly promptCacheHistory: PromptCacheHistory;
  private readonly auxPromptCacheHistory: PromptCacheHistory;
  private readonly dangerouslyAllowBrowser: boolean;
  // Sticky override: once the endpoint tells us `max_tokens` is rejected for
  // this model, switch to `max_completion_tokens` for the lifetime of the
  // client. Cheaper and more reliable than re-deriving from the model id when
  // a new variant ships before our regex knows about it.
  private _forceMaxCompletionTokens = false;
  // Sticky override: some gpt-5.x variants reject `reasoning_effort` when it's
  // combined with `tools` on /v1/chat/completions ("Please use /v1/responses
  // instead"). Once we see that 400, drop `reasoning_effort` for the lifetime
  // of the client so tool-calling turns (e.g. the dream consolidation loop)
  // succeed. Omitting the field just means "model default reasoning", which is
  // fine for our background/aux calls.
  private _dropReasoningEffort = false;
  /** Compatibility fallbacks for OpenAI-compatible gateways that lag the API. */
  private _disableExplicitPromptCache = false;
  private _disablePromptCacheKey = false;

  constructor(
    config: LLMConfig,
    defaults?: ClientDefaults,
    runtimeOptions: {
      dangerouslyAllowBrowser?: boolean;
      promptCacheHistory?: PromptCacheHistory;
      auxPromptCacheHistory?: PromptCacheHistory;
    } = {},
  ) {
    super(config, defaults);
    this.promptCacheHistory = runtimeOptions.promptCacheHistory ?? sharedPromptCacheHistory;
    this.auxPromptCacheHistory =
      runtimeOptions.auxPromptCacheHistory ?? sharedAuxPromptCacheHistory;
    this.dangerouslyAllowBrowser = runtimeOptions.dangerouslyAllowBrowser === true;
  }

  protected initClient(): void {
    // Lazy init — client created on first use
  }

  private get client(): OpenAI {
    if (!this._client) {
      const headers = resolveHeaders(this.config.httpHeaders);
      this._client = new OpenAI({
        // apiKey: explicit > authCommand stdout > OPENAI_API_KEY (TODO 7.2).
        // OpenAI's SDK requires a non-empty string; fall back to a placeholder
        // when a custom provider authenticates purely via httpHeaders.
        apiKey:
          resolveApiKey(this.config, process.env.OPENAI_API_KEY) ??
          (Object.keys(headers).length > 0 ? "x-headers-auth" : undefined),
        ...(this.config.baseUrl ? { baseURL: this.config.baseUrl } : {}),
        ...(Object.keys(headers).length > 0 ? { defaultHeaders: headers } : {}),
        ...(this.fetch ? { fetch: this.fetch } : {}),
        ...(this.dangerouslyAllowBrowser ? { dangerouslyAllowBrowser: true } : {}),
        timeout: this.timeout,
      });
    }
    return this._client;
  }

  /**
   * Resolve the capability descriptor for the current (provider kind, model)
   * pair. Cached for the lifetime of the client — model never changes
   * mid-client. Explicit catalog capabilities override the family rules, just
   * as they do for tools and image attachments.
   */
  private _capability: Capability | null = null;
  private get capability(): Capability {
    if (!this._capability) {
      this._capability = capabilitiesForConfig(this.config);
    }
    return this._capability;
  }

  private promptCachePolicy(request?: PromptCacheRequestContext): PromptCachePolicy {
    const policy = resolvePromptCachePolicy({
      provider: this.provider,
      providerKind: this.config.providerKind,
      model: this.model,
      promptCaching: this.capability.promptCaching,
      request,
      explicitDisabled:
        this._disableExplicitPromptCache ||
        explicitCacheContentDisabled(this.getPromptCacheScopeIdentity()),
    });
    return this._disablePromptCacheKey && policy.cacheKey
      ? { ...policy, cacheKey: undefined }
      : policy;
  }

  /** Effective fallback after rejected cache fields or marker-carrying content arrays. */
  override getEffectivePromptCacheStrategy(): PromptCacheStrategy {
    return this.promptCachePolicy().strategy;
  }

  override getPromptCacheConfigIdentity(): Readonly<Record<string, unknown>> {
    const capability = this.capability;
    const cachePolicy = this.promptCachePolicy();
    return {
      ...super.getPromptCacheConfigIdentity(),
      cacheStrategy: cachePolicy.strategy,
      cacheLayoutVersion: cachePolicy.layoutVersion,
      cacheBreakpoints: cachePolicy.breakpoints,
      tokenLimitField: this._forceMaxCompletionTokens
        ? "max_completion_tokens"
        : capability.tokenLimitField,
      reasoningShape: capability.reasoning,
      rejectedParams: [...capability.rejectedParams].sort(),
      forceMaxCompletionTokens: this._forceMaxCompletionTokens,
      dropReasoningEffort: this._dropReasoningEffort,
      disableExplicitPromptCache: this._disableExplicitPromptCache,
      disableExplicitCacheContent: explicitCacheContentDisabled(this.getPromptCacheScopeIdentity()),
      disablePromptCacheKey: this._disablePromptCacheKey,
    };
  }

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    if (this.config.openaiApi === "responses") return this.createResponsesMessage(options);
    let emittedOutput = false;
    const streamOptions = options.onChunk
      ? {
          ...options,
          onChunk: (chunk: Parameters<NonNullable<CreateMessageOptions["onChunk"]>>[0]) => {
            if (chunk.type !== "stop") emittedOutput = true;
            options.onChunk!(chunk);
          },
        }
      : options;
    return this.withRetry(
      async (requestSignal, replyStarted) => {
        // requestSignal = caller's cancel signal composed with a per-request
        // hard deadline (withRetry). Hand it to the SDK so a wedged socket is
        // torn down instead of hanging for tens of minutes.
        // Per-call reasoning wins; otherwise fall back to provider default
        // (settings.providers[].reasoning, threaded through LLMConfig).
        const reasoning = options.reasoning ?? this.config.reasoning;
        const { messages, stablePrefixEndIndex, rollingEndIndex } = this.buildMessages(
          options.systemPrompt,
          options.messages,
          reasoning,
          options.promptCache,
        );
        const cachePolicy = this.promptCachePolicy(options.promptCache);
        // Before hashing and marking: a message's bytes must not depend on
        // whether a breakpoint lands on it.
        stabilizeExplicitCacheContent(messages, cachePolicy.strategy);
        const tools = options.tools?.length
          ? this.convertTools(options.tools, cachePolicy)
          : undefined;
        const stableBoundaryIndex = promptCacheBoundaryIndex(messages, stablePrefixEndIndex);
        const history =
          options.promptCache?.scopeKind === "auxiliary"
            ? this.auxPromptCacheHistory
            : this.promptCacheHistory;
        const cachePlan = prepareOpenAICacheHistory({
          history,
          policy: cachePolicy,
          request: options.promptCache,
          scopeIdentity: this.getPromptCacheScopeIdentity(),
          messages,
          stableBoundaryIndex,
          rollingBoundaryIndex: rollingEndIndex,
          requestIdentity: () => {
            // Hash effective request settings and tools; transport streaming
            // does not change the prefix represented by these messages.
            const { messages: _cacheMessages, ...identity } = this.buildRequestBody(
              options,
              messages,
              tools,
              reasoning,
              false,
            );
            return identity;
          },
        });
        if (options.promptCache || cachePolicy.strategy === "anthropic-explicit") {
          this.applyPromptCacheBreakpoints(
            messages,
            cachePolicy,
            stableBoundaryIndex,
            rollingEndIndex,
            cachePlan?.readBoundaryIndex,
            cachePolicy.strategy === "anthropic-explicit" && tools?.length ? 3 : 4,
          );
        }

        const span = logger.span("llm.request", {
          cat: "llm",
          provider: this.provider,
          model: this.model,
          stream: !!(options.stream && options.onChunk),
          messageCount: messages.length,
          toolCount: tools?.length ?? 0,
          cacheStrategy: cachePolicy.strategy,
        });
        try {
          const response =
            options.stream && options.onChunk
              ? await this.streamMessage(
                  streamOptions,
                  messages,
                  tools,
                  reasoning,
                  requestSignal,
                  replyStarted,
                )
              : await this.nonStreamMessage(options, messages, tools, reasoning, requestSignal);
          if (cachePlan && !requestSignal?.aborted && (response.usage?.promptTokens ?? 0) > 0) {
            history.commit(cachePlan);
          }
          recordModelTraceAttemptResult(response);
          span.end({
            stopReason: response.stopReason,
            promptTokens: response.usage?.promptTokens,
            completionTokens: response.usage?.completionTokens,
            cacheReadTokens: response.usage?.cacheReadTokens,
            cacheCreationTokens: response.usage?.cacheCreationTokens,
          });
          return response;
        } catch (err) {
          recordModelTraceAttemptError(err);
          span.fail(err);
          throw err;
        }
      },
      // Once a delta escaped, a transparent retry would concatenate separate
      // answers/tool calls. Let the turn loop revoke that attempt and perform
      // its explicit non-streaming fallback instead.
      {
        signal: options.signal,
        maxAttempts: options.maxAttempts,
        shouldRetry: () => !emittedOutput,
      },
    );
  }

  private async createResponsesMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const maxTokens = clampMaxTokens(
      options.maxTokens ?? this.maxTokens,
      this.capability.maxOutputTokens,
    );
    const reasoning = options.reasoning ?? this.config.reasoning;
    const settings = this.config.extraBody;
    const temperature = options.temperature ?? settings?.temperature ?? this.temperature;
    const connection = createHash("sha256")
      .update(
        JSON.stringify([
          replayScope(),
          this.config.modelKey,
          this.config.providerKind,
          this.config.baseUrl,
          this.model,
          "openai-responses",
        ]),
      )
      .digest("hex");
    const replay = new WeakMap<OpenAI.ChatCompletionMessageParam, OpenAIResponsesReplay>();
    const history = this.buildMessages(
      options.systemPrompt,
      options.messages,
      undefined,
      undefined,
      replay,
    );
    const body: ResponseCreateParams = {
      model: this.model,
      input: responsesInput(
        history.messages,
        reasoning?.mode === "off" ? undefined : replay,
        connection,
      ),
      store: false,
      ...(reasoning?.mode === "off" ? {} : { include: ["reasoning.encrypted_content" as const] }),
      ...(maxTokens === undefined ? {} : { max_output_tokens: maxTokens }),
      ...(!this.capability.rejectedParams.has("temperature") && typeof temperature === "number"
        ? { temperature }
        : {}),
      ...(!this.capability.rejectedParams.has("top_p") && typeof settings?.top_p === "number"
        ? { top_p: settings.top_p }
        : {}),
      ...(reasoning?.mode === "effort"
        ? {
            reasoning: {
              effort: reasoning.effort as NonNullable<ResponseCreateParams["reasoning"]>["effort"],
            },
          }
        : {}),
      ...(options.tools?.length
        ? {
            tools: options.tools.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              parameters: wireToolInputSchema(tool.inputSchema),
              strict: false,
            })),
          }
        : {}),
    };
    let emitted = false;
    return this.withRetry(
      async (signal, replyStarted) => {
        try {
          const invoke = { logicalCallId: options.requestBoundaryId };
          const requestOptions = {
            signal,
            ...(options.maxAttempts === undefined ? {} : { maxRetries: 0 }),
          };
          const onChunk = options.stream ? options.onChunk : undefined;
          let response: Response | undefined;
          if (onChunk) {
            const request = { ...body, stream: true as const };
            const stream = await withProviderRequestProjection(
              "openai-responses",
              request,
              () => this.client.responses.create(request, requestOptions),
              invoke,
            );
            let sequence = -1;
            await runStreamWithWatchdog<ResponseStreamEvent>(stream, {
              signal,
              onChunk: (event) => {
                replyStarted?.();
                if ("sequence_number" in event && typeof event.sequence_number === "number") {
                  if (event.sequence_number <= sequence) return "";
                  sequence = event.sequence_number;
                }
                if (
                  event.type === "response.output_text.delta" ||
                  event.type === "response.refusal.delta"
                ) {
                  emitted = true;
                  onChunk({ type: "text", text: event.delta, tokens: countTokens(event.delta) });
                } else if (event.type === "response.reasoning_summary_text.delta") {
                  emitted = true;
                  onChunk({ type: "thinking", text: event.delta });
                } else if (
                  event.type === "response.completed" ||
                  event.type === "response.incomplete" ||
                  event.type === "response.failed"
                ) {
                  response = event.response;
                  if (event.response.usage)
                    this.recordAttemptUsage(responsesUsage(event.response), options);
                } else if (event.type === "error") {
                  throw new OpenAI.APIError(undefined, event, undefined, undefined);
                }
                return "";
              },
            });
          } else {
            const request = { ...body, stream: false as const };
            response = await withProviderRequestProjection(
              "openai-responses",
              request,
              () => this.client.responses.create(request, requestOptions),
              invoke,
            );
          }
          signal?.throwIfAborted();
          if (!response)
            throw new LLMError("OpenAI Responses stream ended without a result", "openai");
          const usage = responsesUsage(response);
          this.recordUsage(usage, options, response.usage != null);
          if (response.status === "failed" && response.error)
            throw new OpenAI.APIError(undefined, response.error, undefined, undefined);
          const result = responsesResult(response, usage, connection);
          if (response.model) result.model = response.model;
          if (reasoning?.mode === "off") delete result.openaiResponsesReplay;
          recordModelTraceAttemptResult(result);
          if (onChunk) {
            for (const tool of result.toolCalls) {
              emitted = true;
              onChunk({
                type: "tool_use_start",
                toolCall: { id: tool.id, toolName: tool.toolName },
              });
              // The start carries no arguments; without these the Session's
              // history would never say which command ran.
              onChunk({ type: "tool_use_delta", toolCall: tool });
              onChunk({ type: "tool_use_end", toolCall: tool });
            }
            onChunk({ type: "stop", stopReason: result.stopReason });
          }
          return result;
        } catch (error) {
          recordModelTraceAttemptError(error);
          this.handleApiError(error);
        }
      },
      {
        signal: options.signal,
        maxAttempts: options.maxAttempts,
        shouldRetry: () => !emitted,
      },
    );
  }

  /**
   * Build the request body honoring the model's capability descriptor.
   * Centralized so both streaming and non-streaming paths agree on the
   * exact shape.
   */
  private buildRequestBody(
    options: CreateMessageOptions,
    messages: OpenAI.ChatCompletionMessageParam[],
    tools: OpenAI.ChatCompletionTool[] | undefined,
    reasoning: ReasoningSetting | undefined,
    stream: boolean,
  ): Record<string, unknown> {
    const cap = this.capability;
    const cachePolicy = this.promptCachePolicy(options.promptCache);
    // Clamp to the model's known output ceiling so a stale catalog value
    // (e.g. 384000 inherited after a hot model switch) can't 400 a
    // smaller-cap model. No known cap → send the value as-is.
    const maxTokens = clampMaxTokens(options.maxTokens ?? this.maxTokens, cap.maxOutputTokens);

    // Token-limit field — capability picks `max_tokens` vs `max_completion_tokens`.
    // Sticky fallback (set by handleApiError on a 400) overrides the rule for
    // ids the regex hasn't learned about yet. When neither a requested value nor
    // a known cap exists, omit the field entirely and let the endpoint apply its
    // own ceiling (rather than inventing 8192 and truncating long outputs).
    const useCompletion =
      this._forceMaxCompletionTokens || cap.tokenLimitField === "max_completion_tokens";
    const tokenLimit: Record<string, number> =
      maxTokens === undefined
        ? {}
        : useCompletion
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens };

    // Sampling params — only include if the model accepts them. Split by
    // precedence so the request body composes correctly against catalog
    // extraBody (see the merge below):
    //   - samplingDefault: the connection's DEFAULT temperature (this.temperature).
    //     It's the BASE — a user's catalog `temperature` in extraBody should
    //     override the bare default.
    //   - samplingOverride: a PER-REQUEST temperature (options.temperature). It
    //     wins over both the default and the catalog value.
    const samplingDefault: Record<string, number> = {};
    const samplingOverride: Record<string, number> = {};
    if (!cap.rejectedParams.has("temperature")) {
      if (options.temperature !== undefined) {
        samplingOverride.temperature = options.temperature;
      } else {
        samplingDefault.temperature = this.temperature;
      }
    }

    // Reasoning shape — translate the user's ReasoningSetting to the wire
    // shape. Different vendors, different fields, never combine. We read the
    // real picked level (no "medium" hardcode) — only fall back to "medium"
    // when the setting says "thinking on" but carries no explicit effort
    // ({mode:"on"}).
    const reasoningBody: Record<string, unknown> = {};
    // gpt-5.5+ 400s when `reasoning_effort` rides alongside `tools` on
    // /v1/chat/completions. If the capability flags that combo AND this request
    // carries tools, suppress the field up-front (same effect as the reactive
    // _dropReasoningEffort sticky, but BEFORE the first failed request — so we
    // never burn a 400 + 1s-backoff retry on every tool-using turn).
    const suppressEffort =
      this._dropReasoningEffort ||
      (cap.reasoning.kind === "openai-effort" &&
        cap.reasoning.noEffortWithTools === true &&
        !!tools?.length);
    if (reasoning && reasoning.mode !== "off") {
      switch (cap.reasoning.kind) {
        case "deepseek-thinking":
          // DeepSeek V4, Z.AI GLM-4.5+ — top-level {thinking: {type}}.
          // Binary: any non-off means thinking on (effort irrelevant).
          reasoningBody.thinking = { type: "enabled" };
          break;
        case "openai-effort":
          // OpenAI o-series, gpt-5+, Gemini OpenAI-compat, xAI grok-4.3,
          // Mistral magistral, Groq reasoning models — `reasoning_effort`.
          // Send the user's real level; {mode:"on"} (no level) → "medium".
          //
          // Skip when the endpoint has told us (reactive _dropReasoningEffort)
          // OR the capability tells us up-front (noEffortWithTools) that
          // `reasoning_effort` is incompatible with `tools` here — sending it
          // would just trigger the "use /v1/responses" 400.
          if (!suppressEffort) {
            reasoningBody.reasoning_effort =
              reasoning.mode === "effort" ? reasoning.effort : "medium";
          }
          break;
        case "openrouter-reasoning":
          // OpenRouter normalized shape — {reasoning: {effort}}.
          reasoningBody.reasoning =
            reasoning.mode === "effort" ? { effort: reasoning.effort } : { effort: "medium" };
          break;
        case "anthropic-budget":
        case "anthropic-adaptive":
        case "none":
          // OpenAI client doesn't serve Anthropic-direct; nothing to do.
          // `none` means the model doesn't expose a knob — skip silently.
          break;
      }
    } else if (reasoning && reasoning.mode === "off") {
      // Explicit OFF — each shape's "don't think" wire form.
      switch (cap.reasoning.kind) {
        case "deepseek-thinking":
          reasoningBody.thinking = { type: "disabled" };
          break;
        case "openai-effort":
          // The capability's `disabledEffort` (defaults "minimal"; xAI "low",
          // Mistral "none"). Skip if the endpoint already rejected the field
          // OR the capability says it's incompatible with tools here.
          if (!suppressEffort) {
            reasoningBody.reasoning_effort = cap.reasoning.disabledEffort ?? "minimal";
          }
          break;
        case "openrouter-reasoning":
          reasoningBody.reasoning = { effort: "minimal", exclude: true };
          break;
        default:
          break;
      }
    }

    // reasoning_summary (TODO 7.2): when the model uses the object-form
    // reasoning shape (OpenRouter normalized / Responses-style), attach the
    // requested summary level to that object. For the bare `reasoning_effort`
    // shape there's no summary field on chat-completions, so we skip it rather
    // than send an unknown top-level param.
    if (
      this.config.reasoningSummary &&
      reasoningBody.reasoning &&
      typeof reasoningBody.reasoning === "object"
    ) {
      (reasoningBody.reasoning as Record<string, unknown>).summary = this.config.reasoningSummary;
    }

    // Catalog-driven passthrough params (temperature/top_p/thinking etc, already
    // wire-mapped from the connection's paramValues by applyParams). Filter each
    // key by rejectedParams so we never send a field the model rejects (same
    // contract as `sampling` above — e.g. temperature to gpt-5).
    const extra: Record<string, unknown> = {};
    const rejected = cap.rejectedParams as ReadonlySet<string>;
    for (const [k, v] of Object.entries(this.config.extraBody ?? {})) {
      if (rejected.has(k)) continue;
      // These fields belong to the resolved request, never arbitrary catalog
      // passthrough. Otherwise extraBody can replace the audited conversation
      // or reintroduce tools which the active run deliberately hid.
      if (["model", "messages", "tools", "stream", "stream_options"].includes(k)) continue;
      extra[k] = v;
    }

    // Compose the param fragments with explicit precedence + deep merge:
    //   connection default sampling (base)
    //     ← static catalog extraBody
    //     ← per-request sampling override
    //     ← reasoning translation (wins)
    // - A catalog `temperature` in extraBody overrides the bare connection
    //   default, but a PER-REQUEST temperature (options.temperature) overrides
    //   both — a plain `...sampling, ...extra` got this backwards. (review #4)
    // - extra and reasoningBody can both carry nested objects under the SAME
    //   top-level key (a catalog param wired to `thinking.type`/`reasoning.effort`
    //   vs the reasoning translation's `thinking`/`reasoning`). A shallow spread
    //   would wholesale-replace one nested object; deepMergeInto merges them. (review #5)
    const paramBody: Record<string, unknown> = {};
    deepMergeInto(paramBody, samplingDefault);
    deepMergeInto(paramBody, extra);
    deepMergeInto(paramBody, samplingOverride);
    deepMergeInto(paramBody, reasoningBody);

    return {
      model: this.model,
      messages,
      ...tokenLimit,
      ...paramBody,
      // service_tier (TODO 7.2): passed through verbatim when configured.
      ...(this.config.serviceTier ? { service_tier: this.config.serviceTier } : {}),
      ...(options.promptCache && cachePolicy.cacheKey
        ? { prompt_cache_key: cachePolicy.cacheKey }
        : {}),
      ...(options.promptCache && cachePolicy.promptCacheOptions
        ? { prompt_cache_options: cachePolicy.promptCacheOptions }
        : {}),
      ...(tools ? { tools } : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }

  private async nonStreamMessage(
    options: CreateMessageOptions,
    messages: OpenAI.ChatCompletionMessageParam[],
    tools?: OpenAI.ChatCompletionTool[],
    reasoning?: ReasoningSetting,
    requestSignal?: AbortSignal,
  ): Promise<LLMResponse> {
    try {
      const requestBody = this.buildRequestBody(options, messages, tools, reasoning, false);
      const response = await withProviderRequestProjection(
        "openai-chat",
        requestBody,
        () =>
          this.client.chat.completions.create(
            requestBody as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming,
            {
              signal: requestSignal ?? options.signal,
              ...(options.maxAttempts === undefined ? {} : { maxRetries: 0 }),
            },
          ),
        { logicalCallId: options.requestBoundaryId },
      );

      const choice = response.choices[0];

      const usage: TokenUsage = {
        promptTokens: response.usage?.prompt_tokens ?? 0,
        completionTokens: response.usage?.completion_tokens ?? 0,
        totalTokens: response.usage?.total_tokens ?? 0,
        // OpenAI caching is automatic; hits land here, NOT in a top-level
        // cacheReadTokens field. Reading the wrong field made hit-rate invisible.
        ...cachedTokensOf(response.usage),
      };
      this.recordUsage(usage, options, response.usage !== undefined && response.usage !== null);
      if (!choice) throw new LLMError("No response from OpenAI", "openai");

      const result = this.processChoice(choice, usage, outputTokenLimitOf(requestBody));
      if (response.model) result.model = response.model;
      if (reasoning?.mode === "off") delete result.openRouterReplay;
      return result;
    } catch (err) {
      this.handleApiError(err);
      throw err;
    }
  }

  private async streamMessage(
    options: CreateMessageOptions,
    messages: OpenAI.ChatCompletionMessageParam[],
    tools?: OpenAI.ChatCompletionTool[],
    reasoning?: ReasoningSetting,
    requestSignal?: AbortSignal,
    replyStarted?: () => void,
  ): Promise<LLMResponse> {
    const sdkSignal = requestSignal ?? options.signal;
    try {
      const requestBody = this.buildRequestBody(options, messages, tools, reasoning, true);
      const stream = await withProviderRequestProjection(
        "openai-chat",
        requestBody,
        () =>
          this.client.chat.completions.create(
            requestBody as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
            {
              signal: sdkSignal,
              ...(options.maxAttempts === undefined ? {} : { maxRetries: 0 }),
            },
          ),
        { logicalCallId: options.requestBoundaryId },
      );
      const outputTokenLimit = outputTokenLimitOf(requestBody);

      let text = "";
      let reasoningContent = "";
      const router =
        this.config.providerKind === "openrouter" && reasoning?.mode !== "off"
          ? new RouterReasoning()
          : undefined;
      const toolCallsMap = new Map<number, { id: string; name: string; args: string }>();
      let streamUsage:
        | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
        | undefined;
      // Last finish_reason seen on the stream. Without this we returned a
      // hardcoded "stop", so an output-cap cutoff (finish_reason "length")
      // was indistinguishable from a clean finish and the turn loop never
      // ran its max-output continuation. Capture it and return it verbatim.
      let finishReason: string | undefined;
      let incompleteCall = false;
      let refusal = "";
      let answeredBy: string | undefined;

      // TTFT — first chunk that actually carried text. Tool-call-only chunks
      // earlier in the stream don't count: the user-visible "text starts now"
      // moment is what we want to compare across providers.
      const streamStartedAt = Date.now();
      let firstByteLogged = false;

      const requestId = (stream as any).request_id;
      const handleChunk = (chunk: any): string => {
        replyStarted?.();
        // Capture usage from the final chunk
        if (chunk.model) answeredBy = chunk.model;
        if ((chunk as any).usage) {
          streamUsage = (chunk as any).usage;
          // Preserve reported billing even if a later chunk/parser or consumer throws.
          this.recordAttemptUsage(
            {
              promptTokens: streamUsage!.prompt_tokens ?? 0,
              completionTokens: streamUsage!.completion_tokens ?? 0,
              totalTokens: streamUsage!.total_tokens ?? 0,
              ...cachedTokensOf(streamUsage),
            },
            options,
          );
        }

        // Capture finish_reason BEFORE the no-delta early return below: the
        // final chunk frequently carries finish_reason with an empty delta.
        const chunkFinish = chunk.choices?.[0]?.finish_reason;
        if (finishReason && chunkFinish && finishReason !== chunkFinish)
          throw new LLMError("Conflicting terminal choices", this.provider);
        if (chunkFinish) finishReason = chunkFinish;

        const delta = chunk.choices[0]?.delta;
        noteStreamFrame(
          !!chunkFinish,
          !!(
            delta?.content ||
            delta?.tool_calls?.length ||
            (delta &&
              ("reasoning" in delta ||
                "reasoning_content" in delta ||
                "reasoning_details" in delta))
          ),
        );
        if (!delta) return "";

        // DeepSeek thinking-mode streams reasoning as a separate delta
        // field. Accumulate it so we can echo it back next turn.
        router?.add(delta as Record<string, unknown>, true);
        const reasoningDelta = (delta as Record<string, unknown>).reasoning_content;
        if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
          reasoningContent += reasoningDelta;
          options.onChunk?.({ type: "thinking", text: reasoningDelta });
        }
        if (sdkSignal?.aborted) return "";

        if (typeof delta.refusal === "string" && delta.refusal) {
          refusal += delta.refusal;
          options.onChunk?.({ type: "text", text: delta.refusal });
        }
        if (delta.content) {
          if (!firstByteLogged) {
            firstByteLogged = true;
            logger.debug("llm.first_byte", {
              cat: "llm",
              provider: this.provider,
              model: this.model,
              ttft_ms: Date.now() - streamStartedAt,
            });
          }
          text += delta.content;
          options.onChunk?.({
            type: "text",
            text: delta.content,
            tokens: countTokens(delta.content),
          });
        }
        if (sdkSignal?.aborted) return delta.content ?? "";

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (tc.type === "custom") {
              throw new LLMError(
                "Provider returned a free-form tool call. CodeShell requires JSON function arguments.",
                this.provider,
              );
            }
            const idx = tc.index;
            if (!toolCallsMap.has(idx)) {
              const id = tc.id ?? "";
              const name = tc.function?.name ?? "";
              toolCallsMap.set(idx, { id, name, args: "" });
              // Only announce once we actually have an id+name; some providers
              // stream them across deltas. Emitting undefined here violates the
              // ToolCall contract and breaks downstream consumers.
              if (id && name) {
                options.onChunk?.({
                  type: "tool_use_start",
                  toolCall: { id, toolName: name },
                });
              }
            }
            const existing = toolCallsMap.get(idx)!;
            if (
              (tc.id && existing.id && tc.id !== existing.id) ||
              (tc.function?.name && existing.name && tc.function.name !== existing.name)
            )
              incompleteCall = true;
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name = tc.function.name;
            if (tc.function?.arguments) {
              existing.args += tc.function.arguments;
              // Best-effort partial-JSON parse: succeeds once a complete
              // top-level object has streamed in (typical for short args)
              // and silently waits otherwise.
              if (existing.id) {
                try {
                  const parsed = JSON.parse(existing.args || "{}");
                  options.onChunk?.({
                    type: "tool_use_delta",
                    toolCall: { id: existing.id, toolName: existing.name, args: parsed },
                  });
                } catch {
                  // partial JSON — wait for more deltas
                }
              }
            }
          }
        }

        if (chunk.choices[0]?.finish_reason) {
          options.onChunk?.({ type: "stop", stopReason: chunk.choices[0].finish_reason });
        }

        return delta.content ?? "";
      };

      await runStreamWithWatchdog(stream, {
        // Idle watchdog is now ON by default (see STREAM_WATCHDOG_CONFIG) — it
        // catches a stream that connects then stalls mid-generation; the
        // per-request deadline (sdkSignal) catches connect/first-byte hangs,
        // and with the watchdog off bounds the whole reply.
        requestId,
        onChunk: handleChunk,
        signal: sdkSignal,
      });

      const toolCalls: ToolCall[] = [];
      let malformedToolArguments = false;
      for (const [, tc] of toolCallsMap) {
        // Drop incomplete tool calls: an empty id or name (the fallbacks set
        // when a delta never delivered them) would become a malformed call
        // that breaks transcript keying and tool dispatch downstream.
        if (!tc.id || !tc.name) {
          incompleteCall = true;
          logger.warn("openai.incomplete_tool_call_dropped", {
            id: tc.id || "(empty)",
            name: tc.name || "(empty)",
          });
          continue;
        }
        let args: Record<string, unknown> = {};
        let invalidArguments: true | undefined;
        try {
          const parsed: unknown = JSON.parse(tc.args);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Tool arguments must be a JSON object");
          }
          args = parsed as Record<string, unknown>;
        } catch {
          malformedToolArguments = true;
          invalidArguments = true;
          // Preserve the parse failure so even tools with optional arguments
          // cannot execute the fallback object. Proven cap hits still use the
          // shared truncation retry below.
          logger.warn("openai.malformed_tool_arguments", {
            id: tc.id,
            name: tc.name,
            argumentChars: tc.args.length,
          });
        }
        toolCalls.push({
          id: tc.id,
          toolName: tc.name,
          args,
          ...(invalidArguments ? { invalidArguments } : {}),
        });
      }

      const usage: TokenUsage = {
        promptTokens: streamUsage?.prompt_tokens ?? 0,
        completionTokens: streamUsage?.completion_tokens ?? 0,
        totalTokens: streamUsage?.total_tokens ?? 0,
        ...cachedTokensOf(streamUsage),
      };
      this.recordUsage(usage, options, streamUsage !== undefined);

      // SDK iteration can end normally when the transport closes before a
      // terminal choice arrives. EOF (or a usage-only tail) is not a clean stop.
      // Keep cancellation on its existing path rather than mislabeling it EOF.
      if (!finishReason) {
        if (sdkSignal?.aborted) {
          // A user Stop can retain partial text for display. A deadline is
          // a failed attempt, even when the buffered tool JSON parses.
          if (currentModelAttemptBudget()?.expired || !options.signal?.aborted) {
            sdkSignal.throwIfAborted();
          }
          noteInterruption("caller");
          return { text, toolCalls: [], usage, stopReason: "cancelled" };
        }
        noteInterruption("eof");
        throw new LLMError("OpenAI stream ended before receiving a finish_reason", this.provider);
      }

      const model = answeredBy ? { model: answeredBy } : {};
      if (refusal) return { text: refusal, toolCalls: [], usage, stopReason: "refusal", ...model };
      if (incompleteCall && finishReason !== "content_filter" && finishReason !== "refusal")
        throw new LLMError("Incomplete or conflicting streamed tool call", this.provider);
      const openRouterReplay = router?.finish(this.config, text, toolCalls);
      const inferredToolArgumentTruncation = didHitToolArgumentOutputLimit({
        finishReason,
        malformedToolArguments,
        completionTokens: usage.completionTokens,
        outputTokenLimit,
      });
      if (inferredToolArgumentTruncation) {
        logger.warn("openai.tool_arguments_truncation_inferred", {
          provider: this.provider,
          model: this.model,
          finishReason,
          completionTokens: usage.completionTokens,
          outputTokenLimit,
          toolCount: toolCalls.length,
        });
      }

      return {
        text,
        toolCalls,
        usage,
        // OpenRouter can report `tool_calls` even when max_tokens cuts a tool's
        // argument JSON off. Normalize that proven cap hit to the standard
        // OpenAI `length` spelling so the shared continuation guard can skip
        // execution and ask the model to retry with a smaller call.
        stopReason: inferredToolArgumentTruncation ? "length" : finishReason,
        ...model,
        ...(openRouterReplay ? { openRouterReplay } : reasoningContent ? { reasoningContent } : {}),
      };
    } catch (err) {
      if (sdkSignal?.aborted) {
        const budget = currentModelAttemptBudget();
        if (budget?.expired || !options.signal?.aborted) {
          noteInterruption(budget?.expired ? budget.deadlineCause : "attempt_deadline");
          // The SDK can throw APIUserAbortError for an internal timer. A
          // caller-visible partial stream must still reach the rollback path.
          throw new DOMException("Model stream deadline exceeded", "TimeoutError");
        }
        noteInterruption("caller");
      } else if (err instanceof StreamIdleTimeoutError) {
        noteInterruption("idle");
      }
      this.handleApiError(err);
      throw err;
    }
  }

  private processChoice(
    choice: OpenAI.ChatCompletion.Choice,
    usage: TokenUsage,
    outputTokenLimit?: number,
  ): LLMResponse {
    if (!choice.finish_reason)
      throw new LLMError("OpenAI response ended without a finish_reason", this.provider);
    if (choice.message.refusal)
      return { text: choice.message.refusal, toolCalls: [], usage, stopReason: "refusal" };
    const text = choice.message.content ?? "";
    const toolCalls: ToolCall[] = [];
    let malformedToolArguments = false;

    if (choice.message.tool_calls) {
      for (const tc of choice.message.tool_calls) {
        if (tc.type === "custom") {
          throw new LLMError(
            "Provider returned a free-form tool call. CodeShell requires JSON function arguments.",
            this.provider,
          );
        }
        let args: Record<string, unknown> = {};
        let invalidArguments: true | undefined;
        try {
          const parsed: unknown = JSON.parse(tc.function.arguments);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Tool arguments must be a JSON object");
          }
          args = parsed as Record<string, unknown>;
        } catch {
          malformedToolArguments = true;
          invalidArguments = true;
          logger.warn("openai.malformed_tool_arguments", {
            id: tc.id,
            name: tc.function.name,
            argumentChars: tc.function.arguments?.length ?? 0,
          });
        }
        toolCalls.push({
          id: tc.id,
          toolName: tc.function.name,
          args,
          ...(invalidArguments ? { invalidArguments } : {}),
        });
      }
    }

    const message = choice.message as unknown as Record<string, unknown>;
    const router = this.config.providerKind === "openrouter" ? new RouterReasoning() : undefined;
    router?.add(message, false);
    const openRouterReplay = router?.finish(this.config, text, toolCalls);
    const reasoningContent = extractReasoningContent(message);
    const inferredToolArgumentTruncation = didHitToolArgumentOutputLimit({
      finishReason: choice.finish_reason ?? undefined,
      malformedToolArguments,
      completionTokens: usage.completionTokens,
      outputTokenLimit,
    });

    return {
      text,
      toolCalls,
      usage,
      stopReason: inferredToolArgumentTruncation ? "length" : (choice.finish_reason ?? undefined),
      ...(openRouterReplay ? { openRouterReplay } : reasoningContent ? { reasoningContent } : {}),
    };
  }

  private buildMessages(
    systemPrompt: string,
    messages: import("../../types.js").Message[],
    reasoning?: ReasoningSetting,
    promptCache?: PromptCacheRequestContext,
    replay?: WeakMap<OpenAI.ChatCompletionMessageParam, OpenAIResponsesReplay>,
  ): {
    messages: OpenAI.ChatCompletionMessageParam[];
    stablePrefixEndIndex?: number;
    rollingEndIndex: number;
  } {
    const result: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: systemPrompt }];

    // Drop historical image blocks when the active model can't accept vision.
    // Engine.run only gates *new* attachments; an image left in history from
    // when a vision model was active otherwise re-serializes into `image_url`
    // below and 400s ("unknown variant `image_url`") after a model switch.
    // Identity-preserving on the common path (vision models / no images).
    messages = stripVisionFromHistory(messages, this.capability.supportsVision);
    const stablePrefixMessageCount = Math.max(
      0,
      Math.min(messages.length, promptCache?.stablePrefixMessageCount ?? messages.length),
    );
    let stablePrefixEndMessage: OpenAI.ChatCompletionMessageParam | undefined =
      stablePrefixMessageCount === 0 ? result[0] : undefined;
    // Volatile context moved to the tail is resent every step and never read
    // back, so the rolling boundary ends on the message before it.
    const volatileTailMessageCount = Math.max(
      0,
      Math.min(messages.length, promptCache?.volatileTailMessageCount ?? 0),
    );
    const rollingSourceEnd = messages.length - volatileTailMessageCount;
    let rollingEndMessage: OpenAI.ChatCompletionMessageParam | undefined;

    // Reasoning-content echo-back contract — driven by capability:
    //   "when-tools"  : backfill an empty placeholder if the prior assistant
    //                   turn doesn't carry one (DeepSeek V4 + tools 400s
    //                   otherwise). Skip when thinking is explicitly disabled,
    //                   because empty-string in that mode can degenerate into
    //                   an empty reply on the *next* turn.
    //   "never"       : drop any reasoning_content (deepseek-reasoner 400s
    //                   if input messages contain it).
    //   "optional"    : pass through when we have it, never synthesize.
    const cap = this.capability;
    const hasTools = messages.some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "tool_use" || b.type === "tool_result"),
    );
    const needsReasoningBackfill =
      reasoning?.mode !== "off" && cap.echoReasoning === "when-tools" && hasTools;
    const stripReasoning = cap.echoReasoning === "never";

    for (let sourceIndex = 0; sourceIndex < messages.length; sourceIndex++) {
      if (sourceIndex === stablePrefixMessageCount) {
        stablePrefixEndMessage = result[result.length - 1];
      }
      if (volatileTailMessageCount > 0 && sourceIndex === rollingSourceEnd) {
        rollingEndMessage = result[result.length - 1];
      }
      const msg = messages[sourceIndex]!;
      if (msg.role === "system") continue;

      if (msg.role === "assistant") {
        const param: OpenAI.ChatCompletionAssistantMessageParam = { role: "assistant" };
        let reasoningContent: string | undefined;

        if (typeof msg.content === "string") {
          param.content = msg.content;
        } else {
          const textParts: string[] = [];
          const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = [];

          for (const block of msg.content) {
            if (block.type === "text" && block.text) {
              textParts.push(block.text);
            } else if (block.type === "tool_use" && block.id && block.name) {
              toolCalls.push({
                id: block.id,
                type: "function",
                function: {
                  name: block.name,
                  arguments: JSON.stringify(block.input ?? {}),
                },
              });
            } else if (block.type === "reasoning" && block.reasoningContent) {
              reasoningContent = block.reasoningContent;
            }
            // Reasoning may also ride alongside another block (e.g. on a
            // text block) — pick it up wherever it appears so we never
            // silently drop it.
            if (!reasoningContent && block.reasoningContent) {
              reasoningContent = block.reasoningContent;
            }
          }

          if (textParts.length) param.content = textParts.join("\n");
          if (toolCalls.length) param.tool_calls = toolCalls;
          if (
            this.config.providerKind === "openrouter" &&
            !stripReasoning &&
            reasoning?.mode !== "off" &&
            toolCalls.length
          ) {
            const state = msg.content.find(
              (b) => b.type === "reasoning" && b.openRouterReplay,
            )?.openRouterReplay;
            if (state?.version === 1) {
              const calls = msg.content.flatMap((b) =>
                b.type === "tool_use" && b.id && b.name
                  ? [{ id: b.id, toolName: b.name, args: b.input ?? {} }]
                  : [],
              );
              if (
                state.fingerprint === routerFingerprint(this.config, textParts.join("\n"), calls)
              ) {
                if (state.details?.length)
                  Object.assign(param, { reasoning_details: state.details });
                else if (state.reasoning) Object.assign(param, { reasoning: state.reasoning });
              }
            }
          }
        }

        if (stripReasoning) {
          // Some endpoints (deepseek-reasoner) 400 if reasoning_content
          // appears in input history. Don't attach the field at all.
          reasoningContent = undefined;
        } else if (!reasoningContent && needsReasoningBackfill) {
          reasoningContent = "";
        }
        if (reasoningContent !== undefined) {
          (param as unknown as Record<string, unknown>).reasoning_content = reasoningContent;
        }
        // OpenAI rejects { role: "assistant" } with no content AND no
        // tool_calls ("Invalid assistant message: content or tool_calls
        // must be set"). This shape can arise from a transcript where
        // the assistant produced only reasoning blocks (no text, no tool
        // calls) before the stream was cut off, or from a synthetic
        // message left behind by an interrupted retry. Drop these so
        // the API call doesn't 400 on a structurally-empty turn.
        // reasoning_content alone does NOT satisfy OpenAI's requirement —
        // it's an extension field and not counted as "content".
        if (replay && Array.isArray(msg.content)) {
          const state = msg.content.find(
            (block) => block.type === "reasoning" && block.openaiResponsesReplay,
          )?.openaiResponsesReplay;
          if (state && (param.content !== undefined || param.tool_calls !== undefined))
            replay.set(param, state);
        }
        if (param.content === undefined && param.tool_calls === undefined) {
          continue;
        }
        result.push(param);
      } else if (msg.role === "tool") {
        result.push({
          role: "tool",
          tool_call_id: msg.tool_call_id ?? "",
          content: typeof msg.content === "string" ? msg.content : "",
        });
      } else {
        // user messages — may contain tool_result blocks mixed with text
        // and image blocks (P2-6: image input).
        if (typeof msg.content === "string") {
          result.push({ role: "user", content: msg.content });
        } else {
          // Separate tool_result blocks from text/image blocks. tool_result
          // must become its own `role: "tool"` message (OpenAI's wire format
          // doesn't allow tool_result inside a user content array); text and
          // image stay together so the model sees "this text refers to this
          // image" without an intervening tool turn.
          const textParts: string[] = [];
          const imageParts: OpenAI.ChatCompletionContentPart[] = [];
          const toolResults: { tool_use_id: string; content: string }[] = [];

          for (const block of msg.content) {
            if (block.type === "tool_result" && block.tool_use_id) {
              if (typeof block.content === "string") {
                toolResults.push({
                  tool_use_id: block.tool_use_id,
                  content: block.content,
                });
              } else if (Array.isArray(block.content)) {
                // view_image returns an image inside tool_result.content. OpenAI's
                // role:"tool" message can't carry an image, so split it: text stays
                // in the tool message, image blocks are hoisted into imageParts and
                // get emitted as their own user image_url message below.
                const texts: ContentBlock[] = [];
                for (const inner of block.content) {
                  if (inner.type === "text" && inner.text) {
                    texts.push(inner);
                  } else if (inner.type === "image" && inner.source) {
                    const wireDetail = mapImageDetailToOpenAI(this.imageDetail);
                    imageParts.push({
                      type: "image_url",
                      image_url: {
                        url: `data:${inner.source.media_type};base64,${inner.source.data}`,
                        ...(wireDetail ? { detail: wireDetail } : {}),
                      },
                    });
                  }
                }
                toolResults.push({
                  tool_use_id: block.tool_use_id,
                  content:
                    texts.length > 0
                      ? joinToolResultText(texts, "\n")
                      : "[image returned to user message]",
                });
              } else {
                toolResults.push({
                  tool_use_id: block.tool_use_id,
                  content: "",
                });
              }
            } else if (block.type === "text" && block.text) {
              textParts.push(block.text);
            } else if (block.type === "image" && block.source) {
              // OpenAI-compat image_url: every supported provider (OpenAI,
              // OpenRouter, OpenAI-compatible proxies for Gemini/xAI/etc)
              // accepts a base64 data URL as the URL. Non-vision models never
              // reach here — stripVisionFromHistory() (top of buildMessages)
              // has already swapped their image blocks for text placeholders,
              // and Engine.run rejects *new* attachments to non-vision models.
              //
              // The `detail` hint is honored by OpenAI; OpenAI-compat
              // proxies (OpenRouter for non-OpenAI models, etc.) tolerate
              // the field even when their backend ignores it, so it's
              // safe to always set when settings.images.detail is on.
              // OpenAI's wire only accepts "low" / "high" / "auto"; map
              // our internal "original" (a Codex-style high-fidelity
              // marker) to "high" since OpenAI server-side scales 2048+
              // images anyway.
              const wireDetail = mapImageDetailToOpenAI(this.imageDetail);
              imageParts.push({
                type: "image_url",
                image_url: {
                  url: `data:${block.source.media_type};base64,${block.source.data}`,
                  ...(wireDetail ? { detail: wireDetail } : {}),
                },
              });
            }
          }

          // Emit tool_result blocks as separate tool messages
          for (const tr of toolResults) {
            result.push({
              role: "tool",
              tool_call_id: tr.tool_use_id,
              content: tr.content,
            });
          }

          // Emit the user-visible turn. With images present, content MUST be
          // an array — putting a stringified version into `content: "..."`
          // strips the images. Without images we keep the legacy string form
          // so requests for vanilla text turns are byte-identical to before.
          if (imageParts.length > 0) {
            const parts: OpenAI.ChatCompletionContentPart[] = [];
            if (textParts.length > 0) {
              parts.push({ type: "text", text: textParts.join("\n") });
            }
            parts.push(...imageParts);
            result.push({ role: "user", content: parts });
          } else if (textParts.length > 0) {
            result.push({ role: "user", content: textParts.join("\n") });
          }
        }
      }
    }

    stablePrefixEndMessage ??= result[result.length - 1];
    const normalized = normalizeOpenAIToolMessagePairs(result);
    const indexOf = (message: OpenAI.ChatCompletionMessageParam | undefined) => {
      const index = message ? normalized.indexOf(message) : -1;
      return index >= 0 ? index : undefined;
    };
    return {
      messages: normalized,
      stablePrefixEndIndex: indexOf(stablePrefixEndMessage),
      // Without a volatile tail the rolling boundary is the last wire message.
      rollingEndIndex:
        volatileTailMessageCount > 0 ? (indexOf(rollingEndMessage) ?? 0) : normalized.length - 1,
    };
  }

  /**
   * Translate semantic prefix boundaries to the active wire format. Both
   * formats annotate content blocks without reordering messages.
   */
  private applyPromptCacheBreakpoints(
    messages: OpenAI.ChatCompletionMessageParam[],
    policy: PromptCachePolicy,
    stablePrefixEndIndex: number | undefined,
    rollingEndIndex: number,
    previousBoundaryIndex?: number,
    messageBreakpointLimit = 4,
  ): void {
    if (!usesExplicitCacheMarkers(policy.strategy)) return;

    const markedMessages = new Set<OpenAI.ChatCompletionMessageParam>();
    const mark = (index: number): void => {
      const actualIndex = promptCacheBoundaryIndex(messages, index);
      const m = actualIndex === undefined ? undefined : messages[actualIndex];
      if (!m || markedMessages.has(m)) return;
      markedMessages.add(m);

      const marker =
        policy.strategy === "anthropic-explicit"
          ? { cache_control: { type: "ephemeral" as const } }
          : { prompt_cache_breakpoint: { mode: "explicit" as const } };
      // Text content is already a text-part array (stabilizeExplicitCacheContent);
      // this lift only remains for callers that mark without stabilizing.
      if (typeof m.content === "string") {
        (m as { content: unknown }).content = [{ type: "text", text: m.content, ...marker }];
        return;
      }
      if (Array.isArray(m.content) && m.content.length > 0) {
        const last = m.content[m.content.length - 1] as unknown as {
          cache_control?: { type: "ephemeral" };
          prompt_cache_breakpoint?: { mode: "explicit" };
        };
        Object.assign(last, marker);
      }
    };

    const requested = uniquePromptCacheBreakpointIndexes([
      policy.breakpoints.includes("system") ? 0 : undefined,
      policy.breakpoints.includes("stable-history") ? stablePrefixEndIndex : undefined,
      // Hybrid uses at most three explicit boundaries, leaving the fourth slot
      // for the implicit tail. The longest matching prior stable/rolling boundary
      // permits reuse even when a run's dynamic snapshot has been removed.
      previousBoundaryIndex,
      // The rolling marker stops before volatile tail context (resent, never read).
      policy.strategy !== "openai-hybrid" && policy.breakpoints.includes("rolling-history")
        ? rollingEndIndex
        : undefined,
    ]);
    // Auxiliary Anthropic calls need the prior stable save point as well as
    // today's stable end. With tools, prefer that read point over a fourth
    // message marker so the total remains within Anthropic's four slots.
    for (const index of requested.slice(0, messageBreakpointLimit)) mark(index);
  }

  private convertTools(
    tools: ToolDefinition[],
    policy: PromptCachePolicy,
  ): OpenAI.ChatCompletionTool[] {
    const markTools =
      policy.strategy === "anthropic-explicit" && policy.breakpoints.includes("tools");
    return tools.map((t, index) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: wireToolInputSchema(t.inputSchema),
      },
      // OpenRouter reads this on the tool entry, not inside `function`.
      ...(markTools && index === tools.length - 1
        ? { cache_control: { type: "ephemeral" as const } }
        : {}),
    }));
  }

  private handleApiError(err: unknown): never {
    // User pressed ESC / Stop — the SDK throws APIUserAbortError when
    // the request's AbortSignal fires mid-flight. Rethrow it unchanged
    // so callers up the chain (turn-loop → server.ts) can recognise it
    // as a cancellation rather than a real API failure. Wrapping it
    // into "OpenAI API error: Request was aborted" was surfacing a
    // scary toast for what is, from the user's perspective, "I clicked
    // Stop and it worked."
    if (err instanceof OpenAI.APIUserAbortError) {
      throw err;
    }
    if (err instanceof OpenAI.APIError) {
      // Responses streams may report exhausted credit without HTTP 429.
      // Retrying or switching to a non-streaming call cannot restore credit.
      if (
        err.code === "insufficient_quota" ||
        err.type === "insufficient_quota" ||
        /\bno credits remaining\b/i.test(err.message ?? "") ||
        (err.status === 429 && /insufficient_quota|billing/i.test(err.message ?? ""))
      ) {
        throw new LLMQuotaError("openai", err.message, {
          status: err.status,
          code: err.code,
          type: err.type,
        });
      }
      if (err.status === 429) throw new LLMRateLimitError("openai");
      const msg = (err.message ?? "").toLowerCase();
      // Some 400s are deterministically self-correctable: we flip a sticky
      // flag that changes the NEXT request body. For those we rethrow a
      // STATUS-LESS LLMError so withRetry's isClientError() check doesn't bail
      // (4xx is normally non-retryable) and the immediate retry goes out with
      // the corrected body — fixing the call that triggered it, not just the
      // next one.
      let selfCorrected = false;

      if (
        err.status === 400 &&
        usesExplicitCacheMarkers(this.promptCachePolicy().strategy) &&
        isExplicitCacheContentRejection(msg)
      ) {
        disableExplicitCacheContent(this.getPromptCacheScopeIdentity());
        selfCorrected = true;
        logger.warn("llm.prompt_cache_content_unsupported", {
          cat: "llm",
          provider: this.provider,
          model: this.model,
        });
      }

      // New GPT-5.6 cache fields may reach an OpenAI-compatible gateway before
      // that gateway supports them. Downgrade sticky-per-client and retry once:
      // first explicit -> implicit, then omit the affinity key only if that is
      // also rejected. Native OpenAI keeps the optimized path.
      if (err.status === 400 && msg.includes("prompt_cache")) {
        if (
          (msg.includes("prompt_cache_options") || msg.includes("prompt_cache_breakpoint")) &&
          !this._disableExplicitPromptCache
        ) {
          this._disableExplicitPromptCache = true;
          selfCorrected = true;
          logger.warn("llm.prompt_cache_explicit_unsupported", {
            cat: "llm",
            provider: this.provider,
            providerKind: this.config.providerKind,
            model: this.model,
          });
        }
        if (msg.includes("prompt_cache_key") && !this._disablePromptCacheKey) {
          this._disablePromptCacheKey = true;
          selfCorrected = true;
          logger.warn("llm.prompt_cache_key_unsupported", {
            cat: "llm",
            provider: this.provider,
            providerKind: this.config.providerKind,
            model: this.model,
          });
        }
      }

      // o-series / gpt-5+ reject `max_tokens` and demand
      // `max_completion_tokens`. The id-based regex catches the common
      // cases; this is the belt-and-suspenders path for ids that ship
      // before the regex knows about them (e.g. new `gpt-5.x` variants
      // routed via OpenAI-compatible proxies).
      if (
        err.status === 400 &&
        msg.includes("max_tokens") &&
        msg.includes("max_completion_tokens") &&
        !this._forceMaxCompletionTokens
      ) {
        this._forceMaxCompletionTokens = true;
        selfCorrected = true;
      }
      // gpt-5.x: "Function tools with reasoning_effort are not supported for
      // <model> in /v1/chat/completions. Please use /v1/responses instead."
      // Drop reasoning_effort for the lifetime of the client so the retry —
      // and every later tool-calling turn — goes through. We can't switch to
      // /v1/responses here, but tool calls work on /v1/chat/completions as long
      // as reasoning_effort is absent. Not for Responses requests (their body
      // never carries reasoning_effort) or direct GPT-5.6/GPT-6.x, which also
      // reject tools without it: the retry would only repeat a known 400.
      if (
        err.status === 400 &&
        msg.includes("reasoning_effort") &&
        (msg.includes("tools") || msg.includes("/v1/responses")) &&
        !this._dropReasoningEffort &&
        this.config.openaiApi !== "responses" &&
        !requiresOpenAIResponsesApi(this.config)
      ) {
        this._dropReasoningEffort = true;
        selfCorrected = true;
      }
      if (selfCorrected) {
        // No status in details → withRetry treats it as retryable and reissues
        // with the now-corrected request body.
        throw new LLMError(`OpenAI API error (auto-correcting): ${err.message}`, "openai");
      }
      if (isContextLimitRefusal(err.status, err.error, err.message)) {
        throw new ContextLimitError("openai");
      }
      // OpenRouter and other compatible endpoints often return 401 "Provider
      // returned error" when the routed backend disables function calling for
      // the selected model. A real auth failure is also possible — surface
      // both possibilities so users don't blindly swap models.
      if (err.status === 401 && msg.includes("provider returned error")) {
        throw new LLMError(
          `OpenAI-compatible endpoint returned 401 "Provider returned error". ` +
            `Two likely causes: (1) the API key is invalid/revoked, or ` +
            `(2) the upstream provider rejects tool calls for this model ` +
            `(common on OpenRouter's gpt-4o-mini route). Verify the key, ` +
            `then try a tool-capable model such as openai/gpt-4.1-mini or ` +
            `anthropic/claude-3.5-haiku.`,
          "openai",
          { status: err.status },
        );
      }
      throw new LLMError(`OpenAI API error: ${err.message}`, "openai", { status: err.status });
    }
    throw err;
  }
}

/**
 * Merge `src` into `dst` in place, recursing into plain-object values so a
 * nested field (e.g. `thinking.type`) from one source doesn't wholesale-replace
 * the nested object from another. Arrays and non-objects overwrite. `src` wins
 * on leaf collisions. Used to compose the request body's param fragments
 * (static extraBody base ← per-request sampling ← reasoning translation) so
 * shared nested keys like `thinking`/`reasoning` merge instead of clobber.
 */
function deepMergeInto(
  dst: Record<string, unknown>,
  src: Record<string, unknown>,
): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    // A JSON-parsed `extraBody` can carry an own `__proto__` key; merging it
    // would recurse into Object.prototype.
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const cur = dst[k];
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      cur &&
      typeof cur === "object" &&
      !Array.isArray(cur)
    ) {
      deepMergeInto(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      dst[k] = v;
    }
  }
  return dst;
}

/**
 * Pull a non-empty reasoning payload out of a provider message.
 *
 * DeepSeek thinking mode emits this on the assistant message; the
 * spec requires that the same value be echoed back on the next
 * request. Some routers also surface it under `reasoning`.
 */
function extractReasoningContent(msg: Record<string, unknown>): string | undefined {
  const candidate = msg.reasoning_content ?? msg.reasoning;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

/**
 * Map our internal image-clarity enum to the OpenAI wire enum.
 *
 * OpenAI accepts only `low` / `high` / `auto`. Our provider-agnostic
 * levels are low / standard / high — the real token saving happens in
 * the renderer downscale (long-edge cap) before send, so on the wire
 * we only need the coarse low/high distinction: low→low, while both
 * standard and high collapse to high (OpenAI's full-tile rendering).
 *
 * Legacy "original" (from older settings) is treated as high.
 *
 * Returns undefined when the caller didn't set a detail at all, so
 * the OpenAI client uses its own default ("auto", equivalent to
 * "high" today).
 */
function mapImageDetailToOpenAI(
  detail: "low" | "standard" | "high" | "original" | undefined,
): "low" | "high" | undefined {
  if (!detail) return undefined;
  if (detail === "low") return "low";
  return "high";
}
