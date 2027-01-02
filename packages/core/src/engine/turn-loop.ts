import { recordResponsePromptCache } from "../cost-ledger/context.js";
import type { PromptCacheUsageDiagnostic } from "../cost-ledger/types.js";
import { assistantHistoryContent } from "./assistant-history-content.js";
import {
  resolveModelToolCalls,
  orderModelToolResults,
} from "../tool-system/resolve-model-tool-call.js";
/**
 * Turn loop — state machine implementation.
 *
 * Following Claude Code's po_() pattern:
 * pre_check → model_call → post_check → tool_exec → context_mgmt → hook_notify → next turn
 */

import { randomUUID } from "node:crypto";
import { ModelRequestBoundaryError } from "../model-request-boundary/context.js";
import type {
  Message,
  StreamCallback,
  TerminalReason,
  ContentBlock,
  ToolCall,
  ToolResult,
  LLMResponse,
  TokenUsage,
  ContextUsageAnchor,
  TurnCompletionKind,
  TurnOutcome,
} from "../types.js";
import type { SteerItem } from "./steer-queue.js";
import type { DirectionEnvelope } from "../tool-system/builtin/agent-notifications.js";
import { buildAgentDirectionMessage } from "../tool-system/builtin/agent-notifications.js";
import type { LiveChildState } from "../tool-system/builtin/agent-registry.js";
import { newTurnId } from "./turn-state.js";
import { outputUserMessage } from "./run-output-user-message.js";
import { measureRequestContext } from "./request-context-sizes.js";
import { toolSchemaDigest } from "../tool-system/tool-surface-generations.js";
import { ModelFacade, type ModelCallRecordingOptions } from "./model-facade.js";
import { formatFriendlyError } from "./friendly-error.js";
import { ToolExecutor } from "../tool-system/executor.js";
import { ContextManager } from "../context/manager.js";
import type { SessionContextNotes } from "../context/notes.js";
import { projectLookupHistory, restoreLookupHistory } from "../context/lookup-history.js";
import { HookRegistry } from "../hooks/registry.js";
import type { HookEventName, HookResult } from "../hooks/events.js";
import type { GoalJudgeRuntimeContext } from "../hooks/goal-stop-hook.js";
import { buildGoalJudgeRuntimeContext } from "./goal-judge-context.js";
import { turnModel } from "../model-catalog/turn-model.js";
import {
  hashPromptMessages,
  type DescribePromptCacheHead,
  type PromptCacheDiagnosticSample,
  type PromptCacheRequestSections,
  type PromptMessageDigest,
} from "./prompt-cache-diagnostics.js";
import { wrapHookMessages } from "../hooks/inject.js";
import { Transcript } from "../session/transcript.js";
import { ContextLimitError, LLMQuotaError } from "../exceptions.js";
import { logger } from "../logging/logger.js";
import { checkTokenBudget, createBudgetTracker } from "./token-budget.js";
import { StreamingToolQueue } from "./streaming-tool-queue.js";
import { resolveStablePrefixMessageCount } from "./stable-prefix.js";
import { estimateTokens } from "../context/compaction.js";
import { ImageHistoryWindow } from "../context/image-history-window.js";
import { patchOrphanedToolUses } from "./patch-orphaned-tools.js";
import {
  ModelAttemptBudgetError,
  constrainModelBudget,
  type RunModelBudget,
} from "../llm/model-attempt-budget.js";
import { classifyStop, isTruncatedStop, modelStepStatus } from "../llm/stop-reason.js";
import { isAbortError, isClientError } from "../llm/client-base.js";
import { crossedReactiveThreshold } from "./reactive-threshold.js";
import { COMPLETE_GOAL_TOOL_NAME } from "../tool-system/builtin/complete-goal.js";
import {
  contextMessageMark,
  goalJudgeConversation,
  isRunContextReminder,
  type HookReminderEventData,
} from "../session/context-messages.js";
import { notePromptPrefixRewrite, notePromptRequest } from "../utils/prompt-prefix-events.js";
import { usesExplicitCacheMarkers } from "../llm/providers/openai-cache-content.js";
import { recoverFromContextLimit, type ContextLimitRecovery } from "./context-limit-recovery.js";
import { persistContextReminder, RUN_LIMIT_REMINDERS } from "./context-reminders.js";
import { ReplyProgress, UNFINISHED_REPLY_REMINDER } from "./reply-progress.js";
import {
  persistRemindersBeforeCheckpoint,
  withoutCheckpointDuplicates,
} from "./rollover-context.js";
import { CANCEL_GOAL_TOOL_NAME } from "../tool-system/builtin/cancel-goal.js";
import {
  redactSensitiveToolResultsInMessages,
  SENSITIVE_TOOL_RESULT_PLACEHOLDER,
  toolResultForDisplay,
  toolResultTranscriptText,
  toolResultsForDisplay,
} from "../tool-system/tool-result-redaction.js";
import {
  addTokenUsage,
  cacheHitRateFromUsage,
  cumulativeCacheHitRate,
  type CumulativeUsageCounters,
} from "../session/usage.js";
import {
  type GoalConfig,
  type GoalBudgetTracker,
  type GoalExtension,
  type GoalTerminationReason,
  createGoalBudgetTracker,
  recordGoalUsage,
  goalBudgetTerminationReason,
  applyGoalExtension,
  extendGoalLimit,
  limitProximity,
  isSameGoalVersion,
  normalizeGoal,
  GOAL_DEFAULT_MAX_STOP_BLOCKS,
} from "../goal/lifecycle.js";

export interface TurnLoopConfig {
  modelBudget?: RunModelBudget;
  pendingHostInput?: import("./run-types.js").EngineRunOptions["pendingHostInput"];
  maxTurns: number;
  maxToolCallsPerTurn: number;
  tokenBudget?: number;
  onStream?: StreamCallback;
  signal?: AbortSignal;
  /**
   * Image-bearing messages added for the current request and not yet consumed
   * by the model. TurnLoop retains recent pixels within a bounded request,
   * count and byte window, then replaces them with reloadable placeholders.
   */
  freshImageMessages?: Iterable<Message>;
  /** The model client stopped sending explicit cache breakpoints mid-run. */
  onPromptCacheFallback?: () => void;
  /** Request-only profile data. Never insert it into the managed history. */
  requestContext?: { prefix?: Message; beforeInput?: Message };
  /** First message this run added to the history; see engine/stable-prefix.ts. */
  runStartMessage?: Message;
  /**
   * The run started on a cold prompt cache with a notes context: switch to an
   * unused continuation note before the first request once the context holds
   * at least this many tokens (RunBehaviorProfile.notesRolloverWhenColdTokens).
   */
  coldNotesRolloverTokens?: number;
  /**
   * Called before every model request, after context management. The engine
   * appends the run's context-ledger snapshot here when a rewrite dropped it
   * from `messages` (it is ordinary history otherwise; nothing is appended).
   */
  syncRunContext?: (messages: Message[]) => void;
  /** Current instructions and lifecycle hooks, reattached after a notes transition. */
  retainedContextMessages?: readonly Message[];
  /**
   * Fired after each turn boundary is recorded. Lets the engine flush an
   * up-to-date snapshot to state.json mid-run, so a long run doesn't leave
   * the on-disk turnCount/status frozen at the last completion.
   */
  onTurnBoundary?: (turnCount: number) => void;
  /**
   * Goal mode: the normalized GoalConfig (objective + optional token/time
   * budgets), passed to on_stop handlers via ctx.data.goal so the
   * GoalStopHook can judge completion. The run-scoped budget tracker reads
   * the budgets to force-stop an unattended run. Undefined when no goal is
   * set (on_stop still fires but built-in Goal handler is a no-op without it).
   */
  goal?: GoalConfig;
  /**
   * Max consecutive times an on_stop handler may block termination before
   * the loop forces a stop, mirroring Claude Code's stop-hook block cap.
   * Resets to 0 whenever a turn completes without being blocked. Defaults
   * to GOAL_DEFAULT_MAX_STOP_BLOCKS. Independent of maxTurns, which still
   * bounds total turns.
   */
  maxStopBlocks?: number;
}

export interface CtxOverheadStore {
  /** Tokens for system prompt + tool defs, derived from provider's promptTokens. */
  get(sid: string): number;
  set(sid: string, tokens: number): void;
}

export interface TurnLoopDeps {
  contextSizeDiagnostic?: { event: string; runId?: string };
  model: ModelFacade;
  toolExecutor: ToolExecutor;
  contextManager: ContextManager;
  contextNotes?: SessionContextNotes;
  historyLookupTools?: ReadonlySet<string>;
  localToolSummaryLabels?: ReadonlyMap<string, string>;
  hooks: HookRegistry;
  transcript: Transcript;
  systemPrompt: string;
  getSystemPrompt?: (tools: import("../types.js").ToolDefinition[]) => Promise<string>;
  describePromptCacheHead?: DescribePromptCacheHead;
  tools: import("../types.js").ToolDefinition[];
  /** One frozen active snapshot per model step, including retries and continuation. */
  getTools?: () => import("../types.js").ToolDefinition[];
  runToolSurface?: import("../tool-system/run-tool-surface.js").RunToolSurface;
  /** Complete eligibility metadata, including deferred sensitive-result tools. */
  getEligibleTools?: () => readonly import("../types.js").ToolDefinition[];
  /** Per-sid overhead cache so the ctx bar doesn't drop between turns. */
  ctxOverheadStore: CtxOverheadStore;
  /** Current session id, used to key the overhead store. */
  sessionId: string;
  /** Input display paths use the same workspace as attachment preparation. */
  cwd?: string;
  /**
   * Carried into every hook emit's `ctx.data.isSubAgent` so handlers can
   * skip noisy injections for spawned children. Set by Engine from
   * EngineConfig.isSubAgent (engine.ts:119).
   */
  isSubAgent?: boolean;
  /**
   * Reads/clears the most recent compaction event emitted by
   * ContextManager since the last call. Returns `null` if no compaction
   * fired since the previous check. The Engine wires this up so the
   * turn loop can `post_compact` emit + inject hook messages without
   * the ContextManager itself depending on HookRegistry.
   */
  consumePendingCompactInfo?: () => {
    strategy: string;
    before: number;
    after: number;
  } | null;
  /**
   * Records one LLM response into the session-monotonic cumulative counters.
   * Returns the updated counters so usage_update can carry both metric scopes.
   */
  recordCumulativeUsage?: (usage: TokenUsage) => CumulativeUsageCounters;
  /** Child-only billed usage delta for structured progress accounting. */
  onAgentUsage?: (usage: TokenUsage) => void;
  /**
   * Lightweight per-session prompt-cache diagnostic, owned by Engine because it
   * needs memory across TurnLoop instances.
   */
  recordCacheReadDiagnostics?: (
    sample: PromptCacheDiagnosticSample,
  ) => PromptCacheUsageDiagnostic["drop"] | void;
  /** Persist the latest context-estimation anchor derived from provider usage. */
  recordContextUsageAnchor?: (anchor: ContextUsageAnchor) => void;
  /**
   * Reads/clears any user messages queued for THIS session via the steering
   * channel (Engine.enqueueSteer) while a run is in flight. Consumed at the top
   * of each turn so the messages join the next LLM request WITHOUT aborting the
   * current run — the "不打断、步间隙注入" path (vs the relay abort+resend).
   * Returns [] when nothing is queued. Wired by Engine; absent in standalone
   * tests (turn loop tolerates undefined).
   */
  consumeSteer?: (source?: "normal_step" | "finalize_backfill") => SteerItem[];
  /** Child-only mailbox drain; separate from user steering for provenance/consent. */
  consumeAgentDirections?: () => DirectionEnvelope[];
  /** Exposes semantic model/tool boundaries to the bound live child supervisor. */
  onAgentControlState?: (state: LiveChildState) => void;
  /** Confirms that specific envelopes reached messages + persisted provenance. */
  onAgentDirectionsDelivered?: (envelopeIds: string[]) => void;
  /** Restore steer items whose model-facing content could not be prepared. */
  restoreSteer?: (items: SteerItem[]) => void;
  /** Build model-facing content for a queued steer item, including attachments. */
  buildSteerUserMessageContent?: (
    item: SteerItem,
  ) => string | ContentBlock[] | Promise<string | ContentBlock[]>;
  /**
   * Execution-level idempotency guard for host-supplied user/steer intents.
   * Returns false only when a present clientMessageId has already entered this
   * run or the persisted transcript. Messages without an id bypass this guard.
   */
  claimClientMessageId?: (clientMessageId: string, source: "steer") => boolean;
  /** Release a steer id reservation when preparation fails before persistence. */
  releaseClientMessageId?: (clientMessageId: string) => void;
  /** Make tools launched after an injected steer attribute side effects to that steer. */
  setOriginClientMessageId?: (clientMessageId: string | undefined) => void;
  /**
   * Terminally clear this session's persisted goalLifecycle and drop
   * the in-flight goal-stop hook, so complete_goal/cancel_goal both stop the
   * current run AND prevent the goal from re-inheriting on the next bare send.
   * Wired by Engine (delegates to Engine.clearGoal for the running session);
   * absent in standalone tests (turn loop tolerates undefined — the local
   * goalTracker short-circuit still stops the run).
   */
  /** Return false when the durable transition failed; the loop must keep driving. */
  clearPersistedGoal?: (reason: "completed" | "cancelled") => boolean | void;
  /**
   * Private Goal-judge evidence seam. Engine stores this snapshot in the
   * built-in judge closure; it is never added to the public on_stop context.
   */
  publishGoalJudgeContext?: (context: GoalJudgeRuntimeContext) => void;
  /** Called before each model request; advances ToolContext.modelStep. */
  onModelStep?: () => void;
  /** Whether a trusted tool has a specific run boundary pending (not cleared). */
  peekToolRunYield?: (reason: import("../tool-system/context.js").ToolRunYieldReason) => boolean;
  /** Consume a specific pending run boundary and obtain its receipt when durable. */
  consumeToolRunYield?: (
    reason: import("../tool-system/context.js").ToolRunYieldReason,
  ) => import("../tool-system/context.js").ToolRunYieldReceipt;
}

export interface TurnLoopResult {
  text: string;
  reason: TerminalReason;
  messages: Message[];
  /** Goal-specific forced terminal outcome; public TerminalReason stays stable. */
  goalTermination?: GoalTerminationReason;
  /** Stop-block round captured before the loop resets its per-approach counter. */
  goalTerminationRound?: number;
  /** Exceptional completed-run boundary; absent means an ordinary final answer. */
  completionKind?: TurnCompletionKind;
  backgroundWaitId?: string;
  /** Safe provider failure category, never the provider's response text. */
  modelFailure?: "quota";
  modelStop?: TurnOutcome["modelStop"];
}

