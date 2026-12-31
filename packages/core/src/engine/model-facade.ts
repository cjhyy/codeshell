/**
 * Model call facade — wraps LLM client with transcript integration.
 */

import { replayOwner, withReplayOwner } from "../llm/replay-scope.js";
import { modelStepStatus } from "../llm/stop-reason.js";
import { assistantHistoryContent } from "./assistant-history-content.js";
import type { LLMClientBase } from "../llm/client-base.js";
import {
  ModelAttemptBudget,
  withAttemptBudgetOption,
  type RunModelBudget,
} from "../llm/model-attempt-budget.js";
import { withUsageReceiptCapture } from "../cost-ledger/context.js";
import { randomUUID } from "node:crypto";
import {
  withModelRequestBoundary,
  type ModelRequestBinding,
} from "../model-request-boundary/context.js";
import {
  promptCacheHeadId,
  type PromptCacheRequestContext,
  type PromptCacheStrategy,
} from "../llm/prompt-cache.js";
import type { Message, ToolDefinition, LLMResponse, StreamCallback } from "../types.js";
import { Transcript } from "../session/transcript.js";
import { logger, getCurrentSid } from "../logging/logger.js";
import {
  recordLLMError,
  recordLLMRequest,
  recordLLMResponse,
} from "../logging/session-recorder.js";
import { sanitizeMessages } from "../logging/sanitize-messages.js";
import { cacheHitRateFromUsage } from "../session/usage.js";
import {
  createPromptPrefixFingerprint,
  promptCacheSectionFingerprints,
  type PromptCacheRequestSections,
  type PromptPrefixFingerprint,
} from "./prompt-cache-diagnostics.js";
import { sessionPromptDiagnosticKey } from "./session-prompt-diagnostic-key.js";

export interface ModelCallRecordingOptions {
  attemptBudget?: ModelAttemptBudget;
  canCommitTools?: (response: LLMResponse) => boolean;
  /** A completed continuation commits the whole answer once, never just the tail. */
  continuationPrefix?: string;
  /** The transcript now holds the response. */
  onRecorded?: () => void;
  observeDispatch?: (
    requestId: string,
    system: string,
    tools: ToolDefinition[],
    messages: Message[],
  ) => void;
  requestBoundary?: { step: number; assistantMessageId: string };
  sensitiveToolResultRedactions?: ReadonlyMap<string, string>;
  /** Cache boundary metadata; scopeId and headId are filled in by the facade. */
  promptCache?: Omit<PromptCacheRequestContext, "scopeId" | "headId">;
}

function withModelResponseReceipt(
  owner: string,
  binding: ModelRequestBinding | undefined,
  boundary: ModelCallRecordingOptions["requestBoundary"],
  logicalCallId: string,
  signal: AbortSignal | undefined,
  call: (signal: AbortSignal | undefined) => Promise<LLMResponse>,
): Promise<LLMResponse> {
  return withReplayOwner(owner, () =>
    withUsageReceiptCapture(logicalCallId, () =>
      withModelRequestBoundary(binding, { ...boundary, logicalCallId }, signal, call),
    ),
  );
}

function nextReqId(): string {
  return randomUUID();
}

/**
 * Prompt-cache hit rate for one request, as CC computes it:
 *   cacheRead / (cacheRead + cacheCreation + uncachedInput)
 * where uncachedInput = promptTokens − cacheRead − cacheCreation (promptTokens
 * already includes the cached portion). Returns undefined when the provider
 * reported no cache info at all, so `llm.request` only carries the field when
 * it's meaningful. Makes hit-rate observable in logs — the prerequisite for
 * any caching tuning.
 */
export function cacheHitRate(usage: LLMResponse["usage"]): number | undefined {
  return cacheHitRateFromUsage(usage);
}

export class ModelFacade {
  constructor(
    private readonly client: LLMClientBase,
    private readonly transcript: Transcript,
    private readonly requestBinding?: ModelRequestBinding,
    /** Successful primary calls only; timestamp is captured before the request starts. */
    private readonly onPrimaryResponse?: (startedAt: number) => void,
    sessionId?: string,
  ) {
    this.replayOwner = replayOwner(transcript, sessionId);
  }

  private readonly replayOwner: string;
  private lastHead?: { systemPrompt: string; tools: readonly ToolDefinition[]; id: string };

