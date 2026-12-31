/**
 * Run finalize — the headless background-agent drain loop, the success-path
 * epilogue (persistence, hooks, memory pipeline trigger, session title,
 * result assembly) and the initialization-failure terminal result.
 */
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import {
  buildNotificationMessage,
  notificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import { logger } from "../logging/logger.js";
import { recordSessionEnd } from "../logging/session-recorder.js";
import {
  isEphemeralSessionState,
  type SessionBundle,
  type SessionStateFieldPatch,
} from "../session/session-manager.js";
import { foldRunUsage, type CumulativeUsageCounters } from "../session/usage.js";
import { goalBlocksAutomaticContinuation, type GoalTerminationReason } from "../goal/lifecycle.js";
import type { LegacyPetWorkDelegation, Message, TokenUsage } from "../types.js";
import type { LLMUsageTracker } from "../llm/types.js";
import type { LLMClientBase } from "../llm/client-base.js";
import type { HookEventName, HookResult } from "../hooks/events.js";
import { GoalContinuationHeld } from "./run-goal.js";
import { buildSessionTitle } from "./session-title.js";
import { formatFriendlyError } from "./friendly-error.js";
import { stripInjectedContextMessages } from "./injected-context-cache.js";
import { sessionCumulativeUsageUpdate } from "./run-state-persistence.js";
import type { TurnLoop } from "./turn-loop.js";
import type { EngineResult } from "./types.js";
import type { EngineRunOptions, RunBehaviorProfile } from "./run-types.js";
import { unadmittedRunInputIds } from "../session/run-input-admission.js";
import { isContextMessageEvent } from "../session/context-messages.js";
import { persistContextReminder } from "./context-reminders.js";

type TurnLoopRunResult = Awaited<ReturnType<TurnLoop["run"]>>;

/** Bind failure settlement to the claimed Session and its wrapped output stream. */
export function createRunFailureHandler(
  args: Omit<Parameters<typeof buildRunFailureResult>[0], "err" | "reason"> & {
    runId: string;
    sealForFinalization(): unknown;
    /** Publishes `session_started` if this run failed before announcing itself. */
    announceStart?(): void;
    /** Hands back the messages sent into this run, before its terminal. Never throws. */
    closeSteering?(): void;
  },
): (error: unknown) => Promise<EngineResult> {
  return async (err) => {
    try {
      await args.sealForFinalization();
    } catch {
      /* Failure remains non-completed; in-memory fences were installed first. */
    }
    try {
      // The input is already recorded. Its terminal needs its own turn to end.
      args.announceStart?.();
    } catch {
      /* An observer or journal failure cannot hide the terminal below. */
    }
    args.closeSteering?.();
    if (err instanceof GoalContinuationHeld) {
      args.session.state.status = "aborted_streaming";
      delete args.session.state.lastCompletionKind;
      delete args.session.state.lastModelStop;
      args.persistFinalRunState(args.session.state);
      recordSessionEnd(args.session.state.sessionId, {
        runId: args.runId,
        reason: "aborted_streaming",
        turns: 0,
      });
      args.options?.onStream?.({
        type: "turn_complete",
        reason: "aborted_streaming",
        runId: args.runId,
        text: err.message,
      });
      const held: EngineResult = {
        runId: args.runId,
        sessionId: args.session.state.sessionId,
        reason: "aborted_streaming",
        text: err.message,
        turnCount: 0,
        goalContinuationHeld: { retryGoalId: err.retryGoalId },
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
      if (args.options?.clientMessageId)
        appendClientRunReceipt(args.session, args.options.clientMessageId, held);
      return held;
    }
    const failed = buildRunFailureResult({
      ...args,
      err,
      reason: args.options?.signal?.aborted ? "aborted_streaming" : "model_error",
    });
    failed.runId = args.runId;
    if (args.options?.clientMessageId)
      appendClientRunReceipt(args.session, args.options.clientMessageId, failed);
    return failed;
  };
}

/** A receipt write failure cannot relabel an already finalized model result. */
export function appendClientRunReceipt(
  session: SessionBundle,
  clientMessageId: string,
  result: EngineResult,
): void {
  try {
    session.transcript.appendRunResult(clientMessageId, result);
  } catch (error) {
    logger.warn("engine.client_message.receipt_persist_failed", {
      sessionId: session.state.sessionId,
      clientMessageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** engine.ts:headless 一次性 run 的后台子代理排水循环。 */
export async function drainHeadlessBackgroundAgents(args: {
  sid: string;
  session: SessionBundle;
  signal: AbortSignal | undefined;
  initialResult: TurnLoopRunResult;
  runTurnLoop: (messages: Message[]) => Promise<TurnLoopRunResult>;
  applyGoalTermination: (
    termination: GoalTerminationReason | undefined,
    round: number | undefined,
  ) => void;
  waitForBackgroundAgentChange: (sid: string, signal?: AbortSignal) => Promise<boolean>;
  waitForBackgroundAgentChangeOrTimeout: (sid: string, ms: number) => Promise<boolean>;
  getFirstGoalTermination: () => GoalTerminationReason | undefined;
  setFirstGoalTermination: (t: GoalTerminationReason | undefined) => void;
}): Promise<TurnLoopRunResult> {
  const { sid, session } = args;
  let result = args.initialResult;
  let aborted = args.signal?.aborted === true;
  // Loop: a summarize turn can spawn a NEW background sub-agent; keep
  // draining + summarizing until none remain. turnCount accumulates, so
  // the turn-loop's maxTurns still bounds runaway re-summarization.
  for (;;) {
    // A one-shot run can also ask a user question. Keep background results in
    // the mailbox for their answer instead of entering a new summarize turn.
    if (result.modelStop || goalBlocksAutomaticContinuation(session.state.goalLifecycle)) break;
    while (!aborted && asyncAgentRegistry.hasRunningForSession(sid)) {
      aborted = await args.waitForBackgroundAgentChange(sid, args.signal);
      if (goalBlocksAutomaticContinuation(session.state.goalLifecycle)) break;
    }
    if (goalBlocksAutomaticContinuation(session.state.goalLifecycle)) break;
    let pending = notificationQueue.drainAll(sid);
    if (aborted && pending.length === 0) {
      // Abort race: an agent calls markCompleted (registry notify) and only
      // THEN enqueue (queue notify) as two separate statements. If the abort
      // fired before that agent's completion `.then` ran, the while above
      // exited on `aborted`, this drainAll caught nothing, and a naive
      // `break` here would drop the agent's output. Give still-settling
      // agents a bounded window to finish enqueuing, then drain once more.
      // Each wait is timeout-bounded so a genuinely stuck (never-completing)
      // agent can't hang abort cleanup forever — we'd rather lose nothing in
      // the common case and not hang in the pathological one.
      for (let i = 0; i < 20 && asyncAgentRegistry.hasRunningForSession(sid); i++) {
        const changed = await args.waitForBackgroundAgentChangeOrTimeout(sid, 25);
        if (!changed) break; // timed out with no state change → stop waiting
      }
      pending = notificationQueue.drainAll(sid);
      if (pending.length === 0) break;
    } else if (pending.length === 0) {
      break;
    }
    const injected: Message = {
      role: "user",
      content: `<system-reminder>\n${buildNotificationMessage(pending)}\n</system-reminder>`,
    };
    // Engine context, not the user's input: stored as a context reminder, so
    // no user bubble, title, memory extraction or interleaving check counts
    // it, live or replayed. It is stored whether or not the loop is
    // re-entered: the model is sent it, so a replay from disk must contain it
    // at the same position.
    persistContextReminder(session.transcript, injected);
    if (aborted || args.getFirstGoalTermination()) {
      // A goal termination is also a hard boundary: retain the notification
      // for recovery, but never re-enter TurnLoop (which would reset its
      // run-scoped goal budget tracker and could overwrite the first reason).
      result = { ...result, messages: [...result.messages, injected] };
      break;
    }
    result = await args.runTurnLoop([...result.messages, injected]);
    args.setFirstGoalTermination(args.getFirstGoalTermination() ?? result.goalTermination);
    args.applyGoalTermination(result.goalTermination, result.goalTerminationRound);
  }
  return result;
}

/** engine.ts:成功路径收尾(缓存/日志/钩子/记忆/标题/终态/结果)。 */
export async function finalizeRunSuccess(args: {
  session: SessionBundle;
  result: TurnLoopRunResult;
  firstGoalTermination: GoalTerminationReason | undefined;
  turnCount: number; // turnLoop.currentTurn
  /** Close of the final model turn (turn_boundary + onTurnBoundary), timed by TurnLoop. */
  lastTurnBoundaryMs?: number;
  getRunUsage: () => LLMUsageTracker;
  getRunCacheUsage: () => TokenUsage;
  usageBaseline: TokenUsage;
  userContextMsg: Message | null;
  setCompactedMessages: (sid: string, messages: Message[]) => void;
  setLastMessages: (messages: Message[]) => void;
  options: EngineRunOptions | undefined;
  emitHook: (
    event: HookEventName,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<HookResult>;
  cwd: string;
  llmClient: LLMClientBase;
  auxSummaryClient: LLMClientBase;
  recordExternalBilledUsage: (usage: TokenUsage) => CumulativeUsageCounters;
  runMemoryPipeline: (
    transcript: SessionBundle["transcript"],
    sessionId: string,
    cwd: string,
    llmClient: LLMClientBase,
    recordExternalBilledUsage: (usage: TokenUsage) => CumulativeUsageCounters,
  ) => Promise<void> | void;
  updatePersistedSessionState: (sid: string, patch: SessionStateFieldPatch) => void;
  persistFinalRunState: (state: SessionBundle["state"]) => boolean;
  markRunAccountingFinalized: () => void;
  costStoreSerialize: (() => Record<string, unknown>) | undefined;
  profile: RunBehaviorProfile | undefined;
  getProfileReportedResults: () => Record<string, unknown> | undefined;
  hasUnverifiedWrites?: () => boolean | Promise<boolean | "earlier">;
  hasIncompleteBatch?: () => Promise<boolean>;
  /** The parent model sees only this result's text, so the warning joins the answer there. */
  isSubAgent?: boolean;
}): Promise<EngineResult> {
  const finalizeStartedAt = performance.now();
  let sessionEndHookMs = 0;
  const {
    session,
    result: originalResult,
    firstGoalTermination,
    turnCount,
    getRunUsage,
    usageBaseline,
    userContextMsg,
    options,
    cwd,
    llmClient,
    auxSummaryClient,
    recordExternalBilledUsage,
    profile,
  } = args;
  let unverified: boolean;
  let earlier = false;
  // Seal pending operations for aborted/failed runs too; late callbacks must not
  // mutate an already published terminal receipt into apparent success.
  try {
    const pending = await args.hasUnverifiedWrites?.();
    earlier = pending === "earlier";
    unverified = pending === true;
  } catch {
    unverified = true;
  }
  let incompleteBatch: boolean;
  try {
    incompleteBatch = (await args.hasIncompleteBatch?.()) === true;
  } catch {
    incompleteBatch = true;
  }
  const blocked = unverified || incompleteBatch;
  const blockCompletion = originalResult.reason === "completed" && blocked;
  const verificationNotice = unverified
    ? "外部写操作尚未通过独立回读验证，任务未标记完成。请先确认已发送操作的实际结果，避免重复写入。"
    : "批量操作尚未全部完成验证。剩余项目已停止，不会自动继续；请在活动记录查看各项结果。";
  // Preserve the original model output as an audit record, followed by a Host
  // correction that survives both the next turn's cache and a disk replay.
  // An error stream event alone would leave the old success claim in history.
  const messages = blocked
    ? [...originalResult.messages, { role: "assistant" as const, content: verificationNotice }]
    : originalResult.messages;
  if (blocked) {
    session.transcript.appendMessage("assistant", verificationNotice, { authority: "system" });
  }
  const result: TurnLoopRunResult = blockCompletion
    ? {
        ...originalResult,
        reason: unverified ? "unverified_write" : "batch_incomplete",
        completionKind: undefined,
        backgroundWaitId: undefined,
        text: args.isSubAgent
          ? `${originalResult.text}\n\n${verificationNotice}`.trim()
          : verificationNotice,
        messages,
      }
    : blocked
      ? { ...originalResult, messages }
      : earlier
        ? {...originalResult,text: [originalResult.text,"此前的外部写操作尚未通过独立回读验证，请先核查结果，避免重复写入。"].filter(Boolean).join("\n\n")}
      : originalResult;
  if (blockCompletion) options?.onStream?.({ type: "error", error: verificationNotice });
  args.setLastMessages(result.messages);
  const cachedMessages = stripInjectedContextMessages(result.messages, userContextMsg);
  args.setCompactedMessages(session.state.sessionId, cachedMessages);

  logger.info("engine.done", {
    sessionId: session.state.sessionId,
    reason: result.reason,
    turns: turnCount,
    tokens: getRunUsage().totalTokens,
  });
  recordSessionEnd(session.state.sessionId, {
    reason: result.reason,
    turns: turnCount,
    cost: getRunUsage(),
  });

  // Session-level hook: fired symmetrically with on_session_start once
  // the turn loop has resolved (completion, error, or abort). Handlers
  // are notify-only — any returned messages are dropped because the run
  // is already over and there's no next turn to inject into.
  if (profile?.disableHooks !== true) {
    const sessionEndStartedAt = performance.now();
    await args.emitHook(
      "on_session_end",
      {
        sessionId: session.state.sessionId,
        reason: result.reason,
        turnCount,
      },
      options?.signal,
    );
    sessionEndHookMs = Math.round(performance.now() - sessionEndStartedAt);
  }

  // Ephemeral side chats must never leak into durable memory, even after
  // the user explicitly elevates tool permissions for a turn. Lifecycle
  // isolation is independent of the run-scoped behavior/permission mode.
  if (
    !unverified &&
    !isEphemeralSessionState(session.state) &&
    profile?.disableMemoryPipeline !== true
  ) {
    // Fire-and-forget memory pipeline: extract durable memories from the
    // transcript and conditionally trigger auto-dream consolidation.
    // Doesn't block the Engine result.
    void args.runMemoryPipeline(
      session.transcript,
      session.state.sessionId,
      cwd,
      llmClient,
      recordExternalBilledUsage,
    );
  }

  // Fire-and-forget session title generation — only after the FIRST turn.
  // Reuses the already-resolved auxSummaryClient (aux model, cheap). Best-
  // effort: failures never touch the run result. The renderer writes the
  // title into the sidebar on receipt of the session_title stream event.
  if (!unverified && profile?.disableSessionTitle !== true) {
    const events = session.transcript.getEvents();
    const pending = unadmittedRunInputIds(events);
    const messageEvents = events.filter(
      (event) => event.type === "message" && !pending.has(event.id),
    );
    // Engine context (ledger, hook reminders) is not something the user said.
    const userMsgEvents = messageEvents.filter(
      (e) => (e.data as { role?: string }).role === "user" && !isContextMessageEvent(e),
    );
    const userMsgCount = userMsgEvents.length;
    const onStream = options?.onStream;
    if (userMsgCount === 1 && onStream && result.text) {
      const sessionId = session.state.sessionId;
      const firstUserData = userMsgEvents[0]?.data as
        | { content?: unknown; displayText?: unknown }
        | undefined;
      const rawContent = firstUserData?.content;
      // Title what the user sees: a host may hide model-only framing behind displayText.
      const firstUserText =
        typeof firstUserData?.displayText === "string" && firstUserData.displayText.trim()
          ? firstUserData.displayText
          : typeof rawContent === "string"
            ? rawContent
            : JSON.stringify(rawContent ?? "");
      void buildSessionTitle(
        auxSummaryClient,
        firstUserText,
        result.text,
        recordExternalBilledUsage,
        options?.signal,
      )
        .then((title) => {
          if (title) {
            // Persist the title so it survives a localStorage wipe / disk
            // rebuild — it used to live only in the renderer's localStorage
            // index. Read the latest persisted state at callback time and
            // merge only title; the completed run's session.state snapshot
            // may already be stale after later serial session updates.
            args.updatePersistedSessionState(sessionId, { title });
            onStream({
              type: "session_title",
              sessionId,
              title,
            });
          }
        })
        .catch(() => {});
    }
  }

  // Update session state. Persist the raw terminal reason as the status so
  // callers can distinguish user-cancelled (aborted_streaming) from real
  // failures (model_error, prompt_too_long, ...) — previously every
  // non-completed outcome collapsed to "errored", which threw away the
  // distinction and misled anyone reading state.json.
  const transcriptFlushFailed = session.transcript.flushFailed();
  if (transcriptFlushFailed) {
    const failure = session.transcript.getFlushFailure();
    logger.error("engine.transcript_persistence_failed", {
      sessionId: session.state.sessionId,
      terminalReason: result.reason,
      degraded: true,
      ...failure,
    });
  }
  options?.onAgentProgress?.({ type: "phase", phase: "finalizing" });
  session.state.turnCount = turnCount;
  session.state.status = result.reason;
  if (result.reason === "completed" && result.completionKind) {
    session.state.lastCompletionKind = result.completionKind;
  } else {
    delete session.state.lastCompletionKind;
  }
  if (result.reason === "completed" && result.modelStop)
    session.state.lastModelStop = result.modelStop;
  else delete session.state.lastModelStop;
  if (result.reason === "completed") {
    session.state.completedSnapshotVersion = 1;
    if (!transcriptFlushFailed) {
      session.state.completedThroughEventId = session.transcript.getEvents().at(-1)?.id;
    }
  }
  // Session-cumulative (baseline + this run) for persistence...
  const usage = getRunUsage();
  session.state.tokenUsage = foldRunUsage(usageBaseline, usage);
  if (args.costStoreSerialize) {
    session.state.costState = args.costStoreSerialize();
  }
  const finalStatePersisted = args.persistFinalRunState(session.state);
  args.markRunAccountingFinalized();
  if (finalStatePersisted) {
    options?.onStream?.(sessionCumulativeUsageUpdate(session.state));
  }

  // Hook: agent end
  await args.emitHook(
    "on_agent_end",
    {
      sessionId: session.state.sessionId,
      reason: result.reason,
      turnCount,
    },
    options?.signal,
  );

  // Cache metrics use foreground responses even though billing includes helpers.
  // Zero preserves the last provider/estimate reading of live context size.
  const cacheUsage = args.getRunCacheUsage();
  options?.onStream?.({
    type: "usage_update",
    promptTokens: 0,
    cacheUsageVersion: 1,
    singleTurnPromptTokens: cacheUsage.promptTokens,
    singleTurnCacheReadTokens: cacheUsage.cacheReadTokens ?? 0,
    singleTurnCacheCreationTokens: cacheUsage.cacheCreationTokens ?? 0,
  });

  const runUsage = {
    promptTokens: usage.totalPromptTokens,
    completionTokens: usage.totalCompletionTokens,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.totalCacheReadTokens,
    cacheCreationTokens: usage.totalCacheCreationTokens,
  };

  // Emit completion
  const backgroundWait =
    result.completionKind === "background_wait" && result.backgroundWaitId
      ? { backgroundWaitId: result.backgroundWaitId }
      : {};
  options?.onStream?.({
    type: "turn_complete",
    reason: result.reason,
    text: result.text,
    ...(result.completionKind ? { completionKind: result.completionKind } : {}),
    ...backgroundWait,
    ...(usage.totalTokens > 0 ? { usage: runUsage } : {}),
  });

  // Structured results the active profile's run services reported, keyed
  // by profile id. petWorkDelegation stays as a compat mirror of
  // extensions.pet?.workDelegation until pet-aware hosts migrate.
  const profileReportedResults = args.getProfileReportedResults();
  const runExtensions =
    profile && profileReportedResults ? { [profile.id]: profileReportedResults } : undefined;
  const petWorkDelegationMirror = (
    runExtensions?.pet as { workDelegation?: LegacyPetWorkDelegation } | undefined
  )?.workDelegation;

  logger.info("engine.finalize_timing", {
    sessionId: session.state.sessionId,
    totalMs: Math.round(performance.now() - finalizeStartedAt),
    sessionEndHookMs,
    ...(args.lastTurnBoundaryMs !== undefined
      ? { lastTurnBoundaryMs: args.lastTurnBoundaryMs }
      : {}),
  });

  return {
    text: result.text,
    reason: result.reason,
    ...(result.completionKind ? { completionKind: result.completionKind } : {}),
    ...backgroundWait,
    ...(result.reason === "completed" && result.modelStop ? { modelStop: result.modelStop } : {}),
    ...(result.reason === "model_error" && result.modelFailure === "quota"
      ? { modelFailure: "quota" as const }
      : {}),
    goalTermination: firstGoalTermination,
    sessionId: session.state.sessionId,
    turnCount,
    usage: runUsage,
    ...(runExtensions ? { extensions: runExtensions } : {}),
    ...(petWorkDelegationMirror ? { petWorkDelegation: petWorkDelegationMirror } : {}),
  };
}

/** engine.ts catch 体:初始化失败 → model_error 终态 + 错误结果。 */
export function buildRunFailureResult(args: {
  err: unknown;
  runId?: string;
  session: SessionBundle;
  options: EngineRunOptions | undefined;
  reason?: "model_error" | "aborted_streaming";
  persistFinalRunState: (state: SessionBundle["state"]) => void;
}): EngineResult {
  const { err, session, options } = args;
  const reason = args.reason ?? "model_error";
  // The session is already persisted as active before runWithSid starts.
  // Initialization failures (client creation, MCP connection, prompt/hooks)
  // therefore need the same terminal lifecycle treatment as turn-loop errors.
  const error = formatFriendlyError(err);
  // A rejected reservation must not borrow the previous turn count or bill.
  // Keep cumulative Session accounting and post-admission failures intact.
  const unadmitted =
    args.runId && unadmittedRunInputIds(session.transcript.getEvents()).has(args.runId);
  if (unadmitted) session.state.turnCount = 0;
  session.state.status = reason;
  delete session.state.lastCompletionKind;
  delete session.state.lastModelStop;
  args.persistFinalRunState(session.state);
  const identity = args.runId ? { runId: args.runId } : {};
  session.transcript.appendError(error, { phase: "initialization", ...identity });
  logger.error("engine.run_lifecycle_failed", {
    sessionId: session.state.sessionId,
    error: err instanceof Error ? err.message : String(err),
  });
  recordSessionEnd(session.state.sessionId, {
    reason,
    turns: session.state.turnCount,
  });
  try {
    options?.onStream?.({ type: "error", error, ...identity });
  } finally {
    // A failed journal append latches the stream's recovery fence. Still send
    // the non-success terminal through that fence so the live clock can stop.
    options?.onStream?.({ type: "turn_complete", reason, ...identity });
  }

  const usage: Partial<TokenUsage> = unadmitted ? {} : session.state.tokenUsage;
  return {
    text: `ERROR: ${error}`,
    reason,
    sessionId: session.state.sessionId,
    turnCount: session.state.turnCount,
    usage: {
      promptTokens: usage.promptTokens ?? 0,
      completionTokens: usage.completionTokens ?? 0,
      totalTokens: usage.totalTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheCreationTokens: usage.cacheCreationTokens ?? 0,
    },
  };
}