/**
 * 把一个 ToolResult 映射成发给 LLM 的 tool_result ContentBlock。
 * 有 contentBlocks(view_image 的图片块)就原样用作 content;否则
 * 用文本(成功用 result,失败用 "Error: ...")。抽成纯函数以便单测。
 */
export function toolResultToBlock(result: ToolResult): ContentBlock {
  const block: ContentBlock = {
    type: "tool_result",
    tool_use_id: result.id,
    content: result.error
      ? `Error: ${result.error}`
      : (result.contentBlocks ?? result.result ?? "(no output)"),
  };
  if (result.isError || result.error) block.is_error = true;
  return block;
}

export class TurnLoop {
  private turnCount = 0;
  /** The model last asked for, and the one last published as `turn_model`. */
  private modelNoted?: { asked: string; noted: string };
  private modelStepTools: import("../types.js").ToolDefinition[] | undefined;
  private modelStepBehaviorToolNames: readonly string[] | undefined;

  private get currentTools(): import("../types.js").ToolDefinition[] {
    return this.modelStepTools ?? this.deps.tools;
  }
  /** Tool IDs already emitted as tool_use_start during streaming (to avoid duplicates). */
  private streamedToolIds = new Set<string>();
  private readonly reply = new ReplyProgress();
  /** Hash chain of the latest primary/continuation request, taken at dispatch. */
  private lastRequestMessageChain?: PromptMessageDigest[];
  private lastRequestSections?: PromptCacheRequestSections;
  /**
   * Turn-scoped child logger set at the top of each loop iteration. Class
   * methods invoked inside the iteration (callModelWithFallback,
   * executeToolCall, ...) read it instead of using the root `logger`, so
   * every line they write is tagged with the current turn/turnId.
   */
  private currentTurnLog: ReturnType<typeof logger.child> = logger;

  /** Last emitted ctx token estimate; used to skip no-op usage_update events. */
  private lastCtxEmit = -1;
  /**
   * One user submission's usage across all model/tool steps and continuations.
   * Engine creates a fresh loop per submission, but may re-enter this instance
   * to drain background completions within the same run, so run() must retain it.
   */
  private currentRunUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  private currentCumulativeUsage: CumulativeUsageCounters | undefined;
  private readonly sensitiveToolResultRedactions = new Map<string, string>();
  private readonly imageHistory = new ImageHistoryWindow();
  /** Last outer-loop turn for which the model returned a complete response. */
  private lastCompletedModelTurn = 0;
  /** Last model turn whose transcript/persistence boundary was finalized. */
  private lastFinalizedTurn = 0;
  /**
   * Wall time of the latest model-turn close (durable turn_boundary append +
   * the host's onTurnBoundary persistence). Runs after the step's tool batch,
   * outside turn.gap_timing's window, so the next step reports it there and
   * the engine reports the final one in engine.finalize_timing.
   */
  private turnBoundaryMs: number | undefined;

  /**
   * Consecutive on_stop blocks (Goal mode kept the agent going). Reset to 0
   * on any unblocked completion. When it reaches config.maxStopBlocks the
   * loop forces a stop so a stuck goal can't loop forever.
   */
  private stopBlockCount = 0;
  /**
   * Run-scoped goal budget tracker (Goal mode). Hoisted to an instance field
   * (not a run() local) so extend() can bump its budgets mid-run. Null when no
   * goal or between runs.
   */
  private goalTracker: GoalBudgetTracker | null = null;

  /**
   * Whether an approaching_limit marker was already emitted for the current
   * ceiling. Reset when the run advances past the moment (a fresh extension, or
   * the goal completing) so the next approach re-announces. Prevents the marker
   * being re-emitted every turn while still within the approach threshold.
   */
  private approachAnnounced = false;
  /** Extensions this run already took. A lost answer makes the user ask again. */
  private readonly extensions = new Set<string>();
  /** Latest coalesced Goal edit/resume reminder, consumed at a safe point. */
  private pendingGoalControlMessage: { goalId?: string; revision?: number; text: string } | null =
    null;
  /** Pause/delete requested while a Goal run is in flight. The current
   * model/tool step is allowed to settle, then the loop stops before starting
   * another model request. */
  private goalControlStopRequested = false;
  /** Auxiliary tool-summary calls started by this loop and revoked by Goal pause/delete. */
  private readonly activeToolSummaryControllers = new Set<AbortController>();

  /**
   * Apply a user goal edit/pause/resume to the live loop. Passing undefined
   * pauses goal-driving at the next step boundary; a goal value resumes it.
   * Usage accumulated before an edit is retained, while a pause/resume starts
   * a fresh run-scoped budget window (matching a later persisted resume).
   */
  updateGoal(
    goal: GoalConfig | undefined,
    controlMessage?: string,
    limits?: { maxTurns?: number; maxStopBlocks?: number },
  ): void {
    const normalized = normalizeGoal(goal);
    if (!normalized) {
      this.config = { ...this.config, goal: undefined };
      this.goalTracker = null;
      this.pendingGoalControlMessage = null;
      this.goalControlStopRequested = true;
      for (const controller of this.activeToolSummaryControllers) controller.abort();
      this.activeToolSummaryControllers.clear();
      this.stopBlockCount = 0;
      this.approachAnnounced = false;
      return;
    }
    const next = { ...normalized, goalId: normalized.goalId ?? randomUUID() };
    const wasPaused = !this.config.goal;
    const preservesRunBudget = !wasPaused && this.goalTracker?.goal.goalId === next.goalId;
    if (preservesRunBudget && this.goalTracker) {
      // Edits change the persisted objective, not this run's user-extended caps.
      next.tokenBudget = this.goalTracker.goal.tokenBudget;
      next.timeBudgetMs = this.goalTracker.goal.timeBudgetMs;
    }
    this.config = {
      ...this.config,
      goal: next,
      ...(typeof limits?.maxTurns === "number" && limits.maxTurns > 0
        ? { maxTurns: Math.max(this.config.maxTurns, Math.floor(limits.maxTurns)) }
        : {}),
      ...(typeof limits?.maxStopBlocks === "number" && limits.maxStopBlocks > 0
        ? {
            maxStopBlocks: preservesRunBudget
              ? Math.max(
                  this.config.maxStopBlocks ?? GOAL_DEFAULT_MAX_STOP_BLOCKS,
                  Math.floor(limits.maxStopBlocks),
                )
              : Math.floor(limits.maxStopBlocks),
          }
        : {}),
    };
    this.goalControlStopRequested = false;
    this.pendingGoalControlMessage = controlMessage?.trim()
      ? { goalId: next.goalId, revision: next.revision, text: controlMessage.trim() }
      : null;
    if (this.goalTracker && !wasPaused) this.goalTracker.goal = next;
    else this.goalTracker = createGoalBudgetTracker(next, Date.now());
    this.stopBlockCount = 0;
    this.approachAnnounced = false;
  }

  /**
   * Extend the in-flight run's limits (TODO 3.1 — 运行中续轮/加预算). Mutates
   * the maxTurns ceiling, the maxStopBlocks cap, and/or the live goal budgets;
   * the loop re-reads all of them each turn so the change takes effect on the
   * next iteration. No-op for fields not supplied. Returns the resulting
   * effective limits.
   */
  extend(opts: GoalExtension): {
    maxTurns: number;
    tokenBudget?: number;
    timeBudgetMs?: number;
    maxStopBlocks: number;
  } {
    const { operationId } = opts;
    if (operationId !== undefined) {
      if (this.extensions.has(operationId)) return this.extend({});
      this.extensions.add(operationId);
    }
    const previousMaxTurns = this.config.maxTurns;
    const previousTokenBudget = this.goalTracker?.goal.tokenBudget;
    const previousTimeBudgetMs = this.goalTracker?.goal.timeBudgetMs;
    const elapsedMs = this.goalTracker ? Date.now() - this.goalTracker.startedAtMs : 0;
    const next = applyGoalExtension(
      this.config.maxTurns,
      this.goalTracker?.goal,
      this.goalTracker?.tokensUsed ?? 0,
      elapsedMs,
      opts,
    );
    this.config = { ...this.config, maxTurns: next.maxTurns };
    if (this.goalTracker) {
      // Replace the goal object rather than mutating its fields: the tracker's
      // goal may be a shared/frozen reference, and goalBudgetExceeded reads
      // tracker.goal.{tokenBudget,timeBudgetMs} live, so a fresh object with the
      // new caps takes effect on the next turn either way.
      this.goalTracker.goal = {
        ...this.goalTracker.goal,
        tokenBudget: next.tokenBudget,
        timeBudgetMs: next.timeBudgetMs,
      };
    }
    // Raise the consecutive-stop-block cap — for a re-blocked goal this is the
    // limit that actually bites, so an extend that only bumped maxTurns/budgets
    // couldn't keep it going. Resolve the current cap the same way the loop does.
    const curCap = this.config.maxStopBlocks ?? GOAL_DEFAULT_MAX_STOP_BLOCKS;
    const nextCap = extendGoalLimit(curCap, opts.addStopBlocks);
    this.config = { ...this.config, maxStopBlocks: nextCap };

    // ANY extension resets the consecutive stop-block streak: the user just
    // asked to keep going, so a goal that was repeatedly re-blocked shouldn't be
    // immediately re-capped. (Previously only addTurns reset it, leaving a
    // budget-only extension unable to un-stick a capped goal.)
    const extended =
      next.maxTurns !== previousMaxTurns ||
      nextCap !== curCap ||
      next.tokenBudget !== previousTokenBudget ||
      next.timeBudgetMs !== previousTimeBudgetMs;
    if (extended) {
      this.stopBlockCount = 0;
      // Let the next approach re-announce against the raised ceilings.
      this.approachAnnounced = false;
    }
    return { ...next, maxStopBlocks: nextCap };
  }

  /**
   * Private Goal-judge accounting seam. Judge calls bypass ModelFacade, so the
   * Engine forwards their provider usage here while the run-scoped tracker is
   * live. The returned reason lets the hook suppress verdict side effects when
   * this very request crossed a hard token/time budget.
   */
  recordGoalJudgeUsage(
    usage: TokenUsage | undefined,
  ):
    | Extract<GoalTerminationReason, "token_budget_exhausted" | "time_budget_exhausted">
    | undefined {
    if (!this.goalTracker) return undefined;
    if (usage) {
      recordGoalUsage(this.goalTracker, (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0));
    }
    return goalBudgetTerminationReason(this.goalTracker, Date.now());
  }

  /**
   * Goal mode only: if the run is nearing EITHER stop ceiling (maxTurns or
   * maxStopBlocks) and we haven't announced it yet, emit one approaching_limit
   * marker so the UI can offer a "再续" button while the run is still live.
   * Watches both limits because a re-blocked goal hits the stop-block cap long
   * before maxTurns. Idempotent within an approach window via approachAnnounced.
   */
  private maybeAnnounceApproachingLimit(): void {
    if (!this.config.goal || this.approachAnnounced) return;
    const cap = this.config.maxStopBlocks ?? GOAL_DEFAULT_MAX_STOP_BLOCKS;
    const prox = limitProximity(this.turnCount, this.config.maxTurns, this.stopBlockCount, cap);
    if (!prox.approaching) return;
    this.approachAnnounced = true;
    this.config.onStream?.({
      type: "goal_progress",
      goalId: this.config.goal.goalId,
      revision: this.config.goal.revision,
      status: "approaching_limit",
      round: this.stopBlockCount,
      turnsRemaining: prox.turnsRemaining,
      stopBlocksRemaining: prox.stopBlocksRemaining,
      nearest: prox.nearest,
    });
  }

  constructor(
    private readonly deps: TurnLoopDeps,
    // Not readonly: extend() bumps maxTurns mid-run (TODO 3.1), and the
    // constructor below rewrites onStream. The loop reads config fields fresh
    // each turn so mutations take effect on the next iteration.
    private config: TurnLoopConfig,
  ) {
    const normalizedGoal = normalizeGoal(this.config.goal as GoalConfig | string | undefined);
    if (normalizedGoal) {
      this.config = {
        ...this.config,
        goal: { ...normalizedGoal, goalId: normalizedGoal.goalId ?? randomUUID() },
      };
    } else if (this.config.goal !== undefined) {
      this.config = { ...this.config, goal: undefined };
    }
    for (const msg of this.config.freshImageMessages ?? []) {
      this.imageHistory.track(msg);
    }

    // Wrap onStream so a single throwing handler can't silently break
    // the channel for the rest of the run. A 2026-05-25 incident saw a
    // sub-agent's events stop reaching the renderer ~23s into its run —
    // the engine kept executing tools, but every subsequent stream emit
    // was happening into a dead pipe. With this guard the failure shows
    // up in ~/.code-shell/logs/engine-*.log with the offending event
    // type, instead of presenting as a frozen UI.
    //
    // We replace `config.onStream` so the wrap covers BOTH direct calls
    // (`this.config.onStream?.({...})` inside this class) AND places
    // where the reference is passed onward (ModelFacade, StreamingToolQueue).
    if (this.config.onStream) {
      const inner = this.config.onStream;
      this.config = {
        ...this.config,
        onStream: (event) => {
          try {
            inner(event);
          } catch (err) {
            // Use root logger, not currentTurnLog — this can fire from
            // outside a turn iteration (e.g. ModelFacade after run() resolves).
            logger.warn("stream.handler_threw", {
              eventType: (event as { type?: string }).type,
              error: (err as Error).message,
              stack: (err as Error).stack?.split("\n").slice(0, 4).join("\n"),
            });
          }
        },
      };
    }
  }

  /**
   * Emit a lifecycle hook with isSubAgent + sessionId auto-merged into data.
   * Returns the aggregated HookResult so callers can consume `messages` /
   * `decision` / `stop`. Use this instead of `deps.hooks.emit` directly so
   * every emit carries the same context envelope.
   */
  /**
   * Persist a turn_stopped marker on a user Stop so a resume can rebuild the
   * renderer's "你在 Ns 后停止了" line (the in-memory turn_end is lost on reload,
   * which makes the interrupted turn fold behind the process-card header).
   * Skipped for sub-agents — their signal.aborted is usually a parent abort,
   * not a user Stop, and sub-agent turns aren't shown as interruptible. The
   * underlying append is idempotent, so calling this at several abort returns
   * for one Stop still writes a single marker.
   */
  private markStopped(): void {
    if (this.deps.isSubAgent === true) return;
    this.deps.transcript.appendTurnStopped();
  }

  /**
   * Close one completed model turn exactly once. The transcript boundary must
   * be durable before the Engine flushes usage, heartbeat, and turnCount via
   * onTurnBoundary, so crash recovery never folds two assistant responses into
   * the same transcript turn or observes state ahead of the transcript.
   */
  private takeBackgroundWait() {
    const receipt = this.deps.consumeToolRunYield?.("background_notification");
    if (!receipt) return;
    return {
      completionKind: "background_wait" as const,
      ...(typeof receipt === "object" && { backgroundWaitId: receipt.waitId }),
    };
  }