  /** The head is frozen for a cache cycle: hash it once per (prompt, tool snapshot). */
  private headId(systemPrompt: string, tools: readonly ToolDefinition[]): string {
    const last = this.lastHead;
    if (last?.systemPrompt === systemPrompt && last.tools === tools) return last.id;
    const id = promptCacheHeadId(systemPrompt, tools);
    this.lastHead = { systemPrompt, tools, id };
    return id;
  }

  /** See LLMClientBase.getEffectivePromptCacheStrategy; `undefined`: as configured. */
  getEffectivePromptCacheStrategy(): PromptCacheStrategy | undefined {
    return (
      this.client as { getEffectivePromptCacheStrategy?: () => PromptCacheStrategy | undefined }
    ).getEffectivePromptCacheStrategy?.();
  }

  /** `undefined` for a client that does not say what it asks for. */
  getRequestedModel(): { model: string; effort?: string } | undefined {
    return (this.client as Partial<LLMClientBase>).requested;
  }

  getPromptDiagnosticKey(): Uint8Array {
    return sessionPromptDiagnosticKey(this.transcript);
  }

  getPromptPrefixFingerprint(
    systemPrompt: string,
    tools: readonly ToolDefinition[],
    sections?: PromptCacheRequestSections,
  ): PromptPrefixFingerprint {
    const client = this.client as LLMClientBase & {
      getPromptCacheConfigIdentity?: () => Readonly<Record<string, unknown>>;
      getPromptCacheScopeIdentity?: () => Readonly<Record<string, unknown>>;
    };
    const fallbackIdentity = {
      provider: client.provider ?? "unknown",
      model: client.model ?? "unknown",
      identityVersion: "legacy-client-v1",
    };
    const key = this.getPromptDiagnosticKey();
    return {
      ...createPromptPrefixFingerprint(
        systemPrompt,
        tools,
        client.getPromptCacheConfigIdentity?.() ?? fallbackIdentity,
        client.getPromptCacheScopeIdentity?.() ?? fallbackIdentity,
        key,
      ),
      version: 2,
      ...(sections && {
        systemSections: promptCacheSectionFingerprints(sections.systemSections, key),
        ...(sections.userContextHash ? { userContextHash: sections.userContextHash } : {}),
      }),
    };
  }

