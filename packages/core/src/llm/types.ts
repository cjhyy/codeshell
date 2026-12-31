/**
 * LLM model, transport, and request types.
 */

import type { Message, TokenUsage, ToolCall, ToolDefinition } from "../types.js";
import type { OpenAIResponsesReplay } from "./openai-responses-replay.js";
import type { PromptCacheRequestContext } from "./prompt-cache.js";

export interface CreateMessageOptions {
  /** Main-facade invocation token; auxiliary providers deliberately omit it. */
  requestBoundaryId?: string;
  /** Diagnostic-only replacements; never forwarded to the model or provider wire. */
  diagnosticRedactions?: ReadonlyMap<string, string>;
  systemPrompt: string;
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  onChunk?: (chunk: LLMStreamChunk) => void;
  signal?: AbortSignal;
  /** Optional host-controlled limit for best-effort provider work. */
  maxAttempts?: number;
  /**
   * Whether this real provider request is billed through the process-wide
   * usage hook. This is independent of request visibility: auxiliary calls
   * are normally billed while remaining hidden from the foreground request
   * tracker. Only explicit manual-audit paths should disable billing.
   * @default true
   */
  billingEnabled?: boolean;
  /**
   * Whether this request appears in the client's foreground usage tracker.
   * Hidden auxiliary calls must report their usage to their owning Engine's
   * session/Goal recorder instead.
   * @default true
   */
  requestVisible?: boolean;
  /** Host-local attribution only; never sent as a provider wire parameter. */
  usagePurpose?: import("../cost-ledger/types.js").UsagePurpose;
  /**
   * Reasoning/thinking setting for this call. Overrides LLMConfig.reasoning.
   * Rich shape ({mode:"off"|"on"} | {mode:"effort",effort} |
   * {mode:"budget",budgetTokens}) — translated to the per-vendor wire form by
   * the client's capability layer.
   */
  reasoning?: import("./reasoning-setting.js").ReasoningSetting;
  /** Provider-neutral prompt-cache context supplied by the model facade. */
  promptCache?: PromptCacheRequestContext;
}

export interface LLMUsageTracker {
  records: TokenUsage[];
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  /** Sum of cache-read tokens across responses (0 when no provider reported any). */
  totalCacheReadTokens: number;
  /** Sum of cache-creation tokens across responses. */
  totalCacheCreationTokens: number;
  requestCount: number;
}

/**
 * LLMConfig — model identity only. Everything in this object describes
 * "which model and how to reach it", nothing about user preferences or
 * client wiring. Hot-switching models replaces this object wholesale.
 *
 * For cross-model preferences (temperature, timeouts, image detail) see
 * ClientDefaults — those live on the Engine and feed every LLMClient
 * independently of model identity.
 */
export interface LLMConfig {
  provider: string;
  model: string;
  /** Native Responses transport, explicitly selected by a model connection. */
  openaiApi?: "responses";
  /** Selected ModelPool/connection key. Re-resolved at run boundaries after hot reload. */
  modelKey?: string;
  /** Explicit per-model catalog capability; false overrides family rules too. */
  supportsVision?: boolean;
  /** Explicit cache capability from the selected model's catalog preset. */
  promptCaching?: import("./capabilities/types.js").PromptCachingCapability;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  /** Per-model context window size used by hosts to seed Engine.maxContextTokens. */
  maxContextTokens?: number;
  /**
   * Shell command whose stdout is the auth token (TODO 7.2). Resolved at
   * client-build time when `apiKey` is absent. The trimmed first line of
   * stdout becomes the bearer token.
   */
  authCommand?: string;
  /**
   * Extra HTTP headers for every request to this model's provider (TODO 7.2).
   * A value `$ENV_VAR` is resolved from the environment at build time.
   */
  httpHeaders?: Record<string, string>;
  /** OpenAI `service_tier` request param, passed through verbatim (TODO 7.2). */
  serviceTier?: string;
  /** OpenAI reasoning `summary` control ("auto"|"concise"|"detailed") (TODO 7.2). */
  reasoningSummary?: string;
  /**
   * Default reasoning/thinking setting for this model. Per-call
   * `options.reasoning` (e.g. summarize sub-calls) overrides this.
   * Translated to the per-vendor wire form by the client's capability layer.
   */
  reasoning?: import("./reasoning-setting.js").ReasoningSetting;
  /**
   * The provider's `kind` (deepseek/openai/zai/openrouter/...). Used by
   * the capability layer to look up per-(kind, model) request-shape rules
   * (token-limit field, rejected sampling params, thinking shape, etc.).
   * Distinct from `provider` above, which is the protocol family
   * ("openai" or "anthropic") that picks which client class to use.
   */
  providerKind?: string;
  /**
   * Catalog-driven extra request-body fields (temperature/top_p/thinking etc),
   * already wire-mapped from the connection's paramValues. Merged into the
   * request body, each key filtered by the model's rejectedParams.
   */
  extraBody?: Record<string, unknown>;
}

/**
 * ClientDefaults — runtime knobs that apply regardless of which model is
 * active. Settings/UI source these once at boot (or when settings change);
 * model hot-switching never alters them.
 *
 * Anything model-specific belongs in LLMConfig instead.
 */
export interface ClientDefaults {
  /** Sampling temperature. Default 0.3. Per-call options.temperature overrides. */
  temperature?: number;
  /** HTTP timeout in ms for LLM requests. Default 120_000. */
  timeout?: number;
  /** Max retry attempts for transient errors. Default 3. */
  retryMaxAttempts?: number;
  /**
   * How long one request, and one step with all its requests, may take in ms
   * before a streamed reply begins. Neither limit cuts a reply that keeps
   * arriving. One that is not streamed, or not watched for silence, must be
   * complete by then.
   */
  attemptTimeoutMs?: number;
  stepTimeoutMs?: number;
  /** Optional host cutoff (Unix ms), already net of any task cleanup reserve. */
  modelDeadlineAt?: number;
  /**
   * Optional HTTP transport override. Primarily used by embedders and tests
   * that need an isolated transport without mutating process-global fetch.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Provider-agnostic image clarity level. Drives the renderer-side
   * downscale (long-edge cap: low→~1024 / standard→~1568 / high→~2576)
   * so BOTH providers save tokens before send. On the OpenAI path it
   * also maps to the wire `detail` hint (low→low, standard/high→high);
   * Anthropic has no such param and saves purely via the downscale.
   * Defaults to "high" (full fidelity) when unset.
   *
   * Legacy "original" values from older settings are migrated to "high".
   */
  imageDetail?: "low" | "standard" | "high";
}

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  stopReason?: string;
  /** The model the provider says answered. A route or alias can differ from the request. */
  model?: string;
  // Provider-side reasoning payload (e.g. DeepSeek V4 thinking mode).
  // Must be threaded back into the next request unchanged or the
  // upstream API rejects the call with HTTP 400.
  reasoningContent?: string;
  openaiResponsesReplay?: OpenAIResponsesReplay;
  openRouterReplay?: import("./openrouter-replay.js").OpenRouterReplay;
}

export interface LLMStreamChunk {
  type: "text" | "thinking" | "tool_use_start" | "tool_use_delta" | "tool_use_end" | "stop";
  /** Provider-supplied text or reasoning delta. Thinking is kept out of answer text. */
  text?: string;
  /** Token count for this text delta, when provider can compute it. */
  tokens?: number;
  toolCall?: Partial<ToolCall>;
  stopReason?: string;
}
