import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { currentUsageAttempt, currentUsageOwner } from "../cost-ledger/context.js";
import type { UsagePurpose } from "../cost-ledger/types.js";
import { logger } from "../logging/logger.js";
import type { LLMResponse, LLMStreamChunk } from "../types.js";
import type { CreateMessageOptions } from "./types.js";
import { attemptBudgetOf, type ModelAttemptBudget } from "./model-attempt-budget.js";

interface TimePoint {
  at: number;
  tick: number;
}

function now(): TimePoint {
  return { at: Date.now(), tick: performance.now() };
}

function elapsed(start: TimePoint, end: TimePoint): number {
  return Math.round((end.tick - start.tick) * 100) / 100;
}

interface Attempt {
  id: string;
  number: number;
  dispatch: TimePoint;
  timeoutMs?: number;
  headers?: TimePoint;
  firstActivity?: TimePoint;
  firstText?: TimePoint;
  statusCode?: number;
  lastFrame?: TimePoint;
  terminalFrame?: TimePoint;
  interruption?: "run_deadline" | "attempt_deadline" | "step_deadline" | "caller" | "idle" | "eof";
  reported?: boolean;
}

interface RequestTiming {
  logicalRequestId: string;
  provider: string;
  purpose: UsagePurpose;
  prepared: TimePoint;
  budget?: ModelAttemptBudget;
  attemptCount: number;
  attempt?: Attempt;
}

const timings = new AsyncLocalStorage<RequestTiming>();

/** Transport observations omit provider payloads, including reasoning. */
export function noteStreamFrame(terminal: boolean, progress: boolean): void {
  const attempt = timings.getStore()?.attempt;
  if (!attempt || attempt.reported) return;
  attempt.lastFrame = now();
  if (terminal) attempt.terminalFrame = attempt.lastFrame;
  if (progress) activity(attempt, false);
}

export function noteInterruption(cause: NonNullable<Attempt["interruption"]>): void {
  const attempt = timings.getStore()?.attempt;
  if (attempt) attempt.interruption ??= cause;
}

function activity(attempt: Attempt | undefined, text: boolean): void {
  if (!attempt?.headers || attempt.reported) return;
  if (attempt.firstActivity && (!text || attempt.firstText)) return;
  const point = now();
  attempt.firstActivity ??= point;
  if (text) attempt.firstText ??= point;
}

function streamActivity(attempt: Attempt | undefined, chunk: LLMStreamChunk): void {
  if (chunk.type === "stop") return;
  if ((chunk.type === "text" || chunk.type === "thinking") && !chunk.text) return;
  activity(attempt, chunk.type === "text");
}

function finish(
  scope: RequestTiming,
  attempt: Attempt | undefined,
  outcome: "completed" | "failed" | "cancelled" | "superseded",
): void {
  if (!attempt || attempt.reported) return;
  attempt.reported = true;
  const { id, number, dispatch, headers, firstActivity, firstText, statusCode } = attempt;
  const completed = now();
  // A diagnostic failure must not turn a completed provider call into a retry.
  try {
    logger.debug("llm.request_timing", {
      cat: "llm",
      provider: scope.provider,
      purpose: scope.purpose,
      logicalRequestId: scope.logicalRequestId,
      attemptId: id,
      attempt: number,
      preparedAt: scope.prepared.at,
      dispatchAt: dispatch.at,
      headersAt: headers?.at,
      firstActivityAt: firstActivity?.at,
      firstTextAt: firstText?.at,
      completedAt: completed.at,
      lastFrameAt: attempt.lastFrame?.at,
      terminalFrameAt: attempt.terminalFrame?.at,
      interruption: attempt.interruption,
      stepTimeoutMs: scope.budget?.stepTimeoutMs,
      attemptTimeoutMs: attempt.timeoutMs,
      waitingForHeaders: !headers,
      recovered: number > 1 && outcome === "completed" && !attempt.interruption,
      remainingMs: scope.budget?.remainingMs,
      remainingAttempts: scope.budget?.remaining,
      sincePreparedMs: elapsed(scope.prepared, dispatch),
      headersMs: headers && elapsed(dispatch, headers),
      firstActivityMs: firstActivity && elapsed(dispatch, firstActivity),
      firstTextMs: firstText && elapsed(dispatch, firstText),
      durationMs: elapsed(dispatch, completed),
      statusCode,
      outcome:
        attempt.interruption === "caller" ? "cancelled" : attempt.interruption ? "failed" : outcome,
    });
  } catch {
    // Timing is observational.
  }
}

export function observeRequestTiming(
  provider: string,
  options: CreateMessageOptions,
  run: (observed: CreateMessageOptions) => Promise<LLMResponse>,
): Promise<LLMResponse> {
  const scope: RequestTiming = {
    logicalRequestId:
      attemptBudgetOf(options)?.logicalRequestId ?? options.requestBoundaryId ?? randomUUID(),
    provider,
    purpose: options.usagePurpose ?? currentUsageOwner()?.purpose ?? "main",
    prepared: now(),
    budget: attemptBudgetOf(options),
    attemptCount: 0,
  };
  const onChunk = options.onChunk;
  const observed = onChunk
    ? {
        ...options,
        onChunk: (chunk: LLMStreamChunk) => {
          streamActivity(scope.attempt, chunk);
          onChunk(chunk);
        },
      }
    : options;

  return timings.run(scope, async () => {
    try {
      const response = await run(observed);
      if (response?.text || response?.reasoningContent || response?.toolCalls?.length) {
        activity(scope.attempt, !!response.text);
      }
      finish(scope, scope.attempt, "completed");
      return response;
    } catch (error) {
      if (options.signal?.aborted)
        noteInterruption(scope.budget?.expired ? scope.budget.deadlineCause : "caller");
      finish(scope, scope.attempt, options.signal?.aborted ? "cancelled" : "failed");
      throw error;
    }
  });
}

/** Wrap the actual configured transport after request preflight and tracing setup. */
export function requestTimingFetch(underlying: typeof globalThis.fetch): typeof globalThis.fetch {
  return (async (input, init) => {
    const scope = timings.getStore();
    if (!scope) return underlying(input, init);
    finish(scope, scope.attempt, "superseded");
    const attempt: Attempt = {
      id: currentUsageAttempt()?.requestId ?? randomUUID(),
      number: scope.budget?.usedAttempts ?? ++scope.attemptCount,
      timeoutMs: scope.budget
        ? Math.min(scope.budget.remainingMs, scope.budget.attemptTimeoutMs ?? Infinity)
        : undefined,
      dispatch: now(),
    };
    scope.attempt = attempt;
    try {
      const response = await underlying(input, init);
      attempt.headers = now();
      attempt.statusCode = response.status;
      if (!response.ok) finish(scope, attempt, "failed");
      return response;
    } catch (error) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (signal?.aborted)
        noteInterruption(
          scope.budget?.expired
            ? scope.budget.deadlineCause
            : signal.reason?.name === "TimeoutError"
              ? "attempt_deadline"
              : "caller",
        );
      const cancelled = signal?.aborted && signal.reason?.name !== "TimeoutError";
      finish(scope, attempt, cancelled ? "cancelled" : "failed");
      throw error;
    }
  }) as typeof globalThis.fetch;
}
