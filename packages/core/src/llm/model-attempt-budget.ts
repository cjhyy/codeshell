import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { markCurrentUsageAttemptNotSent } from "../cost-ledger/context.js";
import type { TokenUsage } from "../types.js";

/** Trusted per-run limits. Never copied back into a pooled client. */
export interface RunModelBudget {
  /** Absolute Unix time in ms, including cleanup time. */
  deadlineAt?: number;
  cleanupReserveMs?: number;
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

export class ModelAttemptBudgetError extends Error {
  constructor(reason: "deadline" | "attempts", options?: { cause?: unknown }) {
    super(
      reason === "deadline"
        ? "Model request deadline expired"
        : "Model request attempt budget exhausted",
      options,
    );
    this.name = "ModelAttemptBudgetError";
  }
}

/** One model step owns the budget across streaming and non-streaming calls. */
export class ModelAttemptBudget {
  readonly logicalRequestId = randomUUID();
  private attempts: number;
  private readonly deadline: AbortSignal;
  private readonly expiresAt: number;
  /** What the provider has counted so far for the latest request. */
  private requestTokens = 0;

  get expired(): boolean {
    return this.deadline.aborted || this.remainingMs === 0;
  }

  get remainingMs(): number {
    return Math.max(0, this.expiresAt - Date.now());
  }

  constructor(
    private readonly maxAttempts: number,
    stepTimeoutMs: number,
    readonly attemptTimeoutMs?: number,
    runDeadlineAt = Infinity,
    /** Receives the tokens of each request whose answer was not used. */
    private readonly onLostTokens?: (tokens: number) => void,
  ) {
    this.attempts = maxAttempts;
    const now = Date.now();
    this.runLimited = runDeadlineAt <= now + stepTimeoutMs;
    this.expiresAt = Math.min(now + stepTimeoutMs, runDeadlineAt);
    this.stepTimeoutMs = Math.max(0, Math.min(2_147_483_647, Math.floor(this.expiresAt - now)));
    this.deadline = AbortSignal.timeout(this.stepTimeoutMs);
  }

  readonly stepTimeoutMs: number;
  readonly runLimited: boolean;

  get deadlineCause(): "run_deadline" | "step_deadline" {
    return this.runLimited ? "run_deadline" : "step_deadline";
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
    if (this.expired) throw new ModelAttemptBudgetError("deadline");
  }

  assertCapacity(): void {
    this.assertDeadline();
    if (this.attempts === 0) throw new ModelAttemptBudgetError("attempts");
  }

  signal(caller?: AbortSignal): AbortSignal {
    return caller ? AbortSignal.any([caller, this.deadline]) : this.deadline;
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
    return new ModelAttemptBudgetError("deadline", { cause: error });
  }

  consumeAttempt(): void {
    this.assertCapacity();
    this.attempts -= 1;
    if (this.requestTokens) this.onLostTokens?.(this.requestTokens);
    this.requestTokens = 0;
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