  private finalizeModelTurn(): void {
    if (
      this.lastCompletedModelTurn !== this.turnCount ||
      this.lastFinalizedTurn === this.turnCount
    ) {
      return;
    }
    this.lastFinalizedTurn = this.turnCount;
    const startedAt = performance.now();
    this.deps.transcript.appendTurnBoundary();
    this.config.onTurnBoundary?.(this.turnCount);
    this.turnBoundaryMs = Math.round(performance.now() - startedAt);
  }

  /** Duration of the most recent model-turn close; undefined before the first one. */
  get lastTurnBoundaryMs(): number | undefined {
    return this.turnBoundaryMs;
  }

  /** Applies only replacements that cannot wait for the rewrite gate (image-history-window.ts). */
  private prepareMessagesForModel(messages: Message[]): Message[] {
    return this.logImageDowngrade(this.imageHistory.prepare(messages));
  }

  private logImageDowngrade(result: {
    messages: Message[];
    replacedCount: number;
    forced: boolean;
  }): Message[] {
    if (result.replacedCount > 0) {
      if (result.forced) notePromptPrefixRewrite(this.deps.sessionId, "image_batch");
      this.currentTurnLog.info("context.image_payload_downgrade", {
        cat: "context",
        images: result.replacedCount,
        forced: result.forced,
        pendingFresh: this.imageHistory.hasFreshImages,
      });
    }
    return result.messages;
  }

  private observePromptCacheFallback(): void {
    const onFallback = this.config.onPromptCacheFallback;
    if (onFallback === undefined) return;
    const strategy = this.deps.model.getEffectivePromptCacheStrategy?.();
    if (strategy === undefined || usesExplicitCacheMarkers(strategy)) return;
    this.config = { ...this.config, onPromptCacheFallback: undefined };
    onFallback();
  }

  private noteReminderIssued = false;
  private coldRolloverChecked = false;
  private readonly retainedHookMessages = new Map<string, Message>();
  private readonly pendingContextReminders = new Map<string, Message>();

  private appendContextReminder(
    messages: Message[],
    message: Message,
    retainForRun = false,
    reminder?: HookReminderEventData,
  ): void {
    messages.push(message);
    persistContextReminder(this.deps.transcript, message, reminder);
    if (!this.deps.contextNotes) return;
    const target = retainForRun ? this.retainedHookMessages : this.pendingContextReminders;
    target.set(JSON.stringify(message), message);
  }

  private appendRunReminder(messages: Message[], content: string): void {
    this.appendContextReminder(messages, { role: "user", content }, false, {
      expiresWithRun: true,
    });
  }

  /** Called only before a model step or after every result in a tool batch is recorded. */
  private applyNotesRollover(messages: Message[]): Message[] {
    const notes = this.deps.contextNotes;
    if (
      !notes ||
      !notes.hasPendingRollover() ||
      this.imageHistory.hasFreshImages ||
      this.sensitiveToolResultRedactions.size > 0
    ) {
      return messages;
    }
    if (this.config.signal?.aborted || this.goalControlStopRequested) return messages;
    const liveContent = new Set(messages.map((message) => JSON.stringify(message)));
    for (const key of this.retainedHookMessages.keys()) {
      if (!liveContent.has(key)) this.retainedHookMessages.delete(key);
    }
    const retainedByContent = new Map(
      [
        ...(this.config.retainedContextMessages ?? []),
        ...this.retainedHookMessages.values(),
        ...this.pendingContextReminders.values(),
      ].map((message) => [JSON.stringify(message), message]),
    );
    const candidates = [...retainedByContent.values()];
    const checkpoint = notes.applyRollover(messages, candidates);
    if (!checkpoint) return messages;
    const retained = withoutCheckpointDuplicates(candidates, checkpoint);
    persistRemindersBeforeCheckpoint(this.deps.transcript, retained);
    const managed = [...retained, ...checkpoint];
    this.deps.contextManager.recordNotesCompaction(messages, managed);
    this.noteReminderIssued = false;
    return managed;
  }

  private async manageContextMessages(messages: Message[]): Promise<Message[]> {
    messages = this.applyNotesRollover(messages);
    const notes = this.deps.contextNotes;
    const coldThreshold = this.config.coldNotesRolloverTokens;
    if (notes && coldThreshold !== undefined && !this.coldRolloverChecked) {
      // Only before the first request of a cold run: later steps are warm.
      this.coldRolloverChecked = true;
      if (this.deps.contextManager.checkLimits(messages).tokens >= coldThreshold) {
        try {
          notes.requestRollover();
          messages = this.applyNotesRollover(messages);
        } catch {
          // No unused note: keep the full context.
        }
      }
    }
    if (notes) {
      const limits = this.deps.contextManager.checkLimits(messages);
      if (limits.needsCompact) {
        try {
          notes.requestRollover();
          messages = this.applyNotesRollover(messages);
        } catch {
          // No usable note (or it was already consumed): existing summary is the fallback.
        }
      }
      const nearBudget = this.deps.contextManager.shouldPrepareNote(messages);
      if (!nearBudget) this.noteReminderIssued = false;
      const surface = this.deps.runToolSurface;
      const canSaveNotes =
        surface !== undefined
          ? surface.isEligible("SaveContextNote") &&
            (surface.isCallable("SaveContextNote") || surface.isCallable("ToolSearch"))
          : this.deps.tools.some((tool) => tool.name === "SaveContextNote");
      if (nearBudget && !this.noteReminderIssued && canSaveNotes) {
        const loadNoteTool =
          surface && !surface.isCallable("SaveContextNote")
            ? ' First load SaveContextNote with ToolSearch query "select:SaveContextNote".'
            : "";
        const budgetReminder: Message = {
          role: "user",
          content: `<system-reminder>Context budget is running low.${loadNoteTool} Use SaveContextNote to preserve the current goal, latest corrections, decisions, verified work, pending questions and next steps. Then call NewContext in a separate tool batch and continue the same task. Original history remains available through SearchHistory.</system-reminder>`,
        };
        persistContextReminder(this.deps.transcript, budgetReminder, { expiresWithRun: true });
        messages = [...messages, budgetReminder];
        this.noteReminderIssued = true;
      }
    }
    return this.compactMessages(messages);
  }

  private async compactMessages(messages: Message[]): Promise<Message[]> {
    const managed = await this.deps.contextManager.manageAsync(messages, this.config.signal, {
      preferNotes: this.deps.contextNotes !== undefined,
      externalRewrite: this.planHistoryBatch,
      runStartMessage: this.config.runStartMessage,
    });
    return this.restoreRunContextReminder(managed);
  }

  private recoverFromContextLimit(
    messages: Message[],
    assistantMessageId: string,
    refusal: ContextLimitError,
  ): Promise<ContextLimitRecovery> {
    return recoverFromContextLimit({
      messages,
      refusal,
      contextManager: this.deps.contextManager,
      runStartMessage: this.config.runStartMessage,
      signal: this.config.signal,
      mayContinue: () => !this.config.signal?.aborted && !this.goalControlStopRequested,
      prepare: async (shortened) => {
        const prepared = this.restoreRunContextReminder(shortened);
        notePromptPrefixRewrite(this.deps.sessionId, "context_limit_recovery");
        this.deps.runToolSurface?.rebase();
        await this.refreshModelToolPrefix();
        this.config.syncRunContext?.(prepared);
        return prepared;
      },
      callModel: (prepared) => {
        if (this.reply.text || this.streamedToolIds.size) this.restartReply(assistantMessageId);
        return this.callModelWithFallback(prepared, assistantMessageId);
      },
    });
  }

  /** Summary and window compaction may drop the current run's status. */
  private restoreRunContextReminder(messages: Message[]): Message[] {
    const reminder = this.config.retainedContextMessages?.find(isRunContextReminder);
    if (!reminder || messages.includes(reminder)) return messages;
    const mark = contextMessageMark(reminder);
    const status = mark?.kind === "hook-reminder" ? mark.reminder.runContextStatus : undefined;
    persistContextReminder(this.deps.transcript, reminder, {
      runContext: true,
      ...(status === undefined ? {} : { runContextStatus: status }),
    });
    return [...messages, reminder];
  }

  /** Use the same cache-aware rewrite gate for pixels and historical lookups. */
  private readonly planHistoryBatch = (messages: Message[]) => {
    const images = this.imageHistory.planBatch(messages);
    const tools = this.deps.historyLookupTools;
    const surface = this.deps.runToolSurface;
    if (
      !tools?.size ||
      !this.deps.contextNotes ||
      !surface?.isEligible("SearchHistory") ||
      !(surface.isCallable("SearchHistory") || surface.isCallable("ToolSearch"))
    )
      return images;
    const projected = projectLookupHistory(
      images.messages,
      this.config.runStartMessage,
      tools,
      this.deps.transcript.getEvents("tool_result"),
    );
    return projected === images.messages
      ? images
      : { ...images, messages: projected, reestimate: true };
  };

  private markPendingImagesConsumed(messages: Message[]): Message[] {
    return this.logImageDowngrade(this.imageHistory.consume(messages));
  }

  private redactConsumedSensitiveToolResults(messages: Message[]): Message[] {
    if (this.sensitiveToolResultRedactions.size === 0) return messages;
    const redacted = redactSensitiveToolResultsInMessages(
      messages,
      this.sensitiveToolResultRedactions,
    );
    this.sensitiveToolResultRedactions.clear();
    return redacted;
  }

  private modelCallRecordingOptions(
    messages: Message[],
    assistantMessageId: string = randomUUID(),
    foreground = true,
  ): ModelCallRecordingOptions {
    this.observePromptCacheFallback();
    notePromptRequest(this.deps.sessionId, messages);
    const diagnostic = this.deps.contextSizeDiagnostic;
    return {
      ...(foreground &&
        diagnostic && {
          observeDispatch: (requestId, system, tools, sent) => {
            try {
              const sample = measureRequestContext(system, tools, sent);
              this.currentTurnLog.info(diagnostic.event, {
                runId: diagnostic.runId,
                step: this.turnCount,
                requestId,
                ...this.deps.runToolSurface?.describeRequest(tools),
                ...sample,
              });
            } catch {
              // An optional measurement cannot change the pending model request.
            }
          },
        }),
      canCommitTools: (response) => {
        if (this.goalControlStopRequested || this.config.signal?.aborted) return false;
        if (!this.goalTracker) return true;
        // The tracker is charged after the facade returns. Project this
        // response here so a rejected tool proposal never becomes an orphan.
        const projected = { ...this.goalTracker };
        recordGoalUsage(
          projected,
          (response.usage?.promptTokens ?? 0) + (response.usage?.completionTokens ?? 0),
        );
        return !goalBudgetTerminationReason(projected, Date.now());
      },
      onRecorded: this.reply.markRecorded,
      requestBoundary: { step: this.turnCount, assistantMessageId },
      ...(this.sensitiveToolResultRedactions.size > 0
        ? { sensitiveToolResultRedactions: new Map(this.sensitiveToolResultRedactions) }
        : {}),
      promptCache: {
        stablePrefixMessageCount: resolveStablePrefixMessageCount({
          messages,
          pendingRewriteMessage: this.deps.contextManager.getPendingRewriteBoundaryMessage?.(),
          runStartMessage: this.config.requestContext?.beforeInput ?? this.config.runStartMessage,
        }),
      },
    };
  }

  private trackFreshImageMessage(message: Message): void {
    this.imageHistory.track(message);
  }

  private async emitHook(
    event: HookEventName,
    data: Record<string, unknown> = {},
  ): Promise<HookResult> {
    return this.deps.hooks.emit(event, {
      ...data,
      isSubAgent: this.deps.isSubAgent === true,
      sessionId: this.deps.sessionId,
      // The run's abort signal, so handlers that make their own LLM calls
      // (e.g. the Goal stop-judge) can be cut short when the user hits Stop
      // mid-call instead of blocking until the sub-call returns.
      signal: this.config.signal,
    });
  }

  /**
   * Emit a usage_update so the UI ctx bar reflects current message-array
   * size. Called at every point where messages mutate: after a tool_result
   * is appended, after context management (which may shrink), and after an
   * LLM response (which we also feed through with the provider's authoritative
   * promptTokens to override our estimate).
   */
  private emitCtxFromMessages(messages: Message[]): void {
    if (!this.config.onStream) return;
    // Messages-only estimate is missing system prompt + tool defs (typically
    // ~16k tokens). Pull the cached overhead derived from the previous LLM
    // response to keep the ctx bar in the same ballpark as the real prompt.
    // Without this, the bar drops to ~1k every time tool results land.
    const msgsEstimate = estimateTokens(messages);
    const overhead = this.deps.ctxOverheadStore.get(this.deps.sessionId);
    const ctx = msgsEstimate + overhead;
    this.currentTurnLog.info("debug.ctx.emit", {
      src: "messages",
      value: ctx,
      msgsEstimate,
      overhead,
      msgCount: messages.length,
      prev: this.lastCtxEmit,
    });
    if (ctx === this.lastCtxEmit) return;
    this.lastCtxEmit = ctx;
    this.config.onStream({
      type: "usage_update",
      promptTokens: ctx,
      promptTokensSource: overhead > 0 ? "calibrated_estimate" : "heuristic_estimate",
      promptTokensConfidence: overhead > 0 ? "medium" : "low",
    });
  }

  /** Hash what is about to be sent: later in-place edits must not alter it. */
  private noteRequestDispatched(messages: readonly Message[]): void {
    if (!this.deps.recordCacheReadDiagnostics) return;
    this.lastRequestMessageChain = hashPromptMessages(
      messages,
      this.deps.model.getPromptDiagnosticKey?.(),
    );
    this.lastRequestSections = undefined;
    const description = this.deps.describePromptCacheHead?.(this.deps.systemPrompt);
    if (!description) return;
    const userContext = description.userContextMessage;
    const index = userContext
      ? messages.findIndex(
          (message) => message.role === userContext.role && message.content === userContext.content,
        )
      : -1;
    this.lastRequestSections = {
      systemSections: description.systemSections,
      userContextHash: this.lastRequestMessageChain[index]?.hash,
    };
  }

  private recordResponseUsage(
    response: LLMResponse,
    requestKind: PromptCacheDiagnosticSample["requestKind"] = "primary",
    recordCacheDiagnostics = true,
  ): void {
    const usage = response.usage;
    if (!usage) return;
    this.currentRunUsage = addTokenUsage(this.currentRunUsage, usage);
    this.deps.onAgentUsage?.(usage);
    this.currentCumulativeUsage = this.deps.recordCumulativeUsage?.(usage);
    if (recordCacheDiagnostics && this.deps.recordCacheReadDiagnostics) {
      const fingerprint = this.deps.model.getPromptPrefixFingerprint(
        this.deps.systemPrompt,
        this.currentTools,
        this.lastRequestSections,
      );
      const drop = this.deps.recordCacheReadDiagnostics({
        usage,
        requestKind,
        fingerprint,
        ...(this.lastRequestMessageChain ? { messages: this.lastRequestMessageChain } : {}),
      });
      recordResponsePromptCache(response, { requestKind, fingerprint, ...(drop ? { drop } : {}) });
    }
  }