  async call(
    systemPrompt: string,
    messages: Message[],
    tools: ToolDefinition[],
    onStream?: StreamCallback,
    signal?: AbortSignal,
    recordingOptions?: ModelCallRecordingOptions,
  ): Promise<LLMResponse> {
    const attemptBudget = recordingOptions?.attemptBudget;
    attemptBudget?.assertCapacity();
    const callerSignal = signal;
    if (attemptBudget) signal = attemptBudget.signal(signal);
    const startMs = Date.now();
    const msgCount = messages.length;

    const sid = getCurrentSid();
    const reqId = nextReqId();
    recordLLMRequest(
      sid,
      {
        provider: this.client.provider ?? "?",
        model: this.client.model ?? "?",
        stream: true,
        // Image base64 payloads stay out of recorded prompts — see
        // logging/sanitize-messages.ts. Transcripts keep the full bytes
        // (needed for replay); logs do not.
        messages: sanitizeMessages(messages, recordingOptions),
        tools,
        systemPrompt,
      },
      reqId,
    );

    let response: LLMResponse;
    try {
      response = await withModelResponseReceipt(
        this.replayOwner,
        this.requestBinding,
        recordingOptions?.requestBoundary,
        reqId,
        signal,
        (requestSignal) => {
          recordingOptions?.observeDispatch?.(reqId, systemPrompt, tools, messages);
          return this.client.createMessage(
            withAttemptBudgetOption(
              {
                requestBoundaryId: reqId,
                ...(attemptBudget ? { maxAttempts: attemptBudget.remaining } : {}),
                diagnosticRedactions: recordingOptions?.sensitiveToolResultRedactions,
                systemPrompt,
                messages,
                tools,
                stream: true,
                onChunk: (chunk) => {
                  if (!onStream) return;
                  if (chunk.type === "text" && chunk.text) {
                    onStream({ type: "text_delta", text: chunk.text, tokens: chunk.tokens });
                  } else if (chunk.type === "thinking" && chunk.text) {
                    onStream({ type: "thinking_delta", text: chunk.text });
                  } else if (chunk.type === "tool_use_start" && chunk.toolCall) {
                    // Forward tool_use_start immediately so the UI can show progress
                    // while JSON args are still streaming
                    onStream({
                      type: "tool_use_start",
                      toolCall: {
                        id: chunk.toolCall.id ?? "",
                        toolName: chunk.toolCall.toolName ?? "",
                        args: chunk.toolCall.args ?? {},
                      },
                    });
                  } else if (chunk.type === "tool_use_delta" && chunk.toolCall?.id) {
                    onStream({
                      type: "tool_use_args_delta",
                      toolCallId: chunk.toolCall.id,
                      args: chunk.toolCall.args ?? {},
                    });
                  }
                },
                signal: requestSignal,
                promptCache: {
                  scopeId: sid,
                  headId: this.headId(systemPrompt, tools),
                  ...recordingOptions?.promptCache,
                },
              },
              attemptBudget,
            ),
          );
        },
      );
    } catch (err) {
      // A completed provider answer is kept even if the budget expired while it
      // was delivered; only a request the deadline actually cut is restated.
      const failure = attemptBudget ? attemptBudget.explainFailure(err, callerSignal) : err;
      recordLLMError(sid, reqId, failure, Date.now() - startMs);
      throw failure;
    }

    const status = this.checkResponse(response, callerSignal, sid, reqId, startMs, attemptBudget);
    this.onPrimaryResponse?.(startMs);
    const latencyMs = Date.now() - startMs;
    const promptPrefix = this.getPromptPrefixFingerprint(systemPrompt, tools);
    logger.info("llm.request", {
      stream: true,
      latencyMs,
      msgCount,
      stopReason: response.stopReason,
      toolCalls: response.toolCalls.length,
      textLen: response.text?.length ?? 0,
      usage: response.usage,
      cacheHitRate: cacheHitRate(response.usage),
      promptPrefix,
    });
    recordLLMResponse(
      sid,
      {
        text: response.text,
        toolCalls: response.toolCalls,
        stopReason: response.stopReason,
        usage: response.usage,
        durationMs: latencyMs,
      },
      reqId,
    );

    if (
      !callerSignal?.aborted &&
      status === "complete" &&
      (!response.toolCalls.length || recordingOptions?.canCommitTools?.(response) !== false)
    )
      this.recordResponse(response, recordingOptions);
    return response;
  }

  /**
   * Call without streaming — used as fallback when streaming fails.
   */
  async callWithoutStreaming(
    systemPrompt: string,
    messages: Message[],
    tools: ToolDefinition[],
    signal?: AbortSignal,
    recordingOptions?: ModelCallRecordingOptions,
  ): Promise<LLMResponse> {
    const attemptBudget = recordingOptions?.attemptBudget;
    attemptBudget?.assertCapacity();
    const callerSignal = signal;
    if (attemptBudget) signal = attemptBudget.signal(signal);
    const startMs = Date.now();
    const msgCount = messages.length;

    const sid = getCurrentSid();
    const reqId = nextReqId();
    recordLLMRequest(
      sid,
      {
        provider: this.client.provider ?? "?",
        model: this.client.model ?? "?",
        stream: false,
        // Image base64 payloads stay out of recorded prompts — same rule
        // as the streaming path above.
        messages: sanitizeMessages(messages, recordingOptions),
        tools,
        systemPrompt,
      },
      reqId,
    );

    let response: LLMResponse;
    try {
      response = await withModelResponseReceipt(
        this.replayOwner,
        this.requestBinding,
        recordingOptions?.requestBoundary,
        reqId,
        signal,
        (requestSignal) => {
          recordingOptions?.observeDispatch?.(reqId, systemPrompt, tools, messages);
          return this.client.createMessage(
            withAttemptBudgetOption(
              {
                requestBoundaryId: reqId,
                ...(attemptBudget ? { maxAttempts: attemptBudget.remaining } : {}),
                diagnosticRedactions: recordingOptions?.sensitiveToolResultRedactions,
                systemPrompt,
                messages,
                tools,
                stream: false,
                signal: requestSignal,
                promptCache: {
                  scopeId: sid,
                  headId: this.headId(systemPrompt, tools),
                  ...recordingOptions?.promptCache,
                },
              },
              attemptBudget,
            ),
          );
        },
      );
    } catch (err) {
      // A completed provider answer is kept even if the budget expired while it
      // was delivered; only a request the deadline actually cut is restated.
      const failure = attemptBudget ? attemptBudget.explainFailure(err, callerSignal) : err;
      recordLLMError(sid, reqId, failure, Date.now() - startMs);
      throw failure;
    }

    const status = this.checkResponse(response, callerSignal, sid, reqId, startMs, attemptBudget);
    this.onPrimaryResponse?.(startMs);
    const latencyMs = Date.now() - startMs;
    const promptPrefix = this.getPromptPrefixFingerprint(systemPrompt, tools);
    logger.info("llm.request", {
      stream: false,
      latencyMs,
      msgCount,
      stopReason: response.stopReason,
      toolCalls: response.toolCalls.length,
      textLen: response.text?.length ?? 0,
      usage: response.usage,
      cacheHitRate: cacheHitRate(response.usage),
      promptPrefix,
    });
    recordLLMResponse(
      sid,
      {
        text: response.text,
        toolCalls: response.toolCalls,
        stopReason: response.stopReason,
        usage: response.usage,
        durationMs: latencyMs,
      },
      reqId,
    );

    if (
      !callerSignal?.aborted &&
      status === "complete" &&
      (!response.toolCalls.length || recordingOptions?.canCommitTools?.(response) !== false)
    )
      this.recordResponse(response, recordingOptions);
    return response;
  }

