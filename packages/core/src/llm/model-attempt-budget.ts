import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { markCurrentUsageAttemptNotSent } from "../cost-ledger/context.js";
import type { TokenUsage } from "../types.js";

/** Trusted per-run limits. Never copied back into a pooled client. */
export interface RunModelBudget {
  /** Absolute Unix time in ms, including cleanup time. */
  deadlineAt?: number;
  cleanupReserveMs?: number;
  /** As in ClientDefaults: how long a reply may take to begin. */
  attemptTimeoutMs?: number;
  stepTimeoutMs?: number;
}

export function snapshotModelBudget(value?: RunModelBudget): RunModelBudget | undefined {
  if (!value) return;
  const { deadlineAt, cleanupReserveMs, attemptTimeoutMs, stepTimeoutMs } = value;
  for (const [name, n] of Object.entries({
    deadlineAt,
    cleanupReserveMs,
    attemptTimeoutMs,
    stepTimeoutMs,
  })) {
    if (
      n !== undefined &&
      (!Number.isSafeInteger(n) ||
        n < (name === "cleanupReserveMs" || name === "deadlineAt" ? 0 : 1))
    )
      throw new RangeError("Invalid model budget: " + name);
  }
  return { deadlineAt, cleanupReserveMs, attemptTimeoutMs, stepTimeoutMs };
}

/** A child inherits a gross deadline. Deduct the reserve once when a step starts. */
export function constrainModelBudget(
  run?: RunModelBudget,
  goalDeadlineAt?: number,
): RunModelBudget | undefined {
  if (goalDeadlineAt === undefined) return run;
  return { ...run, deadlineAt: Math.min(run?.deadlineAt ?? Infinity, goalDeadlineAt) };
}

/** Time ran out on a reply that was still arriving: it was too long, the connection was fine. */
export const REPLY_PAST_TIME_LIMIT = "The reply ran past its time limit.";

export class ModelAttemptBudgetError extends Error {
  constructor(reason: "deadline" | "attempts" | "reply", options?: { cause?: unknown }) {
    super(
      reason === "attempts"
        ? "Model request attempt budget exhausted"
        : reason === "reply"
          ? REPLY_PAST_TIME_LIMIT
          : "Model request deadline expired",
      options,
    );
    this.name = "ModelAttemptBudgetError";
  }
}

/** Like `AbortSignal.timeout`, with a timer that can be cleared again. */
export function abortAfter(controller: AbortController, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(
    () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
    Math.min(ms, 2_147_483_647),
  );
  timer.unref?.();
  return timer;
}

/** One model step owns the budget across streaming and non-streaming calls. */
export class ModelAttemptBudget {
  readonly logicalRequestId = randomUUID();
  readonly stepTimeoutMs: number;
  private attempts: number;
  private readonly deadline = new AbortController();
  private expiresAt = Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  /** The latest request has begun to deliver its reply. */
  private replying = false;
  /** What the provider has counted so far for the latest request. */
  private requestTokens = 0;

  get expired(): boolean {
    return this.deadline.signal.aborted || this.remainingMs === 0;
  }

  get remainingMs(): number {
    return Math.max(0, this.expiresAt - Date.now());
  }

  constructor(
    private readonly maxAttempts: number,
    stepTimeoutMs: number,
    readonly attemptTimeoutMs?: number,
    private readonly runDeadlineAt = Infinity,
    /** Receives the tokens of each request whose answer was not used. */
    private readonly onLostTokens?: (tokens: number) => void,
  ) {
    this.attempts = maxAttempts;
    const now = Date.now();
    this.expireAt(now + stepTimeoutMs);
    this.stepTimeoutMs = Math.max(0, Math.min(2_147_483_647, Math.floor(this.expiresAt - now)));
  }

  /** Set the step's clock. The run's own deadline stands either way. */
  private expireAt(at: number): void {
    this.expiresAt = Math.min(at, this.runDeadlineAt);
    clearTimeout(this.timer);
    if (this.expiresAt !== Infinity) this.timer = abortAfter(this.deadline, this.remainingMs);
  }