  private emitCtxFromUsage(usage: NonNullable<LLMResponse["usage"]>, messages: Message[]): void {
    if (!this.config.onStream) return;
    const promptTokens = usage.promptTokens;
    // Reverse-derive overhead from this authoritative reading so the next
    // estimate-based emit (post-tool-result) is calibrated.
    const msgsEstimate = estimateTokens(messages);
    const overhead = Math.max(0, promptTokens - msgsEstimate);
    this.deps.ctxOverheadStore.set(this.deps.sessionId, overhead);
    this.currentTurnLog.info("debug.ctx.emit", {
      src: "usage",
      value: promptTokens,
      msgsEstimate,
      derivedOverhead: overhead,
      prev: this.lastCtxEmit,
    });
    // A response adds billed usage even when its prompt size is unchanged.
    // Only the estimate-only path may skip an unchanged context reading.
    this.lastCtxEmit = promptTokens;
    // Forward the provider's cache counts so the UI can show a hit rate. Only
    // attach fields the provider actually reported — a spread keeps them off
    // the event entirely when undefined, so the renderer can tell "no cache
    // info this turn" from "0 cached". Estimate-path emits don't call this and
    // so carry no cache fields (correct: an estimate has no cache reading).
    const singleTurnCacheHitRate = cacheHitRateFromUsage(this.currentRunUsage);
    const cumulative = this.currentCumulativeUsage;
    const cumulativeHitRate = cumulative ? cumulativeCacheHitRate(cumulative) : undefined;
    this.config.onStream({
      type: "usage_update",
      promptTokens,
      promptTokensSource: "provider_usage",
      promptTokensConfidence: "high",
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheCreationTokens !== undefined
        ? { cacheCreationTokens: usage.cacheCreationTokens }
        : {}),
      cacheUsageVersion: 1,
      singleTurnPromptTokens: this.currentRunUsage.promptTokens,
      singleTurnCacheReadTokens: this.currentRunUsage.cacheReadTokens ?? 0,
      singleTurnCacheCreationTokens: this.currentRunUsage.cacheCreationTokens ?? 0,
      ...(singleTurnCacheHitRate !== undefined ? { singleTurnCacheHitRate } : {}),
      ...(cumulative
        ? {
            cumulativePromptTokens: cumulative.cumulativePromptTokens,
            cumulativeCacheReadTokens: cumulative.cumulativeCacheReadTokens,
            cumulativeCacheCreationTokens: cumulative.cumulativeCacheCreationTokens,
            ...(cumulativeHitRate !== undefined
              ? { cumulativeCacheHitRate: cumulativeHitRate }
              : {}),
            // Legacy aliases for existing renderer builds. New UI code reads the
            // cumulative* fields above.
            sessionPromptTokens: cumulative.cumulativePromptTokens,
            sessionCacheReadTokens: cumulative.cumulativeCacheReadTokens,
            sessionCacheCreationTokens: cumulative.cumulativeCacheCreationTokens,
          }
        : {}),
    });
  }

  /**
   * Run the multi-turn agent loop until completion.
   */
  async run(initialMessages: Message[]): Promise<TurnLoopResult> {
    const result = await this.runUnredacted(initialMessages);
    return {
      ...result,
      ...(result.reason === "completed" && this.goalControlStopRequested
        ? { completionKind: "goal_control_stop" as const }
        : {}),
      messages: this.redactConsumedSensitiveToolResults(
        this.deps.historyLookupTools ? restoreLookupHistory(result.messages) : result.messages,
      ),
    };
  }

  private async runUnredacted(initialMessages: Message[]): Promise<TurnLoopResult> {
    let messages = [...initialMessages];
    let finalText = "";
    const budgetTracker = createBudgetTracker();
    const sensitiveGoalResultTools = this.config.goal ? new Set<string>() : undefined;
    const retainSensitiveMetadata = () => {
      if (!sensitiveGoalResultTools) return;
      for (const tool of this.deps.getEligibleTools?.() ?? this.deps.tools) {
        if (tool.sensitiveResult) sensitiveGoalResultTools.add(tool.name);
      }
    };
    retainSensitiveMetadata();
    // Goal-mode run-scoped budget tracker (P0). Null when no goal. Stamps a
    // wall-clock start now and accumulates prompt+completion tokens across
    // every turn; the guardrail below force-stops the run once any configured
    // budget is blown — the unattended-safety backstop.
    if (!this.goalTracker && this.config.goal) {
      this.goalTracker = createGoalBudgetTracker(this.config.goal, Date.now());
    }
    // Fresh run: re-arm the approaching-limit announcement.
    this.approachAnnounced = false;

    // run() must never reject: the engine's post-run bookkeeping (saveState
    // with the terminal reason, on_session_end hook) runs AFTER this call and
    // outside the engine's try, so a throw here would leave the session
    // frozen at status "active" on disk. Per-turn errors are already turned
    // into return-reasons by callModelWithFallback; this outer guard catches
    // throws from the surrounding scaffolding (contextManager.manageAsync,
    // hook emits, guards) and surfaces them as a model_error result.
    try {
      while (this.turnCount < this.config.maxTurns) {
        if (this.goalControlStopRequested) {
          messages = this.redactConsumedSensitiveToolResults(messages);
          return { text: finalText, reason: "completed", messages };
        }
        const preTurnGoalTermination = this.goalTracker
          ? goalBudgetTerminationReason(this.goalTracker, Date.now())
          : undefined;
        if (preTurnGoalTermination) {
          this.config.onStream?.({
            type: "assistant_message",
            message: {
              role: "assistant",
              content: "（Goal 预算已耗尽，强制停止。）",
            },
          });
          messages = this.redactConsumedSensitiveToolResults(messages);
          return {
            text: finalText,
            reason: "goal_budget_exhausted",
            messages,
            goalTermination: preTurnGoalTermination,
            goalTerminationRound: this.stopBlockCount,
          };
        }
        this.turnCount++;

        // Timing of the gap between the previous step and this step's model
        // request (logged once as turn.gap_timing right before the request).
        const gapStartedAt = performance.now();
        const gapMarks: Record<string, number> = {};
        let gapCursor = gapStartedAt;
        const markGap = (name: string): void => {
          const at = performance.now();
          gapMarks[name] = Math.round(at - gapCursor);
          gapCursor = at;
        };

        // Abort fast-path: bail at the loop TOP before doing any per-turn work.
        // Without this, an aborted child (parent abort, or the 30min per-call
        // registry timeout) would run a full contextManager.manageAsync (itself
        // an LLM summarization call) + model call + tool batch before the
        // post-model check at the bottom of the loop noticed — exactly the
        // sub-agent leak where a synchronous child kept burning turns/tokens for
        // minutes after the parent Agent call already returned. The model call's
        // own signal check only fires AFTER the call resolves; this guards the
        // boundary between turns. (Mirrors Claude Code's query.ts, where the
        // aborted check short-circuits before re-entering the streaming loop.)
        if (this.config.signal?.aborted) {
          this.markStopped();
          return { text: finalText, reason: "aborted_streaming", messages };
        }

        const hostInput = this.config.pendingHostInput?.(this.config.signal);
        if (hostInput) {
          const received = await hostInput;
          if (this.config.signal?.aborted || "cancelled" in received) {
            this.markStopped();
            return {
              text: finalText,
              reason: "aborted_streaming",
              messages: this.redactConsumedSensitiveToolResults(messages),
            };
          }
          messages.push({ role: "user", content: received.input });
          this.deps.transcript.appendMessage("user", received.input, {
            injected: true,
            source: "host-input",
          });
        }

        // Step-gap steering: messages the host queued via Engine.enqueueSteer
        // while the previous step was running. Splice them in as user messages so
        // they join THIS step's request — no abort, no lost in-flight work. Same
        // loop-top user-push pattern as turnStartInjection / turn-limit warnings
        // below. Push to transcript too so they persist + survive resume.
        // Bind self-reported Goal terminal tools to the revision that was
        // actually visible when this model step began. An edit/pause/delete can
        // arrive while context management, the model request, or its tool batch
        // is in flight; a late complete_goal/cancel_goal from that old prompt
        // must never terminate the newer revision.
        const requestedGoalVersion = this.config.goal ? { ...this.config.goal } : undefined;
        await this.consumeQueuedSteer(messages, "normal_step");
        markGap("steerMs");
        if (this.goalControlStopRequested) {
          messages = this.redactConsumedSensitiveToolResults(messages);
          return { text: finalText, reason: "completed", messages };
        }
        this.deps.onAgentControlState?.("model");

        // Per-turn correlation ID. Every log written through `tlog` (or any
        // child derived from it) is stamped with `turn` + `turnId`, so
        // `jq 'select(.turnId == "...")'` reconstructs one turn's timeline.
        // Span is *not* used for the loop itself because there are 6+ early
        // returns; instead, each return-causing branch logs its own terminal
        // event (model_error, completed, etc.).
        const turnId = newTurnId();
        const assistantMessageId = `assistant_${turnId}`;
        const tlog = logger.child({ turn: this.turnCount, turnId });
        this.currentTurnLog = tlog;

        const turnStartedAt = Date.now();
        tlog.info("turn.start", { cat: "turn", messageCount: messages.length });

        // Tag downstream tool-exec / permission lines with this turn's IDs.
        this.deps.toolExecutor.setLogger(tlog);
        const turnStartHook = await this.emitHook("on_turn_start", {
          turnNumber: this.turnCount,
        });
        markGap("turnStartHookMs");
        const turnStartInjection = wrapHookMessages(turnStartHook.messages);
        if (turnStartInjection) {
          this.appendContextReminder(messages, turnStartInjection, true);
        }
        if (this.goalControlStopRequested) {
          messages = this.redactConsumedSensitiveToolResults(messages);
          return { text: finalText, reason: "completed", messages };
        }

        // Approaching max turns: inject a warning so the model can wrap up.
        // (Model-facing only — the user-facing "再续" marker is handled by
        // maybeAnnounceApproachingLimit below, which also watches the stop-block
        // cap, the limit a re-blocked goal actually hits first.)
        const turnsRemaining = this.config.maxTurns - this.turnCount;
        if (turnsRemaining === 2) {
          this.appendRunReminder(messages, RUN_LIMIT_REMINDERS.twoTurns);
        } else if (turnsRemaining === 1) {
          this.appendRunReminder(messages, RUN_LIMIT_REMINDERS.oneTurn);
        } else if (turnsRemaining === 0) {
          this.appendRunReminder(messages, RUN_LIMIT_REMINDERS.last);
        }

        // Goal mode: announce once when nearing EITHER stop ceiling (turns or
        // stop-blocks) so the UI can offer a "再续" button while still live.
        this.maybeAnnounceApproachingLimit();

        // Keep recent pixel evidence within the bounded history window before
        // context management. Fresh input always gets its first model request.
        const hasPendingSensitiveToolResults = this.sensitiveToolResultRedactions.size > 0;
        messages = this.prepareMessagesForModel(messages);

        if (hasPendingSensitiveToolResults) {
          tlog.info("turn.sensitive_tool_result_context_management_skipped", {
            cat: "turn",
            count: this.sensitiveToolResultRedactions.size,
          });
        } else {
          this.calibrateRequestToolSchema(
            this.deps.runToolSurface?.requestSnapshot() ?? this.currentTools,
          );
          // Context management (async — may trigger LLM summarization)
          messages = await this.manageContextMessages(messages);
          markGap("contextMs");

          // manageAsync can itself issue an LLM summarization call lasting several
          // seconds; if the signal aborted during it, stop here rather than
          // proceeding into the (expensive) main model call. Belt to the loop-top
          // brace: this catches an abort that landed *inside* context management.
          if (this.config.signal?.aborted) {
            this.markStopped();
            return { text: finalText, reason: "aborted_streaming", messages };
          }
          if (this.goalControlStopRequested) {
            messages = this.redactConsumedSensitiveToolResults(messages);
            return { text: finalText, reason: "completed", messages };
          }
        }
        // A rewrite above may have dropped the run's context; resend it now.
        this.config.syncRunContext?.(messages);
        // No pre-llm ctx emit here: the messages-only estimate would be ~16k
        // smaller than the real prompt (system + tools not included), making
        // the bar visibly drop on every submit. Post-llm/post-tool-result
        // events carry an accurate value; if compaction shrank the array, the
        // dedicated context_compact event has already informed the UI.

        // post_compact hook: ContextManager just finished a manage() pass.
        // If any non-micro tier fired, give handlers a chance to inject a
        // <system-reminder> ("context was compacted — recall earlier
        // decisions from the transcript") into THIS turn before the model
        // call. Microcompact is lossless (just clearing redundant
        // tool_results) so we suppress hook emits for it to keep token
        // overhead down.
        const pending = hasPendingSensitiveToolResults
          ? null
          : this.deps.consumePendingCompactInfo?.();
        if (pending && pending.strategy !== "micro") {
          const compactHook = await this.emitHook("post_compact", {
            strategy: pending.strategy,
            beforeTokens: pending.before,
            afterTokens: pending.after,
          });
          markGap("postCompactHookMs");
          const compactInjection = wrapHookMessages(compactHook.messages);
          if (compactInjection) {
            this.appendContextReminder(messages, compactInjection, true);
          }
        }
        if (this.goalControlStopRequested) {
          messages = this.redactConsumedSensitiveToolResults(messages);
          return { text: finalText, reason: "completed", messages };
        }
        tlog.info("turn.gap_timing", {
          cat: "turn",
          totalMs: Math.round(performance.now() - gapStartedAt),
          ...gapMarks,
          // The previous step's close ran before this window opened.
          ...(this.turnBoundaryMs !== undefined ? { turnBoundaryMs: this.turnBoundaryMs } : {}),
        });
        // Model call (with streaming fallback and max_output_tokens continuation)
        await this.refreshModelToolPrefix();
        retainSensitiveMetadata();
        this.config.onStream?.({
          type: "stream_request_start",
          turnNumber: this.turnCount,
          messageId: assistantMessageId,
        });
        // Track tool IDs streamed during this turn to avoid duplicate UI events
        this.streamedToolIds.clear();
        this.reply.reset();
        // Tool queue is created before the call, but enqueue happens only after
        // the complete LLMResponse is available below.
        const streamingQueue = new StreamingToolQueue(this.deps.toolExecutor, {
          onSettled: (toolCallId, settlement) =>
            this.config.onStream?.({
              type: "tool_execution_settled",
              toolCallId,
              batchId: assistantMessageId,
              ...settlement,
            }),

          // Once a trusted reply tool commits the authoritative host response,
          // later sequential calls from the same model batch must not execute.
          // Concurrency-safe calls may already be running; drain still awaits
          // those so the transcript remains complete.
          pendingUnsafeSkipReason: () =>
            this.deps.peekToolRunYield?.("reply_committed")
              ? "an authoritative host reply was already committed"
              : undefined,
        });
        let response: LLMResponse;
        try {
          this.deps.contextNotes?.markModelBoundary();
          this.deps.onModelStep?.();
          response = await this.callModelWithFallback(messages, assistantMessageId);
        } catch (err) {
          let failure: unknown = err;
          let recovered: LLMResponse | undefined;
          const tooLong = err instanceof ContextLimitError && !hasPendingSensitiveToolResults;
          if (tooLong) {
            const recovery = await this.recoverFromContextLimit(messages, assistantMessageId, err);
            ({ messages, response: recovered, error: failure } = recovery);
          }
          if (!recovered) {
            const stopped = isAbortError(failure) || this.config.signal?.aborted === true;
            this.revokeToolPlaceholders();
            this.patchOrphanedToolUses(messages);
            messages = this.redactConsumedSensitiveToolResults(messages);
            finalText = this.keepReply(messages, this.reply.cutOff(), stopped) || finalText;
            if (this.goalDeadlineReached(failure)) {
              return {
                text: finalText,
                reason: "goal_budget_exhausted",
                messages,
                goalTermination: "time_budget_exhausted",
                goalTerminationRound: this.stopBlockCount,
              };
            }
            // User pressed Stop: the in-flight model call rejected with an
            // AbortError. This is NOT a failure — the UI already shows the
            // "你在 Ns 后停止了" line, so emitting an error event would stack a
            // spurious red "Error:" block on top of an intentional stop.
            if (stopped) return { text: finalText, reason: "aborted_streaming", messages };
            if (tooLong && this.goalControlStopRequested) {
              return { text: finalText, reason: "completed", messages };
            }
            const unrecovered = tooLong && failure instanceof ContextLimitError;
            this.config.onStream?.({
              type: "error",
              error: unrecovered
                ? "Context limit exceeded after 3 recovery attempts"
                : formatFriendlyError(failure),
            });
            const reason = unrecovered ? "prompt_too_long" : "model_error";
            return { text: finalText, reason, messages };
          }
          response = recovered;
        }

        this.lastCompletedModelTurn = this.turnCount;
        messages = this.redactConsumedSensitiveToolResults(messages);

        // Record the response once into user-run and whole-session counters.
        if (response!.usage?.promptTokens !== undefined) {
          this.recordResponseUsage(response!);
          this.emitCtxFromUsage(response!.usage, messages);
        }

        // Charge every provider response to the run-scoped Goal budget before
        // any truncation path can retry or continue the outer turn loop.
        if (this.goalTracker && response!.usage) {
          const used =
            (response!.usage.promptTokens ?? 0) + (response!.usage.completionTokens ?? 0);
          recordGoalUsage(this.goalTracker, used);
        }
        let budgetTermination = this.goalTracker
          ? goalBudgetTerminationReason(this.goalTracker, Date.now())
          : undefined;

        // Feed actual token usage back to the context manager so subsequent
        // compaction decisions use hybrid (actual + delta) estimation rather than
        // pure heuristics. Without this the manager falls back to char/4 estimates.
        if (response!.usage?.promptTokens !== undefined) {
          const anchor = this.deps.contextManager.recordActualUsage(
            response!.usage.promptTokens,
            messages.length,
            messages,
          );
          if (anchor) this.deps.recordContextUsageAnchor?.(anchor);
        }
        // The provider now caches this prefix: rewriting history is no longer free.
        this.deps.contextManager.noteModelRequestCompleted?.();

        this.pendingContextReminders.clear();
        messages = this.markPendingImagesConsumed(messages);

        // stopBlockCount guards only the no-tool final-answer loop evaluated by
        // on_stop (text -> block -> text -> block). A response that structurally
        // contains tool_use has left that streak, regardless of whether the call
        // will execute successfully. Reset here, before truncated-tool and later
        // queued-steer paths can continue the outer loop. Repeated ineffective
        // tool_use turns still consume turns and are bounded by maxTurns.
        if (response.toolCalls.length > 0) {
          this.stopBlockCount = 0;
        }

        // Handle max_output_tokens: if response was truncated, do continuation
        // (up to 3 times). Truncation is reported as finish_reason "length"
        // (OpenAI) or stop_reason "max_tokens" (Anthropic) — isTruncatedStop
        // accepts both, so the OpenAI streaming path triggers continuation too.
        let continuationError: unknown;
        if (
          !budgetTermination &&
          isTruncatedStop(response.stopReason) &&
          response.toolCalls.length === 0 &&
          response.text
        ) {
          let combinedText = response.text;
          let continuedResponse = false;
          let sentContinuation = false;
          for (let retry = 0; retry < 3; retry++) {
            // Don't fire another continuation call if the user cancelled — without
            // this an abort during a truncated response could still issue up to 3
            // more model calls, emitting text after Stop.
            if (this.config.signal?.aborted || this.goalControlStopRequested) break;
            budgetTermination = this.goalTracker
              ? goalBudgetTerminationReason(this.goalTracker, Date.now())
              : undefined;
            if (budgetTermination) break;
            tlog.info("turn.max_tokens_continuation", { cat: "turn", retry: retry + 1 });
            // Each continuation re-sends the reply so far, longer than last time.
            if (sentContinuation)
              notePromptPrefixRewrite(this.deps.sessionId, "max_tokens_continuation");
            sentContinuation = true;
            const contMessages = [
              ...messages,
              { role: "assistant" as const, content: combinedText },
              {
                role: "user" as const,
                content:
                  "<system-reminder>Your previous response was truncated due to length. Please continue from where you left off.</system-reminder>",
              },
            ];
            try {
              const onStream = this.toolIdentityStream(this.reply.track(this.config.onStream));
              const preparedContinuationMessages = this.requestMessages(
                this.prepareMessagesForModel(contMessages),
              );
              this.noteRequestDispatched(preparedContinuationMessages);
              const contResponse = await this.deps.model.call(
                this.deps.systemPrompt,
                preparedContinuationMessages,
                this.currentTools,
                onStream,
                this.config.signal,
                {
                  ...this.modelCallRecordingOptions(preparedContinuationMessages),
                  attemptBudget: this.createStepBudget(),
                  continuationPrefix: combinedText,
                },
              );
              this.noteModel(contResponse);
              messages = this.markPendingImagesConsumed(messages);
              // Continuations are separate provider responses, so preserve the
              // same structural tool_use invariant before processing this one.
              if (contResponse.toolCalls.length > 0) {
                this.stopBlockCount = 0;
              }
              if (contResponse.usage?.promptTokens !== undefined) {
                this.recordResponseUsage(contResponse, "continuation");
                continuedResponse = true;
              }
              if (this.goalTracker && contResponse.usage) {
                const used =
                  (contResponse.usage.promptTokens ?? 0) +
                  (contResponse.usage.completionTokens ?? 0);
                recordGoalUsage(this.goalTracker, used);
              }
              budgetTermination = this.goalTracker
                ? goalBudgetTerminationReason(this.goalTracker, Date.now())
                : undefined;
              combinedText += contResponse.text;
              response = contResponse;
              if (
                budgetTermination ||
                !isTruncatedStop(contResponse.stopReason) ||
                contResponse.toolCalls.length > 0
              ) {
                break;
              }
            } catch (err) {
              this.revokeToolPlaceholders();
              continuationError = err;
              combinedText += this.reply.text;
              if (this.goalDeadlineReached(err)) budgetTermination = "time_budget_exhausted";
              break;
            }
          }
          // Provider replay is tied to the original response, not merged text.
          if (combinedText !== response.text) {
            response = {
              ...response,
              text: combinedText,
              openRouterReplay: undefined,
              openaiResponsesReplay: undefined,
            };
          }
          // History keeps the whole reply, not the last continuation request's tail.
          if (sentContinuation)
            notePromptPrefixRewrite(this.deps.sessionId, "max_tokens_continuation");
          if (continuedResponse && response.usage?.promptTokens !== undefined) {
            this.emitCtxFromUsage(response.usage, messages);
          }
        }

        // Aborted?
        if (this.config.signal?.aborted || isAbortError(continuationError)) {
          this.revokeToolPlaceholders();
          finalText = this.keepReply(messages, response, true) || finalText;
          return { text: finalText, reason: "aborted_streaming", messages };
        }

        // Accumulate text
        if (response.text) {
          finalText = response.text;
        }

        // Goal budget guardrail (P0): a run that has blown its token/time budget
        // is force-stopped regardless of what the model wants to do next (stop OR
        // continue with tool calls). This is the unattended-safety backstop, so
        // it sits BEFORE the "tool calls?" branch — both paths pass the gate.
        budgetTermination = this.goalTracker
          ? (budgetTermination ?? goalBudgetTerminationReason(this.goalTracker, Date.now()))
          : undefined;
        if (this.goalTracker && budgetTermination) {
          this.revokeToolPlaceholders();
          tlog.info("turn.goal_budget_exhausted", {
            cat: "goal",
            tokensUsed: this.goalTracker.tokensUsed,
            tokenBudget: this.config.goal?.tokenBudget,
            timeBudgetMs: this.config.goal?.timeBudgetMs,
          });
          this.config.onStream?.({
            type: "assistant_message",
            messageId: assistantMessageId,
            message: {
              role: "assistant",
              content: "（Goal 预算已耗尽，强制停止。）",
            },
          });
          this.keepReply(messages, response);
          return {
            text: finalText,
            reason: "goal_budget_exhausted",
            messages,
            goalTermination: budgetTermination,
            goalTerminationRound: this.stopBlockCount,
          };
        }

        // Apply the same gate to the primary answer and every continuation.
        // Truncation that cut off a TOOL CALL: the model overflowed
        // max_output_tokens mid tool-call, so the arg JSON is incomplete (e.g. a
        // Write whose `content` was clipped, leaving file_path unset). Executing
        // it raised a misleading "Missing required parameter: file_path". Instead,
        // tell the model its output was truncated and let the next turn retry —
        // bounded by the outer maxTurns loop.
        const step = modelStepStatus(response);
        if (
          (step !== "complete" && !isTruncatedStop(response.stopReason)) ||
          this.goalControlStopRequested
        ) {
          this.revokeToolPlaceholders();
        }
        if (this.goalControlStopRequested) {
          this.keepReply(messages, response);
          return { text: finalText, reason: "completed", messages };
        }
        if (step === "retry_tools") {
          const truncated = isTruncatedStop(response.stopReason);
          tlog.info(truncated ? "turn.truncated_tool_call" : "turn.invalid_tool_batch", {
            cat: "turn",
            toolCount: response.toolCalls.length,
          });
          if (response.text.trim()) {
            const content = assistantHistoryContent(response, []);
            messages.push({ role: "assistant", content });
            this.deps.transcript.appendMessage("assistant", content);
          }
          // Anthropic streams tool_use_start as soon as the content block
          // opens. If max_tokens cuts the JSON arguments off, we deliberately
          // do not execute that call, but the renderer still needs a terminal
          // event for the already-open card. Without it Claude tool cards stay
          // "working" forever (often until a later context compaction hides
          // them), even though the loop has moved on to a retry.
          if (truncated)
            for (const wire of response.toolCalls) {
              const toolCall = this.presentedCall(wire);
              if (toolCall.toolName === "CallTool") {
                this.config.onStream?.({ type: "tool_use_start", toolCall });
              }
              this.config.onStream?.({
                type: "tool_result",
                result: {
                  id: toolCall.id,
                  toolName: toolCall.toolName,
                  ...(toolCall.presentation && { presentation: toolCall.presentation }),
                  error: "Tool call was not executed because its arguments were truncated.",
                  isError: true,
                },
              });
            }
          this.appendContextReminder(messages, {
            role: "user",
            content: !truncated
              ? "<system-reminder>No tools in the previous batch ran. Retry with unique call IDs, complete names and valid JSON object arguments.</system-reminder>"
              : "<system-reminder>Your previous response was truncated by the max output token limit before the tool call finished, so its arguments are incomplete. Do not assume it ran. Either retry with a smaller/more focused tool call (e.g. write the file in sections via Edit), or raise this model's maxOutputTokens.</system-reminder>",
          });
          this.finalizeModelTurn();
          continue;
        }

        if (step === "truncated" || step === "incomplete") {
          messages = this.redactConsumedSensitiveToolResults(messages);
          this.keepReply(messages, response);
          this.config.onStream?.({
            type: "error",
            error: continuationError
              ? formatFriendlyError(continuationError)
              : step === "incomplete"
                ? "Missing or incompatible model termination."
                : "Model output was truncated without a complete continuation.",
          });
          return { text: finalText, reason: "model_error", messages };
        }

        const stop = classifyStop(response.stopReason);
        const modelStop = stop === "refused" || stop === "filtered" ? stop : undefined;
        if (modelStop) finalText = response.text;
        if (response.toolCalls.length === 0 || modelStop) {
          // No tool use — final answer
          this.config.onStream?.({
            type: "assistant_message",
            messageId: assistantMessageId,
            message: { role: "assistant", content: finalText },
          });
          await this.emitHook("on_turn_end", {
            turnNumber: this.turnCount,
            hasToolUse: false,
          });
          messages.push({
            role: "assistant",
            content: assistantHistoryContent(response, [], finalText),
          });
          this.finalizeModelTurn();
          // Leave unconsumed steers in the host queue for a separate user submission.
          if (modelStop) {
            return {
              text: finalText,
              reason: "completed",
              modelStop,
              messages: this.redactConsumedSensitiveToolResults(messages),
            };
          }
          if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
            continue;
          }

          // A steer accepted while an async tool was launching must be
          // answered before parking the run. Keep the tool's yield request
          // pending across that extra model round, then park once the model
          // has replied and there is still no background result to consume.
          const wait = this.takeBackgroundWait();
          if (wait) {
            tlog.info("turn.background_notification_wait_after_steer", { cat: "turn" });
            messages = this.redactConsumedSensitiveToolResults(messages);
            return {
              text: finalText,
              reason: "completed",
              messages,
              ...wait,
            };
          }

          // This response was explicitly forced to be a budget summary. It is
          // not evidence of completion, even if limits were extended in flight.
          if (turnsRemaining === 0) {
            messages = this.redactConsumedSensitiveToolResults(messages);
            return {
              text: finalText,
              reason: "max_turns",
              messages,
              ...(this.config.goal
                ? {
                    goalTermination: "max_turns_exhausted" as const,
                    goalTerminationRound: this.stopBlockCount,
                  }
                : {}),
            };
          }

          // on_stop seam: the model wants to stop. Give handlers (Goal mode)
          // a chance to BLOCK termination and keep the agent working. A
          // handler returning continueSession=true injects its messages and
          // we run another turn instead of returning. Bounded by
          // maxStopBlocks (consecutive) and the outer maxTurns ceiling.
          const maxStopBlocks = this.config.maxStopBlocks ?? GOAL_DEFAULT_MAX_STOP_BLOCKS;
          if (this.goalTracker) {
            // The judge reads the conversation and its own earlier verdicts,
            // not the engine's context framing.
            const judgeMessages = goalJudgeConversation(messages);
            this.deps.publishGoalJudgeContext?.(
              buildGoalJudgeRuntimeContext(judgeMessages, {
                sensitiveToolResultRedactions: this.sensitiveToolResultRedactions,
              }),
            );
          }
          const stopHook = await this.emitHook("on_stop", {
            goal: this.config.goal,
            finalText,
            turnCount: this.turnCount,
          });
          // The primary-model judge is a real billed request. Its hook forwards
          // usage through recordGoalJudgeUsage above; re-check immediately so an
          // over-budget verdict cannot authorize another main-model turn.
          const hookGoalTermination = stopHook.goalTermination;
          const hookBudgetTermination =
            hookGoalTermination === "token_budget_exhausted" ||
            hookGoalTermination === "time_budget_exhausted"
              ? hookGoalTermination
              : undefined;
          const postJudgeBudgetTermination = this.goalTracker
            ? (hookBudgetTermination ?? goalBudgetTerminationReason(this.goalTracker, Date.now()))
            : undefined;
          if (this.goalTracker && postJudgeBudgetTermination) {
            tlog.info("turn.goal_budget_exhausted_after_judge", {
              cat: "goal",
              reason: postJudgeBudgetTermination,
              tokensUsed: this.goalTracker.tokensUsed,
              tokenBudget: this.goalTracker.goal.tokenBudget,
              timeBudgetMs: this.goalTracker.goal.timeBudgetMs,
            });
            this.config.onStream?.({
              type: "assistant_message",
              messageId: assistantMessageId,
              message: {
                role: "assistant",
                content: "（Goal 预算已耗尽，强制停止。）",
              },
            });
            return {
              text: finalText,
              reason: "goal_budget_exhausted",
              messages,
              goalTermination: postJudgeBudgetTermination,
              goalTerminationRound: this.stopBlockCount,
            };
          }
          if (this.goalTracker && hookGoalTermination === "judge_prompt_too_large") {
            tlog.warn("turn.goal_judge_prompt_too_large", { cat: "goal" });
            this.config.onStream?.({
              type: "assistant_message",
              messageId: assistantMessageId,
              message: {
                role: "assistant",
                content: "（Goal 裁判输入超过安全上限，无法判定；本次已停止，目标已保留。）",
              },
            });
            return {
              text: finalText,
              reason: "completed",
              messages,
              goalTermination: hookGoalTermination,
            };
          }
          // The judge's structured verdict (set by GoalStopHook in result.data)
          // rides back here so we can show goal progress WITHOUT a second LLM
          // call — `gaps` is whatever the judge already computed.
          const goalVerdict = stopHook.data?.goalVerdict as
            | {
                met: boolean;
                gaps: string;
                waitingForUser?: string;
                waitingOnBackground?: Array<{ kind: string; label: string; id?: string }>;
              }
            | undefined;
          if (stopHook.continueSession && this.stopBlockCount < maxStopBlocks) {
            this.stopBlockCount++;
            // Goal visibility: one not_met marker per re-prompt. `round` here
            // is run-local; the Engine rewrites it to the goal-level count
            // (GoalProgressMeter) before the event is persisted or shown.
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal?.goalId,
              revision: this.config.goal?.revision,
              status: "not_met",
              round: this.stopBlockCount,
              gaps: goalVerdict?.gaps || undefined,
            });
            // The streak just grew — we may now be nearing the stop-block cap.
            // Announce here (before the next turn's top check) so the "再续"
            // button shows up against the limit that's actually about to bite.
            this.maybeAnnounceApproachingLimit();
            const injection = wrapHookMessages(stopHook.messages);
            if (injection) {
              this.appendContextReminder(messages, injection, true, { goalStopBlock: true });
            } else {
              // No guidance from the handler — inject a generic nudge so the
              // model knows it must keep going rather than re-emitting the
              // same final answer.
              this.appendContextReminder(
                messages,
                {
                  role: "user",
                  content:
                    "<system-reminder>The goal is not yet complete. Continue working toward it.</system-reminder>",
                },
                false,
                { goalStopBlock: true },
              );
            }
            tlog.info("turn.stop_blocked", {
              cat: "turn",
              stopBlockCount: this.stopBlockCount,
              maxStopBlocks,
              hasGuidance: !!injection,
            });
            continue;
          }
          let goalTermination: GoalTerminationReason | undefined;
          if (stopHook.continueSession && this.stopBlockCount >= maxStopBlocks) {
            // Cap hit: stop looping, but PAUSE rather than give the goal up
            // (Claude Code's "Goal paused · send a message to continue"). The
            // Engine parks the persisted goal as waiting, so the user's next
            // message re-arms it; the goal is not tombstoned.
            tlog.info("turn.stop_block_cap", {
              cat: "turn",
              stopBlockCount: this.stopBlockCount,
              maxStopBlocks,
            });
            goalTermination = "stop_blocks_exhausted";
            const gaps = goalVerdict?.gaps || undefined;
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal?.goalId,
              revision: this.config.goal?.revision,
              status: "not_met",
              round: this.stopBlockCount,
              gaps,
              waitingForUser: `续跑 ${maxStopBlocks} 次仍未达成，回复任意消息继续${gaps ? `。还差：${gaps}` : "。"}`,
            });
            this.config.onStream?.({
              type: "assistant_message",
              messageId: assistantMessageId,
              message: {
                role: "assistant",
                content: `（Goal 续跑已达 ${maxStopBlocks} 次仍未达成，已暂停；回复任意消息继续。）`,
              },
            });
          } else if (this.config.goal && goalVerdict?.waitingForUser) {
            // The judge parked the goal because only the user can unblock it.
            // Surface the ask so the Goal bar shows "等待你的回复"; the user's
            // next message re-arms the waiting goal.
            tlog.info("turn.goal_waiting_on_user", { cat: "goal" });
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal.goalId,
              revision: this.config.goal.revision,
              status: "not_met",
              round: this.stopBlockCount,
              gaps: goalVerdict.gaps || undefined,
              waitingForUser: goalVerdict.waitingForUser,
            });
            this.config.onStream?.({
              type: "assistant_message",
              messageId: assistantMessageId,
              message: {
                role: "assistant",
                content: "（Goal 已暂停：在等你回复，回复后自动继续。）",
              },
            });
          } else if (this.config.goal && goalVerdict?.waitingOnBackground) {
            // The goal parked on finite background work (already persisted as
            // waiting). Show it as a wait, not as an unmet verdict; the work's
            // completion wakes the session and the goal is judged again then.
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal.goalId,
              revision: this.config.goal.revision,
              status: "not_met",
              round: this.stopBlockCount + 1,
              ...(goalVerdict.gaps ? { gaps: goalVerdict.gaps } : {}),
              waiting: {
                kind: "background_work",
                sinceMs: Date.now(),
                ...(goalVerdict.waitingOnBackground.length > 0
                  ? { tasks: goalVerdict.waitingOnBackground }
                  : {}),
              },
            });
          } else if (this.config.goal && goalVerdict?.met) {
            // Goal run completed cleanly: the judge says met. round = total
            // rounds = prior blocks + this accepted final round.
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal.goalId,
              revision: this.config.goal.revision,
              status: "met",
              round: this.stopBlockCount + 1,
            });
          }
          const goalTerminationRound = goalTermination ? this.stopBlockCount : undefined;
          this.stopBlockCount = 0;
          if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
            continue;
          }
          messages = this.redactConsumedSensitiveToolResults(messages);
          return {
            text: finalText,
            reason: "completed",
            messages,
            goalTermination,
            goalTerminationRound,
          };
        }

        // Tool execution phase
        this.deps.onAgentControlState?.("tool-batch");
        tlog.info("turn.tool_use", {
          cat: "turn",
          tools: response.toolCalls.map((t) => t.toolName),
        });
        const wireCalls = response.toolCalls.slice(0, this.config.maxToolCallsPerTurn);
        const resolved = resolveModelToolCalls(wireCalls, this.deps.runToolSurface);
        const toolCalls = resolved.calls.map((call) => this.presentedCall(call));
        // Per-turn cap: any calls beyond maxToolCallsPerTurn are NOT executed and
        // NOT added to the assistant message below, so the model never sees a
        // result for them. Without a heads-up it assumes all ran (acting on
        // tool output that never happened). Remember the dropped ones so we can
        // inject a reminder after the executed batch's results. (B-3)
        const droppedToolCalls = response.toolCalls.slice(this.config.maxToolCallsPerTurn);

        // Add assistant message with tool_use blocks to messages
        const assistantContent = assistantHistoryContent(response, wireCalls);
        for (const wireCall of wireCalls) {
          const tc =
            toolCalls.find((call) => call.id === wireCall.id) ?? this.presentedCall(wireCall);
          // Only emit tool_use_start if not already emitted during streaming
          if (!this.streamedToolIds.has(tc.id)) {
            const { wireToolName: _wireToolName, ...visibleCall } = tc;
            this.config.onStream?.({ type: "tool_use_start", toolCall: visibleCall });
          } else if (tc.presentation === "question" && tc.uiVisibility !== "hidden") {
            // A stream may open with empty arguments and supply the finished object only at EOF.
            this.config.onStream?.({
              type: "tool_use_args_delta",
              toolCallId: tc.id,
              args: tc.args,
            });
          }
          // Record in transcript
          this.deps.transcript.appendToolUse(tc.toolName, tc.id, tc.args, tc.wireToolName);
        }
        messages.push({ role: "assistant", content: assistantContent });

        // Execute tools — enqueue concurrency-safe tools for early start,
        // drain remaining (unsafe) tools sequentially.
        for (const tc of toolCalls) {
          streamingQueue.enqueue(tc);
        }
        const results = orderModelToolResults(wireCalls, [
          ...resolved.errors,
          ...(await streamingQueue.drain()),
        ]);

        // Record results in transcript and stream
        const resultBlocks: ContentBlock[] = [];
        for (const result of results) {
          resultBlocks.push(toolResultToBlock(result));
          const presentation = toolCalls.find((call) => call.id === result.id)?.presentation;
          const streamResult = toolResultForDisplay(
            presentation ? { ...result, presentation } : result,
          );
          retainSensitiveMetadata();
          const sensitiveByMetadata = sensitiveGoalResultTools?.has(result.toolName) === true;
          const transcriptResult = sensitiveByMetadata
            ? SENSITIVE_TOOL_RESULT_PLACEHOLDER
            : toolResultTranscriptText(result);
          if ((result.sensitive || sensitiveByMetadata) && transcriptResult !== undefined) {
            this.sensitiveToolResultRedactions.set(result.id, transcriptResult);
          }

          const timing = streamingQueue.takeTiming(result.id);
          try {
            this.deps.transcript.appendToolResult(
              result.id,
              result.toolName,
              transcriptResult,
              result.error,
              result.sensitive ? undefined : result.contentBlocks,
            );
            if (timing && !this.deps.transcript.flushFailed?.()) timing.mark("resultCommittedAt");
            if (this.config.onStream) {
              this.config.onStream({ type: "tool_result", result: streamResult });
              timing?.mark("publishedAt");
            }
          } finally {
            timing?.report();
          }
        }
        // The model facade already persisted every tool_use of the response,
        // including calls the cap dropped. Close those durably so replay and
        // full fork do not see pending calls; live messages omit them instead.
        for (const tc of droppedToolCalls) {
          this.deps.transcript.appendToolUse(tc.toolName, tc.id, tc.args, tc.wireToolName);
          this.deps.transcript.appendToolResult(
            tc.id,
            tc.toolName,
            undefined,
            `Tool call was not executed: the per-turn limit of ${this.config.maxToolCallsPerTurn} tool calls was exceeded.`,
          );
        }

        // Fire-and-forget tool use summary (non-blocking). The whole chain is
        // best-effort observability — a thrown onStream handler, a failed dynamic
        // import, or a rejecting summarize must never surface as an unhandled
        // rejection (Node can treat those as fatal). Swallow at the tail. (B-2)
        if (this.config.onStream && this.deps.model.summarize && !this.goalControlStopRequested) {
          const summaryController = new AbortController();
          this.activeToolSummaryControllers.add(summaryController);
          void import("./tool-summary.js")
            .then(({ generateToolUseSummary }) => {
              if (this.goalControlStopRequested || summaryController.signal.aborted) return;
              return generateToolUseSummary(
                toolCalls,
                toolResultsForDisplay(results),
                this.deps.model.summarize!,
                summaryController.signal,
                this.deps.localToolSummaryLabels,
              ).then((summary) => {
                if (summary && !summaryController.signal.aborted) {
                  this.config.onStream?.({
                    type: "tool_summary",
                    summary,
                    toolCallIds: toolCalls.map((toolCall) => toolCall.id),
                  });
                }
              });
            })
            .catch((err) => {
              this.currentTurnLog.warn("tool_summary.dispatch_failed", {
                cat: "turn",
                error: (err as Error).message,
              });
            })
            .finally(() => {
              this.activeToolSummaryControllers.delete(summaryController);
            });
        }

        const toolResultMessage: Message = { role: "user", content: resultBlocks };
        messages.push(toolResultMessage);
        this.trackFreshImageMessage(toolResultMessage);

        messages = this.applyNotesRollover(messages);

        // B-3: tell the model which of its requested tool calls were dropped by
        // the per-turn cap so it can re-issue them, instead of silently assuming
        // they ran. Appended to the same user message that carries the results.
        if (droppedToolCalls.length > 0) {
          tlog.info("turn.tool_calls_capped", {
            cat: "turn",
            executed: toolCalls.length,
            dropped: droppedToolCalls.length,
            cap: this.config.maxToolCallsPerTurn,
          });
          const droppedNames = droppedToolCalls.map((t) => t.toolName).join(", ");
          // Separate user message (not folded into the tool_result blocks) so the
          // OpenAI converter — which lifts tool_results into standalone role:tool
          // messages — keeps the reminder as a plain user turn after them.
          this.appendContextReminder(messages, {
            role: "user",
            content:
              `<system-reminder>Only the first ${toolCalls.length} of your ${response.toolCalls.length} ` +
              `tool calls ran this turn (per-turn limit is ${this.config.maxToolCallsPerTurn}). ` +
              `These were NOT executed and produced no result — do NOT assume they ran: ${droppedNames}. ` +
              `Re-issue the ones you still need in the next turn.</system-reminder>`,
          });
        }

        // Tool results just pushed; recompute ctx so the bar updates *before*
        // the next model round-trip — large tool outputs can move it sharply.
        this.emitCtxFromMessages(messages);

        // A trusted tool marked a run boundary. reply_committed: the
        // authoritative user-facing reply is recorded — another model request
        // could only produce duplicate tools or stray assistant text.
        // background_notification: async work was launched whose completion
        // notification will wake this Session, so the run parks instead of
        // asking the model for another step with no new evidence. One batch
        // may pend both; the park wins so the completion finds a parked run.
        const replyCommitted = this.deps.peekToolRunYield?.("reply_committed") === true;
        const backgroundWait = this.deps.peekToolRunYield?.("background_notification") === true;
        if (backgroundWait) {
          // Close the current model turn before a queued steer re-drives it;
          // interrupt-and-redrive swaps the turn signal at this boundary.
          this.finalizeModelTurn();
          if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
            // A user message arrived while the batch was executing. The
            // committed reply answered the previous content only — lift the
            // reply barrier so the re-driven round can answer the new message
            // (a later GatewayReply replaces the pending draft, so the host
            // still delivers a single reply), and
            // keep any background park pending across the extra round.
            if (replyCommitted) this.deps.consumeToolRunYield?.("reply_committed");
            continue;
          }
          // Park before complete_goal so a single batch cannot launch
          // unfinished background work and simultaneously claim the enclosing
          // Goal is done.
          const wait = this.takeBackgroundWait();
          if (wait) {
            tlog.info("turn.background_notification_wait", { cat: "turn" });
            messages = this.redactConsumedSensitiveToolResults(messages);
            return {
              text: finalText,
              reason: "completed",
              messages,
              ...wait,
            };
          }
        }
        // Lift the reply barrier for a queued steer, but first let successful
        // Goal control from this batch settle before ending or re-driving.
        const stopForCommittedReply =
          replyCommitted && this.deps.consumeToolRunYield?.("reply_committed");

        // Goal mode P0: explicit completion. If the model called complete_goal,
        // it has DECLARED the goal done — short-circuit to "completed" WITHOUT
        // running the judge hook. The tool's result is already in `messages`
        // above so the summary lands in the transcript. Reset the stop-block
        // counter so a prior judge-driven block streak doesn't leak out. Also
        // clear the PERSISTED goal so a later bare send doesn't re-inherit a goal
        // the model just declared finished (the judge's onMet does this when IT
        // decides; a self-report must do the same, else the goal outlives its
        // completion and re-arms every follow-up turn).
        const completeGoalRequested =
          !!this.goalTracker &&
          isSameGoalVersion(requestedGoalVersion, this.config.goal) &&
          toolCalls.some(
            (tc) =>
              tc.toolName === COMPLETE_GOAL_TOOL_NAME &&
              results.some((result) => result.id === tc.id && !result.isError),
          );
        if (completeGoalRequested) {
          const persisted = this.deps.clearPersistedGoal?.("completed") !== false;
          if (persisted) {
            tlog.info("turn.goal_self_reported_complete", { cat: "goal" });
            this.config.onStream?.({
              type: "goal_progress",
              goalId: this.config.goal?.goalId,
              revision: this.config.goal?.revision,
              status: "met",
              round: this.stopBlockCount + 1,
            });
            this.stopBlockCount = 0;
            this.finalizeModelTurn();
            if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
              continue;
            }
            messages = this.redactConsumedSensitiveToolResults(messages);
            return { text: finalText, reason: "completed", messages };
          }
          tlog.warn("turn.goal_self_reported_complete_persist_failed", { cat: "goal" });
          this.appendContextReminder(messages, {
            role: "user",
            content:
              "<system-reminder>complete_goal 未能持久化完成状态；目标仍处于活动状态。请不要宣称已经结束，并在会话状态恢复可写后重试。</system-reminder>",
          });
        }

        // Goal mode: user-initiated cancellation. cancel_goal is the "strong
        // intent" escape hatch — honor it ONLY when confirm===true (the guard the
        // tool advertises). A confirmed cancel stops the run AND clears the
        // persisted goal so it never re-arms; an unconfirmed call is a no-op here
        // (the tool's own result string already told the model it was ignored).
        const confirmedCancel = toolCalls.some(
          (tc) =>
            tc.toolName === CANCEL_GOAL_TOOL_NAME &&
            tc.args?.confirm === true &&
            results.some((result) => result.id === tc.id && !result.isError),
        );
        if (
          this.goalTracker &&
          isSameGoalVersion(requestedGoalVersion, this.config.goal) &&
          confirmedCancel &&
          !completeGoalRequested
        ) {
          const persisted = this.deps.clearPersistedGoal?.("cancelled") !== false;
          if (persisted) {
            tlog.info("turn.goal_user_cancelled", { cat: "goal" });
            this.stopBlockCount = 0;
            this.config.onStream?.({
              type: "goal_cleared",
              goalId: this.config.goal?.goalId,
              revision: this.config.goal?.revision,
            });
            this.finalizeModelTurn();
            if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
              continue;
            }
            return {
              text: finalText,
              reason: "completed",
              messages,
              completionKind: "goal_control_stop",
            };
          }
          tlog.warn("turn.goal_user_cancelled_persist_failed", { cat: "goal" });
          this.appendContextReminder(messages, {
            role: "user",
            content:
              "<system-reminder>cancel_goal 未能持久化删除状态；目标仍处于活动状态。请在会话状态恢复可写后重试。</system-reminder>",
          });
        }

        if (stopForCommittedReply) {
          this.finalizeModelTurn();
          if (await this.consumeQueuedSteer(messages, "finalize_backfill")) continue;
          tlog.info("turn.reply_committed_stop", { cat: "turn" });
          messages = this.redactConsumedSensitiveToolResults(messages);
          return { text: finalText, reason: "completed", messages };
        }

        // Token budget check
        const totalOutputTokens = this.deps.model.getOutputTokens?.() ?? 0;
        const budgetDecision = checkTokenBudget(
          totalOutputTokens,
          this.config.tokenBudget ?? Infinity,
          budgetTracker,
        );
        if (budgetDecision === "stop") {
          tlog.info("turn.budget_stop", {
            cat: "turn",
            outputTokens: totalOutputTokens,
            budget: this.config.tokenBudget,
          });
          this.config.onStream?.({
            type: "assistant_message",
            messageId: assistantMessageId,
            message: { role: "assistant", content: finalText },
          });
          messages.push({
            role: "assistant",
            content: assistantHistoryContent(response, [], finalText),
          });
          this.finalizeModelTurn();
          if (await this.consumeQueuedSteer(messages, "finalize_backfill")) {
            continue;
          }
          messages = this.redactConsumedSensitiveToolResults(messages);
          return {
            text: finalText,
            reason: "completed",
            messages,
            completionKind: "limit_stop",
          };
        }
        if (budgetDecision === "nudge") {
          this.appendRunReminder(messages, RUN_LIMIT_REMINDERS.tokenBudget);
        }

        // Investigation guard: end-of-turn check. If too many consecutive
        // read-only turns went by without any user-visible text or side-effecting
        // tool, inject a reminder that will land at the top of the next turn.
        const guard = this.deps.toolExecutor.getInvestigationGuard();
        if (guard) {
          guard.noteText(response.text);
          const turnReminder = guard.turnEnded(this.turnCount);
          if (turnReminder) {
            this.appendRunReminder(messages, turnReminder);
            tlog.info("guard.silent_turn", { cat: "guard", turn: this.turnCount });
          }
        }

        // Task guard: nudge the model if it has an in_progress task that
        // hasn't moved in several turns. TaskCreate is sticky in working
        // memory for the first few turns only; without this, the spinner
        // runs forever on tasks the model has mentally finished.
        const taskGuard = this.deps.toolExecutor.getTaskGuard();
        if (taskGuard) {
          const taskReminder = taskGuard.turnEnded(this.turnCount);
          if (taskReminder) {
            this.appendRunReminder(messages, taskReminder);
            tlog.info("guard.stale_task", { cat: "guard", turn: this.turnCount });
          }
        }

        // Hook: turn end
        await this.emitHook("on_turn_end", {
          turnNumber: this.turnCount,
          hasToolUse: true,
          toolCallCount: toolCalls.length,
        });

        this.finalizeModelTurn();

        tlog.info("turn.end", {
          cat: "turn",
          duration_ms: Date.now() - turnStartedAt,
          outcome: "continue",
        });
      }
    } catch (err) {
      // Unexpected throw from the per-turn scaffolding (manageAsync, hooks,
      // guards). Patch any dangling tool_use so a later resume isn't poisoned,
      // surface the error to the UI, and return a terminal reason so the
      // engine's post-run saveState records model_error instead of leaving
      // the session stuck at "active".
      this.patchOrphanedToolUses(messages);
      // If the model already returned, this is still a completed model turn.
      // The idempotent helper is a no-op when its normal branch finalized first.
      this.finalizeModelTurn();
      // A user-initiated Stop also bubbles here (an AbortError thrown from the
      // per-turn scaffolding). Treat it as a clean abort, not a model_error —
      // no error event, so the UI shows only the "你停止了本轮" line.
      if (isAbortError(err) || this.config.signal?.aborted) {
        this.markStopped();
        messages = this.redactConsumedSensitiveToolResults(messages);
        return { text: finalText, reason: "aborted_streaming", messages };
      }
      this.currentTurnLog.error("turn.unhandled_error", {
        cat: "turn",
        error: (err as Error).message,
        stack: (err as Error).stack?.split("\n").slice(0, 4).join("\n"),
      });
      this.config.onStream?.({ type: "error", error: formatFriendlyError(err) });
      messages = this.redactConsumedSensitiveToolResults(messages);
      return {
        text: finalText,
        reason: "model_error",
        ...(err instanceof LLMQuotaError ? { modelFailure: "quota" as const } : {}),
        messages,
      };
    }

    // Pause/delete may have landed while the final allowed tool batch was
    // draining. Do not cross that safe boundary into an extra summary request.
    if (this.goalControlStopRequested) {
      messages = this.redactConsumedSensitiveToolResults(messages);
      return { text: finalText, reason: "completed", messages };
    }

    // Max turns reached — do one final summarization call (no tools)
    logger.warn("turn.max_turns_reached", {
      cat: "turn",
      maxTurns: this.config.maxTurns,
      turnCount: this.turnCount,
    });

    await this.consumeQueuedSteer(messages, "finalize_backfill");
    if (this.goalControlStopRequested) {
      messages = this.redactConsumedSensitiveToolResults(messages);
      return { text: finalText, reason: "completed", messages };
    }
    this.deps.onAgentControlState?.("model");
    const hasPendingSensitiveToolResults = this.sensitiveToolResultRedactions.size > 0;
    messages = this.prepareMessagesForModel(messages);
    if (hasPendingSensitiveToolResults) {
      logger.info("turn.sensitive_tool_result_context_management_skipped", {
        cat: "turn",
        count: this.sensitiveToolResultRedactions.size,
        phase: "max_turns_summary",
      });
    } else {
      messages = await this.compactMessages(messages);
      if (this.config.signal?.aborted) {
        this.markStopped();
        return { text: finalText, reason: "aborted_streaming", messages };
      }
    }
    this.config.syncRunContext?.(messages);
    if (this.goalControlStopRequested) {
      messages = this.redactConsumedSensitiveToolResults(messages);
      return { text: finalText, reason: "completed", messages };
    }
    this.appendRunReminder(messages, RUN_LIMIT_REMINDERS.summary);
    this.emitCtxFromMessages(messages);

    let summaryResponse: LLMResponse;
    let stopped = false;
    try {
      if (this.goalControlStopRequested) {
        messages = this.redactConsumedSensitiveToolResults(messages);
        return { text: finalText, reason: "completed", messages };
      }
      const onStream = this.reply.track(this.config.onStream);
      const summaryMessages = this.requestMessages(this.prepareMessagesForModel(messages));
      summaryResponse = await this.deps.model.call(
        this.deps.systemPrompt,
        summaryMessages,
        [], // No tools available for summary turn
        onStream,
        this.config.signal,
        {
          ...this.modelCallRecordingOptions(summaryMessages, undefined, false),
          attemptBudget: this.createStepBudget(),
        },
      );
      this.noteModel(summaryResponse);
      if (summaryResponse.usage?.promptTokens !== undefined) {
        this.recordResponseUsage(summaryResponse, "primary", false);
        this.emitCtxFromUsage(summaryResponse.usage, summaryMessages);
      }
      if (this.goalTracker && summaryResponse.usage) {
        recordGoalUsage(
          this.goalTracker,
          (summaryResponse.usage.promptTokens ?? 0) + (summaryResponse.usage.completionTokens ?? 0),
        );
      }
      messages = this.markPendingImagesConsumed(messages);
    } catch (err) {
      stopped = isAbortError(err) || this.config.signal?.aborted === true;
      // If even summary fails, just return what we have
      if (!stopped && err instanceof ModelRequestBoundaryError) {
        this.config.onStream?.({ type: "error", error: formatFriendlyError(err) });
        return { text: finalText, reason: "model_error", messages };
      }
      if (!stopped) this.currentTurnLog.warn("turn.summary_failed", { cat: "turn" });
      summaryResponse = this.reply.cutOff();
    }

    messages = this.redactConsumedSensitiveToolResults(messages);
    if (stopped || this.config.signal?.aborted) {
      finalText = this.keepReply(messages, summaryResponse, true) || finalText;
      return { text: finalText, reason: "aborted_streaming", messages };
    }
    finalText = summaryResponse.text || finalText;
    if (finalText) {
      this.config.onStream?.({
        type: "assistant_message",
        message: { role: "assistant", content: finalText },
      });
      if (summaryResponse.text) this.keepReply(messages, summaryResponse);
      else messages.push({ role: "assistant", content: finalText });
    }
    return {
      text: finalText,
      reason: "max_turns",
      messages,
      ...(this.config.goal ? { goalTermination: "max_turns_exhausted" as const } : {}),
      ...(this.config.goal ? { goalTerminationRound: this.stopBlockCount } : {}),
    };
  }

  private calibrateRequestToolSchema(
    tools: readonly import("../types.js").ToolDefinition[],
  ): string {
    const digest = toolSchemaDigest(tools);
    if (this.deps.contextManager.setRequestToolSchemaDigest?.(digest)) {
      this.deps.ctxOverheadStore.set(this.deps.sessionId, 0);
    }
    return digest;
  }

  private async refreshModelToolPrefix(): Promise<void> {
    const tools =
      this.deps.getTools?.() ?? this.deps.runToolSurface?.requestSnapshot() ?? this.deps.tools;
    const previousTools = this.modelStepTools ?? this.deps.tools;
    const behaviorToolNames = this.deps.runToolSurface?.behaviorSnapshot();
    const digest = this.calibrateRequestToolSchema(tools);
    const toolsChanged = tools !== previousTools && digest !== toolSchemaDigest(previousTools);
    if (toolsChanged) this.deps.ctxOverheadStore.set(this.deps.sessionId, 0);
    const behaviorChanged =
      behaviorToolNames !== this.modelStepBehaviorToolNames &&
      JSON.stringify(behaviorToolNames) !== JSON.stringify(this.modelStepBehaviorToolNames);
    if (this.deps.getSystemPrompt && (toolsChanged || behaviorChanged)) {
      // Deferred declarations belong only to the wire directory. Prompt tool
      // listings use the frozen eager surface. The composer separately reads the
      // cycle's behavior catalog, which can change on a behavior-only cold rebase.
      this.deps.systemPrompt = await this.deps.getSystemPrompt(
        this.deps.runToolSurface?.snapshot() ?? tools.filter((tool) => !tool.deferLoading),
      );
    }
    this.modelStepTools = tools;
    this.modelStepBehaviorToolNames = behaviorToolNames;
  }

  /** Ignore model metadata, including on early streamed previews and resolved wrappers. */
  private presentedCall({
    presentation: _untrusted,
    browser: _browser,
    uiVisibility: _visibility,
    ...call
  }: ToolCall): ToolCall {
    const presentation = this.deps.toolExecutor.presentationOf?.(call.toolName);
    return presentation ? { ...call, presentation } : call;
  }

  private toolIdentityStream(onStream: StreamCallback): StreamCallback {
    const deferredWrapperIds = new Set<string>();
    return (event) => {
      // Wait for complete wrapper arguments, then publish one resolved start.
      // Hosts ignore duplicate starts or render duplicate cards for the same id.
      if (event.type === "tool_use_start" && event.toolCall.toolName === "CallTool") {
        deferredWrapperIds.add(event.toolCall.id);
        return;
      }
      if (event.type === "tool_use_args_delta" && deferredWrapperIds.has(event.toolCallId)) return;
      if (event.type === "tool_use_start") {
        this.streamedToolIds.add(event.toolCall.id);
        return onStream({ ...event, toolCall: this.presentedCall(event.toolCall) });
      }
      return onStream(event);
    };
  }

  /**
   * The run ends at this reply and nothing will replace it. The user has read
   * it, so it stays part of the conversation, finished or not. Returns its text.
   */
  private keepReply(messages: Message[], response: LLMResponse, stopped = false): string {
    const kept = this.reply.keep(response, messages, this.deps.transcript);
    if (kept) this.lastCompletedModelTurn = this.turnCount;
    if (stopped) this.markStopped();
    this.finalizeModelTurn();
    if (kept === "unfinished")
      this.appendContextReminder(messages, { role: "user", content: UNFINISHED_REPLY_REMINDER });
    return response.text;
  }

  /** A whole new reply is about to be shown: withdraw what the last attempt showed. */
  private restartReply(assistantMessageId: string): void {
    this.config.onStream?.({ type: "tombstone", messageId: assistantMessageId });
    this.revokeToolPlaceholders();
    this.config.onStream?.({
      type: "stream_request_start",
      turnNumber: this.turnCount,
      messageId: assistantMessageId,
    });
  }

  /** These previews were never dispatched. Replacement IDs may differ or repeat. */
  private revokeToolPlaceholders(): void {
    for (const id of this.streamedToolIds)
      this.config.onStream?.({ type: "tombstone", messageId: id });
    this.streamedToolIds.clear();
  }

  private createStepBudget() {
    return this.deps.model.createAttemptBudget?.(
      this.currentModelBudget(),
      this.sensitiveToolResultRedactions.size > 0,
      // A Goal also pays for the requests that failed before the one that answered.
      (tokens) => this.goalTracker && recordGoalUsage(this.goalTracker, tokens),
    );
  }

  private goalDeadlineReached(error: unknown): boolean {
    const tracker = this.goalTracker;
    return (
      error instanceof ModelAttemptBudgetError &&
      !this.config.signal?.aborted &&
      tracker?.goal.timeBudgetMs !== undefined &&
      Date.now() + (this.config.modelBudget?.cleanupReserveMs ?? 0) >=
        tracker.startedAtMs + tracker.goal.timeBudgetMs
    );
  }

  currentModelBudget(): RunModelBudget | undefined {
    const tracker = this.goalTracker;
    return constrainModelBudget(
      this.config.modelBudget,
      tracker && tracker.goal.timeBudgetMs !== undefined
        ? tracker.startedAtMs + tracker.goal.timeBudgetMs
        : undefined,
    );
  }

  private requestMessages(history: Message[]): Message[] {
    const context = this.config.requestContext;
    if (!context) return history;
    const { prefix, beforeInput } = context;
    const messages = [...history];
    if (beforeInput) {
      // A rollover can remove the original input. In that case keep the
      // context together at the front, never between a tool call and its result.
      const start = this.config.runStartMessage;
      messages.splice(start ? Math.max(0, messages.indexOf(start)) : 0, 0, beforeInput);
    }
    if (prefix) messages.unshift(prefix);
    return messages;
  }

  /**
   * Record which model answers: what the request asks for, then what the
   * provider reports. Only a change is published.
   */
  private noteModel(response?: LLMResponse): void {
    const requested = this.deps.model.getRequestedModel?.();
    if (!requested) return;
    const { effort } = requested;
    const id = response ? response.model?.trim() : requested.model;
    const asked = JSON.stringify([requested.model, effort]);
    // The next step asks for the same model again. What answered stands.
    if (!id || (!response && this.modelNoted?.asked === asked)) return;
    const noted = JSON.stringify([id, effort]);
    const changed = this.modelNoted?.noted !== noted;
    this.modelNoted = { asked, noted };
    if (!changed) return;
    const model = turnModel(id, effort);
    this.deps.transcript.append("turn_model", { ...model });
    this.config.onStream?.({ type: "turn_model", ...model });
  }

  private async callModelWithFallback(messages: Message[], assistantMessageId: string) {
    this.noteModel();
    const response = await this.requestWithFallback(messages, assistantMessageId);
    this.noteModel(response);
    return response;
  }

  private async requestWithFallback(history: Message[], assistantMessageId: string) {
    const messages = this.requestMessages(history);
    this.noteRequestDispatched(messages);
    const attemptBudget = this.createStepBudget();
    const recordingOptions = () => ({
      ...this.modelCallRecordingOptions(messages, assistantMessageId),
      attemptBudget,
    });
    // Wrap stream callback to track tool_use_start events and reactive compaction
    let streamingResponseTokens = 0;
    let reactiveBucket = -1;
    const wrappedStream: StreamCallback | undefined = this.config.onStream
      ? (event) => {
          // Track accumulating response size for reactive compaction
          if (event.type === "text_delta" && event.text) {
            streamingResponseTokens += Math.ceil(event.text.length / 4);
          }
          // Reactive compaction warning: if nearing context limit mid-stream,
          // log a warning (actual compaction happens between turns). Gated to
          // fire once per 2000-token bucket crossed — the old `% 2000 === 0`
          // check essentially never matched the running accumulator.
          const probe = crossedReactiveThreshold(streamingResponseTokens, reactiveBucket);
          if (probe.crossed) {
            reactiveBucket = probe.bucket;
            if (this.deps.contextManager.shouldReactiveCompact(messages, streamingResponseTokens)) {
              this.currentTurnLog.warn("turn.reactive_compact_warning", {
                cat: "turn",
                responseTokens: streamingResponseTokens,
                turn: this.turnCount,
              });
            }
          }
          return this.config.onStream!(event);
        }
      : undefined;

    try {
      return await this.deps.model.call(
        this.deps.systemPrompt,
        messages,
        this.currentTools,
        this.toolIdentityStream(this.reply.track(wrappedStream)),
        this.config.signal,
        recordingOptions(),
      );
    } catch (err) {
      // If it's a context or rate limit error, don't fallback — propagate
      if (err instanceof ContextLimitError) throw err;
      if (err instanceof ModelRequestBoundaryError) throw err;

      // User cancelled (ESC / Stop / run signal). Falling back to a
      // non-streaming call here re-sends the whole request the user just
      // aborted. Propagate so the run unwinds cleanly instead of doing
      // more work after cancellation.
      //
      // Check the run signal too, not only isAbortError(err): when a streaming
      // request is aborted the error sometimes surfaces as a generic
      // `Error: Request was aborted.` whose `name` is NOT "AbortError"
      // (wrapping strips it), so isAbortError misses it and we'd fall back —
      // re-issuing the cancelled request, which then throws "Aborted before
      // LLM request" from withRetry and surfaces as a scary error on what was
      // really just a cancel. The signal is the authoritative cancel source.
      if (isAbortError(err) || this.config.signal?.aborted) throw err;

      // Pause/delete arrived while the streaming attempt was in flight. A
      // non-streaming fallback would be a brand-new provider request after the
      // promised safe boundary, so settle the step with what it got to.
      if (this.goalControlStopRequested) {
        this.revokeToolPlaceholders();
        return this.reply.cutOff();
      }

      // Sensitive tool results are model-facing exactly once. A streaming
      // fallback would re-send the same pending plaintext in a second request,
      // so fail the turn and let the unified exit redact returned history.
      if (this.sensitiveToolResultRedactions.size > 0) {
        this.currentTurnLog.warn("turn.streaming_fallback_skipped_sensitive", {
          cat: "turn",
          error: (err as Error).message,
        });
        throw err;
      }

      if (
        attemptBudget?.hasCapacity() === false ||
        isClientError(err) ||
        err instanceof LLMQuotaError
      ) {
        throw err;
      }
      this.currentTurnLog.warn("turn.streaming_fallback", {
        cat: "turn",
        error: (err as Error).message,
      });

      // Retry without streaming
      const response = await this.deps.model.callWithoutStreaming(
        this.deps.systemPrompt,
        messages,
        this.currentTools,
        this.config.signal,
        recordingOptions(),
      );
      // Stopped while waiting: what the user has read is still the first attempt.
      if (this.config.signal?.aborted) return { ...this.reply.cutOff(), usage: response.usage };
      // The replacement goes into the failed stream's slot, as deltas, so
      // delta-based clients receive the same text/reasoning as clients which
      // reconcile the final assistant_message. The facade has already
      // persisted this response once; these are presentation events.
      this.restartReply(assistantMessageId);
      if (response.reasoningContent) {
        this.config.onStream?.({ type: "thinking_delta", text: response.reasoningContent });
      }
      if (response.text) this.config.onStream?.({ type: "text_delta", text: response.text });
      return response;
    }
  }

  get currentTurn(): number {
    return this.turnCount;
  }

  private async consumeQueuedSteer(
    messages: Message[],
    source: "normal_step" | "finalize_backfill",
  ): Promise<boolean> {
    let consumed = false;
    const goalControl = this.pendingGoalControlMessage;
    this.pendingGoalControlMessage = null;
    if (
      goalControl &&
      this.config.goal?.paused !== true &&
      this.config.goal?.goalId === goalControl.goalId &&
      (this.config.goal?.revision ?? 1) === (goalControl.revision ?? 1)
    ) {
      const content = `<system-reminder>\n${goalControl.text}\n</system-reminder>`;
      const message: Message = { role: "user", content };
      messages.push(message);
      this.deps.transcript.appendMessage("user", content, {
        injected: true,
        source: "goal-control",
      });
      consumed = true;
    }
    const directionConsumed = await this.consumeQueuedAgentDirections(messages, source);
    const steered = this.deps.consumeSteer?.(source) ?? [];
    consumed ||= directionConsumed;
    for (let index = 0; index < steered.length; index++) {
      const item = steered[index]!;
      const { id, text, clientMessageId } = item;
      if (!text) continue;
      if (clientMessageId && this.deps.claimClientMessageId?.(clientMessageId, "steer") === false) {
        logger.info("steer.submit.duplicate_ignored", {
          clientMessageId,
          steerId: id,
          sessionId: this.deps.sessionId,
          source,
        });
        continue;
      }
      let content: string | ContentBlock[];
      try {
        content = this.deps.buildSteerUserMessageContent
          ? await this.deps.buildSteerUserMessageContent(item)
          : text;
      } catch (err) {
        if (clientMessageId) this.deps.releaseClientMessageId?.(clientMessageId);
        const pendingSuffix = steered.slice(index);
        this.deps.restoreSteer?.(pendingSuffix);
        logger.warn("steer.prepare.failed_requeued", {
          clientMessageId,
          steerId: id,
          sessionId: this.deps.sessionId,
          source,
          restoredCount: pendingSuffix.length,
          error: (err as Error).message,
        });
        break;
      }
      consumed = true;
      const message: Message = { role: "user", content };
      messages.push(message);
      this.trackFreshImageMessage(message);
      this.deps.transcript.appendMessage("user", content, { steerId: id, clientMessageId });
      this.deps.setOriginClientMessageId?.(clientMessageId);
      const display = outputUserMessage(
        { role: "user", content, clientMessageId },
        this.deps.sessionId,
        this.deps.cwd ?? "",
      );
      this.config.onStream?.({
        type: "steer_injected",
        text,
        id,
        sessionId: this.deps.sessionId,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(display.transcriptMessage ? { transcriptMessage: display.transcriptMessage } : {}),
      });
    }
    return consumed;
  }

  private async consumeQueuedAgentDirections(
    messages: Message[],
    source: "normal_step" | "finalize_backfill",
  ): Promise<boolean> {
    if (!this.deps.consumeAgentDirections) return false;
    this.deps.onAgentControlState?.("safe-point");
    const directions = this.deps.consumeAgentDirections();
    if (directions.length === 0) return false;
    directions.sort((left, right) => left.sequence - right.sequence);
    const content = buildAgentDirectionMessage(directions);
    const envelopeIds = directions.map((item) => item.id);
    const correlationIds = directions
      .map((item) => item.correlationId)
      .filter((value): value is string => value !== undefined);
    const hook = await this.emitHook("agent_direction_submit", {
      source: "agent-direction",
      authority: "agent",
      prompt: directions.map((item) => item.payload.prompt).join("\n"),
      envelopeIds,
      correlationIds,
      safePoint: source,
    });
    const message: Message = { role: "user", content };
    messages.push(message);
    this.deps.transcript.appendMessage("user", content, {
      injected: true,
      authority: "agent",
      source: "agent-direction",
      envelopeIds,
      correlationIds,
    });
    this.deps.onAgentDirectionsDelivered?.(envelopeIds);
    const hookInjection = wrapHookMessages(hook.messages);
    if (hookInjection) this.appendContextReminder(messages, hookInjection, true);
    return true;
  }

  /**
   * Generate synthetic error tool_results for any dangling tool_use blocks
   * that never received results (e.g. because the API call failed).
   * Prevents model confusion on the next turn.
   */
  private patchOrphanedToolUses(messages: Message[]): void {
    const { toolResultsInjected: totalPatched } = patchOrphanedToolUses(messages);
    if (totalPatched > 0) {
      this.currentTurnLog.warn("turn.patched_orphaned_tool_uses", {
        cat: "turn",
        count: totalPatched,
      });
    }
  }
}