  createAttemptBudget(
    run?: RunModelBudget,
    singleAttempt = false,
    onLostTokens?: (tokens: number) => void,
  ): ModelAttemptBudget {
    const { retryMaxAttempts, timeout, modelDeadlineAt } = this.client;
    const attempts = singleAttempt
      ? 1
      : Number.isSafeInteger(retryMaxAttempts) && retryMaxAttempts > 0
        ? retryMaxAttempts
        : 3;
    const attemptMs = Math.min(
      2_147_483_647,
      run?.attemptTimeoutMs ??
        this.client.attemptTimeoutMs ??
        (Number.isFinite(timeout) ? Math.max(120_000, Math.ceil(timeout * 2)) : 120_000),
    );
    const stepMs =
      run?.stepTimeoutMs ??
      this.client.explicitStepTimeoutMs ??
      (run?.attemptTimeoutMs === undefined && !singleAttempt
        ? this.client.stepTimeoutMs
        : undefined) ??
      attemptMs + (attempts > 1 ? 60_000 : 0);
    // The legacy client deadline already excludes any cleanup reserve.
    const deadline = Math.min(
      modelDeadlineAt ?? Infinity,
      (run?.deadlineAt ?? Infinity) - (run?.cleanupReserveMs ?? 0),
    );
    return new ModelAttemptBudget(
      attempts,
      Math.min(2_147_483_647, stepMs),
      attemptMs,
      deadline,
      onLostTokens,
    );
  }

  /** Optional summarize function for tool use summaries. */
  summarize?: (systemPrompt: string, userMessage: string, signal?: AbortSignal) => Promise<string>;

  /** Get cumulative output tokens (for token budget). */
  getOutputTokens?(): number;

  private checkResponse(
    response: LLMResponse,
    callerSignal: AbortSignal | undefined,
    sid: string,
    reqId: string,
    startMs: number,
    budget?: ModelAttemptBudget,
  ) {
    const status = modelStepStatus(response);
    // Text can settle at the deadline. Never start a late tool batch.
    if (!callerSignal?.aborted && status === "complete" && response.toolCalls.length)
      budget?.assertDeadline();
    if (!callerSignal?.aborted && status === "incomplete") {
      const error = new Error("Missing or incompatible model termination");
      recordLLMError(sid, reqId, error, Date.now() - startMs);
      throw error;
    }
    return status;
  }

  private recordResponse(response: LLMResponse, options?: ModelCallRecordingOptions): void {
    const prefix = options?.continuationPrefix ?? "";
    if (prefix || response.text || response.toolCalls.length > 0 || response.reasoningContent) {
      this.transcript.appendMessage(
        "assistant",
        assistantHistoryContent(response, response.toolCalls, prefix + response.text),
      );
      options?.onRecorded?.();
    }
  }

  getUsage() {
    return this.client.getUsage();
  }
}