  get deadlineCause(): "run_deadline" | "step_deadline" {
    return this.expiresAt === this.runDeadlineAt ? "run_deadline" : "step_deadline";
  }

  get remaining(): number {
    return this.attempts;
  }

  get usedAttempts(): number {
    return this.maxAttempts - this.attempts;
  }

  hasCapacity(): boolean {
    return this.attempts > 0 && !this.expired;
  }

  assertDeadline(): void {
    if (this.expired) throw this.deadlineError();
  }

  private deadlineError(cause?: unknown): ModelAttemptBudgetError {
    return new ModelAttemptBudgetError(this.replying ? "reply" : "deadline", { cause });
  }

  assertCapacity(): void {
    this.assertDeadline();
    if (this.attempts === 0) throw new ModelAttemptBudgetError("attempts");
  }

  signal(caller?: AbortSignal): AbortSignal {
    return caller ? AbortSignal.any([caller, this.deadline.signal]) : this.deadline.signal;
  }

  /**
   * The latest request has begun to deliver its reply. If its stream is watched
   * for silence, the step's clock stands still until the returned function
   * starts it again, so a long reply is not cut for being long.
   */
  replyStarted(watched: boolean): () => void {
    this.replying = true;
    if (!watched) return () => {};
    const left = this.expiresAt - Date.now();
    this.expireAt(Infinity);
    return () => this.expireAt(Date.now() + left);
  }

  /** Another request of this step could not do better. */
  giveUp(): void {
    this.attempts = 0;
  }

  /**
   * The budget deadline aborts the request through the same signal as a
   * caller Stop, so the SDK reports it as a cancellation. Restate that abort
   * as a budget failure while the caller still wants the request; a caller
   * Stop and any answer the provider actually returned stay untouched.
   */
  explainFailure(error: unknown, caller?: AbortSignal): unknown {
    if (!this.expired || caller?.aborted) return error;
    if (error instanceof ModelAttemptBudgetError || providerStatus(error) !== undefined)
      return error;
    return this.deadlineError(error);
  }

  consumeAttempt(): void {
    this.assertCapacity();
    this.attempts -= 1;
    if (this.requestTokens) this.onLostTokens?.(this.requestTokens);
    this.requestTokens = 0;
    this.replying = false;
  }

  noteUsage(usage: TokenUsage): void {
    this.requestTokens = usage.promptTokens + usage.completionTokens;
  }
}

function providerStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const top = (error as { status?: unknown }).status;
  const buried = (error as { details?: { status?: unknown } }).details?.status;
  return typeof top === "number" ? top : typeof buried === "number" ? buried : undefined;
}

// Request options are a public, cloneable contract. The budget holds a private
// AbortSignal, so it travels beside the options object instead of inside it.
const optionBudgets = new WeakMap<object, ModelAttemptBudget>();

/** Associate the engine-owned budget with one createMessage options object. */
export function withAttemptBudgetOption<T extends object>(
  options: T,
  budget: ModelAttemptBudget | undefined,
): T {
  if (budget) optionBudgets.set(options, budget);
  return options;
}

export function attemptBudgetOf(options: object): ModelAttemptBudget | undefined {
  return optionBudgets.get(options);
}

const budgets = new AsyncLocalStorage<ModelAttemptBudget>();

export function withModelAttemptBudget<T>(budget: ModelAttemptBudget | undefined, run: () => T): T {
  return budget ? budgets.run(budget, run) : budgets.exit(run);
}

export function currentModelAttemptBudget(): ModelAttemptBudget | undefined {
  return budgets.getStore();
}

/** Charge the gate only when the configured transport is about to be invoked. */
export function budgetedModelFetch(underlying: typeof globalThis.fetch): typeof globalThis.fetch {
  return (async (input, init) => {
    const budget = currentModelAttemptBudget();
    if (budget) {
      try {
        const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        caller?.throwIfAborted();
        budget.consumeAttempt();
      } catch (error) {
        markCurrentUsageAttemptNotSent();
        throw error;
      }
    }
    return underlying(input, init);
  }) as typeof globalThis.fetch;
}
