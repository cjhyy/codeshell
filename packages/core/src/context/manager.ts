/**
 * Context manager — three-tier context management.
 *
 * Tier 1: microcompact (sync, zero-cost) — clear old tool_result content
 * Tier 2: LLM summary (async) — generate summary of older messages via model call
 * Tier 3: window compact (sync, emergency) — aggressive truncation fallback
 */

import { withoutContextMessages } from "../session/context-messages.js";
import type {
  Message,
  ContextUsageAnchor,
  PromptTokenConfidence,
  PromptTokenSource,
} from "../types.js";
import {
  estimateTokens,
  microcompact,
  dedupeFileReads,
  maskOldObservations,
  snipCompact,
  windowCompact,
  buildSummarizationPrompt,
  applySummaryCompaction,
  applyToolResultBudget,
  extractAnchoredSummary,
  buildAnchoredSummaryMessage,
  extractReferencedFilePaths,
} from "./compaction.js";
import {
  type ContentReplacementState,
  applyToolResultPersistence,
  createContentReplacementState,
  reconstructContentReplacementState,
  resolveToolResultsDir,
} from "./tool-result-storage.js";
import {
  DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT,
  DEFAULT_TOOL_MESSAGE_TOKEN_LIMIT,
  createToolTextReplacement,
  replaceToolResultText,
  toolResultText,
} from "./tool-output-budget.js";
import { logger } from "../logging/logger.js";
import { notePromptPrefixRewrite } from "../utils/prompt-prefix-events.js";
import { toolSchemaResultIds } from "./tool-schema-results.js";
import {
  DEFAULT_REWRITE_BATCH_CONFIG,
  decideRewriteBatch,
  diffRewrittenMessages,
  type ExternalRewritePlanner,
  isPromptCacheWarm,
  notePromptCacheRequest,
  planRewriteBatch,
  promptCacheLastRequestAt,
  type RewriteBatchConfig,
} from "./rewrite-gate.js";

export interface ContextManagerConfig extends RewriteBatchConfig {
  maxTokens: number;
  compactAtRatio: number;
  summarizeAtRatio: number;
  maxToolResultChars: number;
  /** Estimated text budgets, applied before total-history compaction. */
  toolOutputTokenLimit: number;
  toolMessageTokenLimit: number;
  /**
   * Lower bound, as a ratio of maxTokens, below which microcompact will not
   * run. CC's external (non-cache-edit) path is "autocompact handles context
   * pressure"; mirror that by leaving early-turn context alone so a model
   * with a 1M window doesn't see its first-3-rounds Read results wiped at
   * 23k tokens. Raising the floor also keeps prompt-cache prefixes warm in
   * short sessions.
   */
  microcompactFloorRatio: number;
  /**
   * Most-recent compactable rounds microcompact keeps untouched. Auto-derived
   * from maxTokens when not set explicitly: bigger window → keep more.
   */
  microcompactKeepRecent?: number;
  /** Clock for prompt-cache warmth; injectable for tests. */
  now?: () => number;
}

type TokenEstimate = {
  tokens: number;
  source: PromptTokenSource;
  confidence: PromptTokenConfidence;
};

const DEFAULT_CONFIG: ContextManagerConfig = {
  // 0.85 ≈ effectiveContextWindow − reserved-output buffer (CC's
  // autoCompactThreshold pattern: window − 13k buffer − 20k output budget
  // ≈ 0.83 on a 200k window, 0.97 on 1M). 0.6 was wasting 40% of any model
  // with a window over ~150k.
  maxTokens: 200_000,
  compactAtRatio: 0.85,
  summarizeAtRatio: 0.92,
  maxToolResultChars: 30_000,
  toolOutputTokenLimit: DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT,
  toolMessageTokenLimit: DEFAULT_TOOL_MESSAGE_TOKEN_LIMIT,
  // 0.7 leaves micro idle until the prompt is ~70% full. Below this we
  // let tool_results stay intact: under-pressure context doesn't need
  // micro and wiping early Read/Bash output just forces the model to
  // re-fetch the same files later. CC's external path triggers around
  // 70-75% of the window; this matches it. Was 0.5 — on a 200k model
  // that fired at 100k where a long-but-not-overloaded conversation
  // (~130k tokens) tripped micro every single turn, with the cleared
  // 8 rounds promptly replaced by 5 fresh ones so the next turn was
  // back at 130k and the cycle repeated. 0.7 → 140k floor, leaving
  // realistic headroom before we start churning.
  microcompactFloorRatio: 0.7,
  ...DEFAULT_REWRITE_BATCH_CONFIG,
};

/**
 * Default keepRecent for microcompact, scaled to the model's context window.
 * Mirrors CC's "keep recent 5" baseline but lets a 1M-window model retain
 * proportionally more tool_result detail before clearing kicks in.
 */
function defaultKeepRecent(maxTokens: number): number {
  return Math.max(5, Math.floor(maxTokens / 100_000));
}

/**
 * Async function type for LLM summarization calls.
 * Injected by the Engine so the ContextManager doesn't depend on LLM directly.
 */
export type SummarizeFn = (prompt: string, signal?: AbortSignal) => Promise<string>;

export type CompactStrategy =
  | "micro"
  | "summary"
  | "window"
  | "snip"
  | "emergency"
  | "range"
  | "notes";
export type OnCompactFn = (info: {
  strategy: CompactStrategy;
  before: number;
  after: number;
  /** Whether a destructive tier replaced history, independent of token estimates. */
  historyChanged?: boolean;
}) => void;
export interface ManageOptions {
  /** Caller-owned retroactive rewrite that joins the batched cleanups (rewrite-gate.ts). */
  externalRewrite?: ExternalRewritePlanner;
}
type SummaryAttempt = (
  signal?: AbortSignal,
) => (outcome: "completed" | "failed" | "cancelled") => void;
type SummaryCompactLogEvent = "context.summary_compact" | "context.force_summary_compact";
type SummaryCompactResult = {
  messages: Message[];
  tokens: number;
  compacted: boolean;
  noProgress: boolean;
};

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export class ContextManager {
  private config: ContextManagerConfig;
  private summarizeFn: SummarizeFn | undefined;
  private consecutiveSummaryFailures = 0;
  /** Prevents repeated spin-band LLM calls after a summary generated no shrink. */
  private suppressNoOpMicroSummaryUntilCompact = false;
  private lastSummary: string | undefined;
  /** Last known actual token count from API usage data. */
  private lastActualTokens: number | undefined;
  /** Message count at the time lastActualTokens was recorded. */
  private lastActualAtMessageCount: number | undefined;
  /** Heuristic token estimate for the same messages as lastActualTokens. */
  private lastActualAnchorEstimate: number | undefined;
  private lastActualToolSchemaDigest?: string;
  private currentToolSchemaDigest?: string;
  private lastActualRecordedAt: number | undefined;
  private lastActualProvider: string | undefined;
  private lastActualModel: string | undefined;
  /** Path to session transcript — passed to summary compaction for on-demand access. */
  private transcriptPath: string | undefined;
  /** Cache-warmth key for a session without a transcript path (see rewrite-gate.ts). */
  private sessionWarmthKey: string | undefined;
  private promptCacheRoute: string | undefined;
  private promptPrefixScope: string | undefined;
  /** Notified whenever any compaction tier fires, including microcompact. */
  private onCompact: OnCompactFn | undefined;
  private onSummaryAttempt?: SummaryAttempt;

  setOnSummaryAttempt(begin: SummaryAttempt): void {
    this.onSummaryAttempt = begin;
  }
  /**
   * Tool-result persistence state. Created lazily once we know where to
   * write files (i.e. once setTranscriptPath has been called).
   * `null` = persistence has been explicitly disabled.
   */
  private replacementState: ContentReplacementState | undefined;
  private toolResultsDir: string | undefined;
  /** Last successful model request seen by this instance (see rewrite-gate.ts). */
  private localLastRequestAt: number | undefined;
  /** Earliest pending rewrite message; its identity survives re-indexing by the caller. */
  private pendingRewriteBoundaryMessage: Message | undefined;

  constructor(config?: Partial<ContextManagerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /** The route's cache retention changed mid-process (engine/prompt-cache-route.ts). */
  setPromptCacheTtlMs(ttlMs: number): void {
    this.config = { ...this.config, promptCacheTtlMs: ttlMs };
  }

  /** Every compaction that rewrote history is a registered prefix change (prompt-prefix-events.ts). */
  private reportCompact(info: Parameters<OnCompactFn>[0]): void {
    if (info.strategy !== "micro" && info.historyChanged !== false) {
      notePromptPrefixRewrite(this.promptPrefixScope, "compaction");
    }
    this.onCompact?.(info);
  }

  setOnCompact(fn: OnCompactFn): void {
    this.onCompact = fn;
  }

  /** Reserve one model step for a working note before the normal compact gate. */
  shouldPrepareNote(messages: Message[]): boolean {
    return this.checkLimits(messages).ratio >= Math.max(0.05, this.config.compactAtRatio - 0.1);
  }

  /** A persisted notes checkpoint supersedes any cached summary/usage anchor. */
  recordNotesCompaction(beforeMessages: Message[], afterMessages: Message[]): void {
    const before = this.estimateTokensHybrid(beforeMessages);
    this.lastSummary = undefined;
    this.clearActualUsageAnchor();
    this.suppressNoOpMicroSummaryUntilCompact = false;
    this.reportCompact({
      strategy: "notes",
      before,
      after: estimateTokens(afterMessages),
      historyChanged: true,
    });
  }

  /** Calibrated usage belongs to the wire schema the provider saw. */
  setRequestToolSchemaDigest(digest: string): boolean {
    this.currentToolSchemaDigest = digest;
    if (!this.lastActualToolSchemaDigest || this.lastActualToolSchemaDigest === digest) {
      if (this.lastActualTokens !== undefined) this.lastActualToolSchemaDigest = digest;
      return false;
    }
    this.clearActualUsageAnchor();
    return true;
  }

  private clearActualUsageAnchor(): void {
    this.lastActualTokens = undefined;
    this.lastActualAtMessageCount = undefined;
    this.lastActualAnchorEstimate = undefined;
    this.lastActualRecordedAt = undefined;
    this.lastActualProvider = undefined;
    this.lastActualModel = undefined;
    this.lastActualToolSchemaDigest = undefined;
  }

  /**
   * Record actual token usage from API response.
   * Used for hybrid estimation: actual + estimate for new messages.
   */
  recordActualUsage(
    inputTokens: number,
    messageCount: number,
    messages?: Message[],
  ): ContextUsageAnchor | undefined {
    const estimateAtAnchor = messages ? estimateTokens(messages) : undefined;
    return this.seedActualUsage({
      promptTokens: inputTokens,
      messageCount,
      ...(estimateAtAnchor !== undefined ? { estimateAtAnchor } : {}),
      recordedAt: Date.now(),
      toolSchemaDigest: this.currentToolSchemaDigest,
    });
  }

  /**
   * Seed actual prompt-token usage from persisted session state.
   * Returns the normalized anchor when accepted; invalid legacy/tampered data is ignored.
   */
  seedActualUsage(anchor: ContextUsageAnchor | undefined): ContextUsageAnchor | undefined {
    if (!anchor) return undefined;
    if (!positiveFinite(anchor.promptTokens)) return undefined;
    if (!Number.isSafeInteger(anchor.messageCount) || anchor.messageCount <= 0) {
      return undefined;
    }
    if (anchor.estimateAtAnchor !== undefined && !positiveFinite(anchor.estimateAtAnchor)) {
      return undefined;
    }

    const schemaDigest =
      typeof anchor.toolSchemaDigest === "string" && /^[0-9a-f]{64}$/.test(anchor.toolSchemaDigest)
        ? anchor.toolSchemaDigest
        : undefined;
    if (
      schemaDigest &&
      this.currentToolSchemaDigest &&
      schemaDigest !== this.currentToolSchemaDigest
    ) {
      return undefined;
    }

    this.lastActualTokens = anchor.promptTokens;
    this.lastActualAtMessageCount = anchor.messageCount;
    this.lastActualAnchorEstimate = anchor.estimateAtAnchor;
    this.lastActualRecordedAt = positiveFinite(anchor.recordedAt) ? anchor.recordedAt : Date.now();
    this.lastActualProvider = anchor.provider;
    this.lastActualModel = anchor.model;
    this.lastActualToolSchemaDigest = schemaDigest ?? this.currentToolSchemaDigest;

    return this.getActualUsageAnchor();
  }

  getActualUsageAnchor(): ContextUsageAnchor | undefined {
    if (
      this.lastActualTokens === undefined ||
      this.lastActualAtMessageCount === undefined ||
      this.lastActualRecordedAt === undefined
    ) {
      return undefined;
    }
    return {
      promptTokens: this.lastActualTokens,
      messageCount: this.lastActualAtMessageCount,
      ...(this.lastActualAnchorEstimate !== undefined
        ? { estimateAtAnchor: this.lastActualAnchorEstimate }
        : {}),
      recordedAt: this.lastActualRecordedAt,
      ...(this.lastActualProvider ? { provider: this.lastActualProvider } : {}),
      ...(this.lastActualModel ? { model: this.lastActualModel } : {}),
      ...(this.lastActualToolSchemaDigest
        ? { toolSchemaDigest: this.lastActualToolSchemaDigest }
        : {}),
    };
  }

  /**
   * Best-effort token estimate: uses actual API usage as base if available,
   * plus estimation for messages added since the last API call.
   */
  private estimateTokensHybridInfo(messages: Message[]): TokenEstimate {
    // The usual anchor_delta path estimates only the messages added since the
    // last API call; the full-context estimate is computed only when needed.
    if (this.lastActualTokens !== undefined && this.lastActualAtMessageCount !== undefined) {
      if (this.lastActualAtMessageCount < messages.length) {
        const newMessages = messages.slice(this.lastActualAtMessageCount);
        const newTokens = estimateTokens(newMessages);
        return {
          tokens: this.lastActualTokens + newTokens,
          source: "anchor_delta",
          confidence: "medium",
        };
      }

      if (this.lastActualAnchorEstimate !== undefined && this.lastActualAnchorEstimate > 0) {
        return {
          tokens: Math.round(
            this.lastActualTokens * (estimateTokens(messages) / this.lastActualAnchorEstimate),
          ),
          source: "anchor_rescale",
          confidence: "medium",
        };
      }
    }
    return { tokens: estimateTokens(messages), source: "heuristic_estimate", confidence: "low" };
  }

  private estimateTokensHybrid(messages: Message[]): number {
    return this.estimateTokensHybridInfo(messages).tokens;
  }

  /**
   * Set the summarize function (injected by Engine).
   */
  setSummarizeFn(fn: SummarizeFn): void {
    this.summarizeFn = fn;
  }

  private async trySummaryCompact(
    messages: Message[],
    before: number,
    logEvent: SummaryCompactLogEvent,
    signal?: AbortSignal,
  ): Promise<SummaryCompactResult> {
    if (!this.summarizeFn || this.consecutiveSummaryFailures >= 3) {
      return { messages, tokens: before, compacted: false, noProgress: false };
    }

    let finish: ReturnType<SummaryAttempt> | undefined;
    let completed = false;
    try {
      const keepRecentN = Math.max(8, Math.floor(messages.length * 0.3));
      const messagesToSummarize = messages.slice(1, -keepRecentN); // skip first (userContext) and recent

      if (messagesToSummarize.length <= 3) {
        return { messages, tokens: before, compacted: false, noProgress: false };
      }

      // Rolling summary: if a prior summary is already anchored in the
      // messages (from an earlier compaction in this session or in a resumed
      // session), feed it back so the LLM merges-updates rather than
      // re-summarizes from scratch.
      const priorSummary = extractAnchoredSummary(messages) ?? this.lastSummary;
      // Engine context is re-sent after compaction (run-context-ledger.ts), so
      // it stays out of the summary: a stale status must not be baked into one.
      const prompt = buildSummarizationPrompt(
        withoutContextMessages(messagesToSummarize),
        priorSummary,
      );
      if (this.onSummaryAttempt && signal?.aborted)
        return { messages, tokens: before, compacted: false, noProgress: false };
      finish = this.onSummaryAttempt?.(signal);
      const summary = await this.summarizeFn(prompt, signal);
      // A provider can return a late success after Stop. Don't commit a boundary.
      if (this.onSummaryAttempt && signal?.aborted)
        return { messages, tokens: before, compacted: false, noProgress: false };

      if (!summary || summary.length <= 50) {
        this.consecutiveSummaryFailures++;
        logger.warn("context.summary_failed", {
          failures: this.consecutiveSummaryFailures,
          error: "summary was empty or too short",
        });
        return { messages, tokens: before, compacted: false, noProgress: true };
      }

      const compacted = applySummaryCompaction(messages, summary, keepRecentN, this.transcriptPath);
      const after = this.estimateTokensHybrid(compacted);

      if (after >= before) {
        this.consecutiveSummaryFailures++;
        logger.warn("context.summary_no_progress", {
          failures: this.consecutiveSummaryFailures,
          before,
          after,
          summaryLen: summary.length,
          rolling: priorSummary !== undefined,
        });
        return { messages, tokens: before, compacted: false, noProgress: true };
      }

      this.consecutiveSummaryFailures = 0;
      this.lastSummary = summary;
      this.pendingRewriteBoundaryMessage = undefined;
      logger.info(logEvent, {
        before,
        after,
        summaryLen: summary.length,
        rolling: priorSummary !== undefined,
      });
      this.reportCompact({ strategy: "summary", before, after, historyChanged: true });
      completed = true;
      return { messages: compacted, tokens: after, compacted: true, noProgress: false };
    } catch (err) {
      this.consecutiveSummaryFailures++;
      logger.warn("context.summary_failed", {
        failures: this.consecutiveSummaryFailures,
        error: (err as Error).message,
      });
      return { messages, tokens: before, compacted: false, noProgress: false };
    } finally {
      finish?.(completed ? "completed" : signal?.aborted ? "cancelled" : "failed");
    }
  }

  /**
   * Set the transcript path so compaction can reference it. The
   * tool-results directory lives alongside the transcript file:
   *   <transcriptDir>/tool-results/<toolUseId>.txt
   */
  setTranscriptPath(path: string): void {
    this.transcriptPath = path;
    this.toolResultsDir = resolveToolResultsDir(path);
    this.publishLocalWarmth();
  }

  /**
   * Warmth key for a session that has no persistent transcript. Without it
   * such a session would look cold at every run start (a new ContextManager
   * is created per run) and rewrite its history every time. A transcript
   * path, when set, takes precedence. Also scopes prefix diagnostics for
   * persistent sessions, so callers supply the session id in both cases.
   */
  setPromptCacheSessionKey(sessionId: string): void {
    this.sessionWarmthKey = `session:${sessionId}`;
    this.promptPrefixScope = sessionId;
    this.publishLocalWarmth();
  }

  /** Restore a successful primary request stamp validated for this run's route. */
  setPromptCacheRoute(route: string, lastRequestAt?: number): void {
    if (this.promptCacheRoute !== route) this.localLastRequestAt = undefined;
    this.promptCacheRoute = route;
    if (lastRequestAt === undefined || !Number.isSafeInteger(lastRequestAt) || lastRequestAt < 0)
      return;
    if (isPromptCacheWarm(lastRequestAt, this.now(), this.config.promptCacheTtlMs))
      this.noteModelRequestCompleted(lastRequestAt);
  }

  /** Key under which this session and provider route share warmth across instances. */
  private warmthKey(): string | undefined {
    const key = this.transcriptPath ?? this.sessionWarmthKey;
    return key === undefined || this.promptCacheRoute === undefined
      ? key
      : JSON.stringify([key, this.promptCacheRoute]);
  }

  private publishLocalWarmth(): void {
    const key = this.warmthKey();
    if (key !== undefined && this.localLastRequestAt !== undefined) {
      notePromptCacheRequest(key, this.localLastRequestAt);
    }
  }

  /**
   * Record a successful model response: the provider now holds a cached
   * prefix for this session, so retroactive rewrites stop being free.
   * Warmth is keyed by transcript path (else by session id) and shared
   * across instances, because a new ContextManager is created per run.
   */
  noteModelRequestCompleted(at: number = this.now()): void {
    this.localLastRequestAt = Math.max(this.localLastRequestAt ?? at, at);
    const key = this.warmthKey();
    if (key !== undefined) notePromptCacheRequest(key, at);
  }

  /**
   * The earliest message a deferred rewrite batch would change. Callers that hold a differently
   * shaped list (e.g. with volatile context messages put back) must locate the
   * boundary by this object, not by the index; a reference that is no longer
   * in their list means the boundary is unknown.
   */
  getPendingRewriteBoundaryMessage(): Message | undefined {
    return this.pendingRewriteBoundaryMessage;
  }

  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  private lastPromptCacheRequestAt(): number | undefined {
    const key = this.warmthKey();
    const shared = key === undefined ? undefined : promptCacheLastRequestAt(key);
    const local = this.localLastRequestAt;
    return shared === undefined || local === undefined
      ? (shared ?? local)
      : Math.max(shared, local);
  }

  isPromptCacheWarm(): boolean {
    return isPromptCacheWarm(
      this.lastPromptCacheRequestAt(),
      this.now(),
      this.config.promptCacheTtlMs,
    );
  }

  /**
   * Tier 0d + Tier 1 as one all-or-nothing batch: dedupe repeated Reads, mask
   * superseded browser snapshots and (above its floor) microcompact. These
   * rewrite old messages and so break the provider's cached prefix; they are
   * evaluated on a candidate copy and adopted only when rewrite-gate.ts says
   * the miss is free or worth it.
   */
  private applyRewriteBatch(
    input: Message[],
    externalRewrite?: ExternalRewritePlanner,
  ): {
    messages: Message[];
    tokens: number;
    microNoOp: boolean;
    microShrunk: boolean;
  } {
    const baseTokens = this.estimateTokensHybrid(input);
    // A caller-owned rewrite (image placeholders) is planned first; the text
    // passes run on its candidate so one adoption applies both.
    const external = externalRewrite?.(input);
    const externalChanged = external !== undefined && external.messages !== input;
    const externalDiff = externalChanged
      ? diffRewrittenMessages(input, external.messages)
      : undefined;
    const textInput = externalChanged ? external.messages : input;
    const plan = planRewriteBatch(textInput, {
      baseTokens: externalChanged ? this.estimateTokensHybrid(textInput) : baseTokens,
      microFloorTokens: this.config.maxTokens * this.config.microcompactFloorRatio,
      keepRecentN: this.config.microcompactKeepRecent ?? defaultKeepRecent(this.config.maxTokens),
      estimate: (messages) => this.estimateTokensHybrid(messages),
    });
    this.pendingRewriteBoundaryMessage = undefined;
    const kept = { messages: input, tokens: baseTokens, microNoOp: plan.microNoOp };
    if (!plan.changed && !externalChanged) return { ...kept, microShrunk: false };
    const savedTokens = plan.savedTokens + (externalDiff?.savedTokens ?? 0);
    const firstChangedIndex =
      plan.firstChangedIndex === undefined || externalDiff?.firstChangedIndex === undefined
        ? (plan.firstChangedIndex ?? externalDiff?.firstChangedIndex)
        : Math.min(plan.firstChangedIndex, externalDiff.firstChangedIndex);

    const reason = decideRewriteBatch({
      now: this.now(),
      lastRequestAt: this.lastPromptCacheRequestAt(),
      promptCacheTtlMs: this.config.promptCacheTtlMs,
      pendingSavedTokens: savedTokens,
      totalTokens: baseTokens,
      minSavedTokens: this.config.rewriteBatchMinSavedTokens,
      savedRatio: this.config.rewriteBatchSavedRatio,
      pressureTokens: this.config.maxTokens * this.config.compactAtRatio,
      forced: externalChanged && external.forced,
    });
    if (!reason) {
      this.pendingRewriteBoundaryMessage =
        firstChangedIndex === undefined ? undefined : input[firstChangedIndex];
      logger.debug("context.rewrite_deferred", { pendingSavedTokens: savedTokens });
      return { ...kept, microShrunk: false };
    }

    if (externalChanged) external.commit();
    notePromptPrefixRewrite(this.promptPrefixScope, "rewrite_batch");
    logger.info("context.rewrite_batch_applied", {
      reason,
      savedTokens,
      externalSavedTokens: externalDiff?.savedTokens ?? 0,
      dedupedReads: plan.dedupedReads,
      maskedSnapshots: plan.maskedSnapshots,
      microcompacted: plan.micro?.clearedRounds ?? 0,
    });
    if (plan.dedupedReads > 0) {
      logger.info("context.dedupe_file_reads", { cleared: plan.dedupedReads });
    }
    if (plan.maskedSnapshots > 0) {
      logger.info("context.mask_browser_snapshots", { masked: plan.maskedSnapshots });
    }
    if (plan.micro) {
      logger.info("context.microcompact", {
        before: plan.preMicroTokens,
        after: plan.candidateTokens,
        ...plan.micro,
      });
      this.reportCompact({
        strategy: "micro",
        before: plan.preMicroTokens,
        after: plan.candidateTokens,
      });
    }
    return {
      messages: plan.messages,
      tokens: plan.candidateTokens,
      microNoOp: plan.microNoOp,
      microShrunk: plan.candidateTokens < plan.preMicroTokens,
    };
  }

  /**
   * Initialize tool-result-persistence state from already-loaded messages.
   * Call this once per session, after setTranscriptPath, when resuming so
   * the manager re-enters the same "frozen decision" state it had on the
   * previous run. Without this, a resumed session would re-evaluate
   * every result against the current threshold and might flip choices.
   */
  initReplacementStateFromMessages(messages: Message[]): void {
    this.replacementState = reconstructContentReplacementState(messages, this.toolResultsDir);
  }

  /**
   * Apply progressive context management (sync path).
   * For Tier 2 (LLM summary), call manageAsync instead.
   */
  manage(messages: Message[], options?: ManageOptions): Message[] {
    let result = messages;

    // Tier 0a: Persist large tool_results to disk + replace with preview.
    // Runs before any in-context truncation so the model gets a real
    // filepath it can Read back, not a silent head/tail truncation.
    result = this.persistLargeToolResults(result);

    // Tier 0b: Hard truncate any oversized tool_result that survived
    // persistence (e.g. persistence disabled, FS write failed, or a
    // block was already frozen "don't persist" on a prior pass).
    result = this.truncateToolResults(result);

    // Tier 0c: Aggregate tool result budget (per-message) — text
    // backstop for messages still over the limit after persistence.
    result = applyToolResultBudget(result, 100_000, this.config.toolMessageTokenLimit);

    // Tier 0d + Tier 1: retroactive cleanups (dedupe Reads, mask old browser
    // snapshots, microcompact above its floor), batched so they don't break
    // the prompt cache on every step — see applyRewriteBatch().
    const batch = this.applyRewriteBatch(result, options?.externalRewrite);
    result = batch.messages;

    // Hybrid token estimation walks every message; we cache it across the
    // tier checks below and only recompute after a compaction shrinks `result`.
    let tokens = batch.tokens;

    // Tiers run in increasing severity. Each tier short-circuits its own
    // arm but the next tier still runs if we're still above the next gate
    // — a single pass can escalate micro → summary-replay → snip → window
    //  → emergency when the model just dumped a flood of tool_results.
    //
    // Severity gates (fractions of maxTokens):
    //   compactAtRatio       — start non-micro compaction (try summary first,
    //                          else snip; snip is the cheapest sync option)
    //   compactAtRatio + 0.05 — snip wasn't enough, do a window compact
    //   summarizeAtRatio      — emergency window (smallest keep-tail)
    const snipGate = this.config.maxTokens * this.config.compactAtRatio;
    const windowGate = this.config.maxTokens * (this.config.compactAtRatio + 0.05);
    const emergencyGate = this.config.maxTokens * this.config.summarizeAtRatio;

    // Tier 2: prefer replaying a cached summary; otherwise snip
    if (tokens > snipGate) {
      const before = tokens;
      const beforeMessages = result;
      if (this.lastSummary) {
        const keepN = Math.max(8, Math.floor(result.length * 0.3));
        result = applySummaryCompaction(result, this.lastSummary, keepN, this.transcriptPath);
        this.lastSummary = undefined;
        tokens = this.estimateTokensHybrid(result);
        this.reportCompact({
          strategy: "summary",
          before,
          after: tokens,
          historyChanged: result !== beforeMessages,
        });
      } else {
        result = snipCompact(result, 3, 8);
        tokens = this.estimateTokensHybrid(result);
        this.reportCompact({
          strategy: "snip",
          before,
          after: tokens,
          historyChanged: result !== beforeMessages,
        });
      }
    }

    // Tier 2b: snip didn't free enough — fall back to window compact
    if (tokens > windowGate) {
      const before = tokens;
      const beforeMessages = result;
      const keepN = Math.max(10, Math.floor(result.length * 0.4));
      result = windowCompact(result, keepN);
      tokens = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "window",
        before,
        after: tokens,
        historyChanged: result !== beforeMessages,
      });
    }

    // Tier 3: emergency window with a tiny tail — last resort before the
    // request would otherwise blow the model's context.
    if (tokens > emergencyGate) {
      const before = tokens;
      const beforeMessages = result;
      result = windowCompact(result, 6);
      tokens = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "emergency",
        before,
        after: tokens,
        historyChanged: result !== beforeMessages,
      });
    }

    return result;
  }

  /**
   * Async context management — attempts LLM summarization before falling back.
   * Call this when you have access to the LLM (between turns).
   */
  async manageAsync(
    messages: Message[],
    signal?: AbortSignal,
    options?: ManageOptions & { preferNotes?: boolean },
  ): Promise<Message[]> {
    let result = messages;

    // Tier 0a: Persist large tool_results to disk + replace with preview.
    result = this.persistLargeToolResults(result);

    // Tier 0b: Hard truncate oversized tool_result blocks that weren't
    // persisted (persistence disabled, FS error, or already frozen).
    result = this.truncateToolResults(result);

    // Tier 0c: Aggregate tool result budget (per-message)
    result = applyToolResultBudget(result, 100_000, this.config.toolMessageTokenLimit);

    // Tier 0d + Tier 1: batched retroactive cleanups — see manage().
    const batch = this.applyRewriteBatch(result, options?.externalRewrite);
    result = batch.messages;
    const microNoOpAtFloor = batch.microNoOp;
    if (batch.microShrunk) this.suppressNoOpMicroSummaryUntilCompact = false;

    let tokens = batch.tokens;
    const ratio = tokens / this.config.maxTokens;
    if (ratio < this.config.microcompactFloorRatio) {
      this.suppressNoOpMicroSummaryUntilCompact = false;
    }
    const noOpMicroSpinBand =
      microNoOpAtFloor &&
      ratio >= this.config.microcompactFloorRatio &&
      ratio < this.config.compactAtRatio;
    const shouldEscalateNoOpMicro =
      !options?.preferNotes && noOpMicroSpinBand && !this.suppressNoOpMicroSummaryUntilCompact;
    const snipGate = this.config.maxTokens * this.config.compactAtRatio;
    const windowGate = this.config.maxTokens * (this.config.compactAtRatio + 0.05);
    const emergencyGate = this.config.maxTokens * this.config.summarizeAtRatio;

    // Tier 2: LLM summary if approaching limit, or if micro was the only tier
    // available in the 0.70-0.85 band and it freed nothing.
    if (ratio >= this.config.compactAtRatio || shouldEscalateNoOpMicro) {
      const summarized = await this.trySummaryCompact(
        result,
        tokens,
        "context.summary_compact",
        signal,
      );
      result = summarized.messages;
      tokens = summarized.tokens;

      if (summarized.compacted) {
        this.suppressNoOpMicroSummaryUntilCompact = false;
        if (tokens <= snipGate) return result;
      }

      if (shouldEscalateNoOpMicro && summarized.noProgress) {
        this.suppressNoOpMicroSummaryUntilCompact = true;
        logger.info("context.micro_noop_summary_suppressed", {
          tokens,
          ratio,
          compactAtRatio: this.config.compactAtRatio,
          microcompactFloorRatio: this.config.microcompactFloorRatio,
        });
      }
    }

    // Reuse the `tokens` we already computed above. We get here if no summary
    // compacted the prompt, or if summary helped but the hybrid estimate is
    // still above the fallback gate.
    let live = tokens;

    // Tier 2 fallback: snip first (cheapest sync option)
    if (live > snipGate) {
      const before = live;
      const beforeMessages = result;
      result = snipCompact(result, 3, 8);
      live = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "snip",
        before,
        after: live,
        historyChanged: result !== beforeMessages,
      });
    }

    // Tier 2b: window compact when snip didn't free enough
    if (live > windowGate) {
      const before = live;
      const beforeMessages = result;
      const keepN = Math.max(10, Math.floor(result.length * 0.4));
      result = windowCompact(result, keepN);
      live = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "window",
        before,
        after: live,
        historyChanged: result !== beforeMessages,
      });
    }

    // Tier 3: Emergency
    if (live > emergencyGate) {
      const before = live;
      const beforeMessages = result;
      result = windowCompact(result, 6);
      live = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "emergency",
        before,
        after: live,
        historyChanged: result !== beforeMessages,
      });
    }

    return result;
  }

  /**
   * Force maximum compaction, ignoring the ratio gates. This is what a manual
   * `/compact` invokes: the user explicitly asked to shrink NOW, so we don't
   * wait for the prompt to reach compactAtRatio.
   *
   * Order: tier-0 cleanups (persist/truncate/dedupe/mask) + microcompact, then
   * an unconditional LLM summary of the older messages. If no summarizeFn is
   * wired (or it fails / yields nothing), fall back to snip → window so the
   * call still shrinks the conversation rather than no-opping.
   *
   * Unlike manage()/manageAsync(), there is NO `ratio >= compactAtRatio` gate:
   * a long-but-under-threshold text-only conversation (the /compact bug) still
   * gets summarized here.
   */
  async forceSummarize(messages: Message[], signal?: AbortSignal): Promise<Message[]> {
    let result = messages;

    // Tier 0: same waste-removal + micro as the automatic path.
    result = this.persistLargeToolResults(result);
    result = this.truncateToolResults(result);
    result = applyToolResultBudget(result, 100_000, this.config.toolMessageTokenLimit);
    const dedup = dedupeFileReads(result);
    if (dedup.clearedCount > 0) result = dedup.messages;
    const masked = maskOldObservations(result);
    if (masked.maskedCount > 0) result = masked.messages;

    const keepRecentN =
      this.config.microcompactKeepRecent ?? defaultKeepRecent(this.config.maxTokens);
    result = microcompact(result, { keepRecentN });

    let tokens = this.estimateTokensHybrid(result);

    // Unconditional LLM summary (no ratio gate).
    {
      const summarized = await this.trySummaryCompact(
        result,
        tokens,
        "context.force_summary_compact",
        signal,
      );
      result = summarized.messages;
      tokens = summarized.tokens;
      if (summarized.compacted) return result;
    }

    // Fallback: no summary available — snip, then window, so /compact still
    // shrinks the conversation instead of no-opping.
    {
      const before = tokens;
      const beforeMessages = result;
      result = snipCompact(result, 3, 8);
      tokens = this.estimateTokensHybrid(result);
      if (result !== beforeMessages)
        this.reportCompact({ strategy: "snip", before, after: tokens, historyChanged: true });
    }
    if (this.estimateTokensHybrid(result) >= this.estimateTokensHybrid(messages)) {
      const before = tokens;
      const beforeMessages = result;
      const keepN = Math.max(10, Math.floor(result.length * 0.4));
      result = windowCompact(result, keepN);
      tokens = this.estimateTokensHybrid(result);
      this.reportCompact({
        strategy: "window",
        before,
        after: tokens,
        historyChanged: result !== beforeMessages,
      });
    }

    return result;
  }

  /**
   * Generic range archival: summarize a caller-chosen contiguous index window
   * `[range.start, range.end)` into a single anchored summary message, leaving
   * everything outside the window untouched. Unlike manage()/forceSummarize,
   * the window is caller-specified, not derived from a pressure heuristic — the
   * caller decides which span to collapse. Returns the input unchanged when no
   * summarizeFn is set, when the (clamped) window is empty, or when the summary
   * is empty/too short. The emitted summary uses the same anchored marker the
   * rolling-summary path reads, so a later compaction can merge-update it.
   */
  async summarizeRange(
    messages: Message[],
    range: { start: number; end: number },
    opts: { signal?: AbortSignal } = {},
  ): Promise<Message[]> {
    const start = Math.max(0, Math.min(range.start, messages.length));
    const end = Math.max(start, Math.min(range.end, messages.length));
    if (!this.summarizeFn || end - start < 1) return messages;

    const window = messages.slice(start, end);
    // Feed a prior anchored summary back so the LLM merge-updates rather than
    // re-summarizes from scratch, matching the rolling-summary behavior of
    // trySummaryCompact() — but ONLY when that anchored summary sits inside
    // the window being replaced. A summary inside [start, end) is about to be
    // overwritten by this call, so it must be merged in or its content is
    // lost. A summary OUTSIDE the window belongs to a different, untouched
    // span and must NOT be merged in: doing so (via `?? this.lastSummary`,
    // which is a single most-recent-summary carryover with no span
    // awareness) made every subsequent range archive fold in the text of
    // every prior one, so N archived spans produced N copies of the same
    // growing summary instead of N independent summaries.
    const priorSummary = extractAnchoredSummary(window);
    // As in trySummaryCompact: engine context is not summarized.
    const prompt = buildSummarizationPrompt(withoutContextMessages(window), priorSummary);
    const summary = await this.summarizeFn(prompt, opts.signal);
    if (!summary || summary.length <= 50) return messages;

    this.lastSummary = summary;
    const summaryMessage = buildAnchoredSummaryMessage(summary, {
      ...(this.transcriptPath ? { transcriptPath: this.transcriptPath } : {}),
      referencedFiles: extractReferencedFilePaths(window),
    });
    const before = this.estimateTokensHybrid(messages);
    const out = [...messages.slice(0, start), summaryMessage, ...messages.slice(end)];
    const after = this.estimateTokensHybrid(out);
    this.reportCompact({ strategy: "range", before, after, historyChanged: true });
    return out;
  }

  /**
   * Persist large tool_result blocks to disk and replace them with a
   * preview + filepath. No-op when transcript path hasn't been set
   * (e.g. unit tests that exercise compaction directly without a session).
   */
  private persistLargeToolResults(messages: Message[]): Message[] {
    if (!this.toolResultsDir) return messages;
    if (!this.replacementState) {
      this.replacementState = createContentReplacementState();
    }
    return applyToolResultPersistence(messages, {
      perResultThreshold: this.config.maxToolResultChars,
      perResultTokenLimit: this.config.toolOutputTokenLimit,
      perMessageTokenLimit: this.config.toolMessageTokenLimit,
      toolResultsDir: this.toolResultsDir,
      state: this.replacementState,
      onPersist: (info) => {
        logger.info("context.tool_result_persisted", info);
      },
    });
  }

  /**
   * Truncate oversized tool results in messages.
   */
  private truncateToolResults(messages: Message[]): Message[] {
    const schemaResultIds = toolSchemaResultIds(messages);
    const budget = {
      maxChars: this.config.maxToolResultChars,
      maxTokens: this.config.toolOutputTokenLimit,
    };

    const result = messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg;

      // Per-message flag: a truncation in an earlier message must not force
      // later, unchanged messages to be spread-copied.
      let messageModified = false;
      const newContent = msg.content.map((block) => {
        if (block.type !== "tool_result" || schemaResultIds.has(block.tool_use_id ?? ""))
          return block;
        const text = toolResultText(block.content);
        if (text === undefined) return block;
        const truncated = createToolTextReplacement(block.content, budget);
        if (truncated.text === text) return block;
        messageModified = true;
        return {
          ...block,
          content: replaceToolResultText(block.content, truncated.text, truncated.parts),
        };
      });

      return messageModified ? { ...msg, content: newContent } : msg;
    });

    return result;
  }

  /**
   * Reactive compaction check — call during streaming to detect if
   * token usage is approaching the limit mid-turn.
   * Returns true if emergency compaction should be triggered.
   */
  shouldReactiveCompact(messages: Message[], currentResponseTokens: number): boolean {
    const msgTokens = this.estimateTokensHybrid(messages);
    const total = msgTokens + currentResponseTokens;
    // Trigger at the same gate as the emergency tier — keeps the streaming
    // reactive check aligned with the post-turn ladder.
    return total > this.config.maxTokens * this.config.summarizeAtRatio;
  }

  /**
   * Check if context is approaching limits.
   */
  checkLimits(messages: Message[]): {
    tokens: number;
    ratio: number;
    needsCompact: boolean;
    needsEmergency: boolean;
    promptTokensSource: PromptTokenSource;
    promptTokensConfidence: PromptTokenConfidence;
  } {
    const estimate = this.estimateTokensHybridInfo(messages);
    const tokens = estimate.tokens;
    const ratio = tokens / this.config.maxTokens;
    return {
      tokens,
      ratio,
      needsCompact: ratio >= this.config.compactAtRatio,
      needsEmergency: ratio >= this.config.summarizeAtRatio,
      promptTokensSource: estimate.source,
      promptTokensConfidence: estimate.confidence,
    };
  }
}
