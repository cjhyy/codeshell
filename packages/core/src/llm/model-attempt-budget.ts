import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { markCurrentUsageAttemptNotSent } from "../cost-ledger/context.js";

export class ModelAttemptBudgetError extends Error {
  constructor(reason: "deadline" | "attempts") {
    super(
      reason === "deadline"
        ? "Model request deadline expired"
        : "Model request attempt budget exhausted",
    );
    this.name = "ModelAttemptBudgetError";
  }
}

/** One model step owns the budget across streaming and non-streaming calls. */
export class ModelAttemptBudget {
  readonly logicalRequestId = randomUUID();
  private attempts: number;
  private readonly deadline: AbortSignal;

  constructor(
    private readonly maxAttempts: number,
    timeoutMs: number,
  ) {
    this.attempts = maxAttempts;
    this.deadline = AbortSignal.timeout(timeoutMs);
  }

  get remaining(): number {
    return this.attempts;
  }

  get usedAttempts(): number {
    return this.maxAttempts - this.attempts;
  }

  hasCapacity(): boolean {
    return this.attempts > 0 && !this.deadline.aborted;
  }

  assertDeadline(): void {
    if (this.deadline.aborted) throw new ModelAttemptBudgetError("deadline");
  }

  assertCapacity(): void {
    this.assertDeadline();
    if (this.attempts === 0) throw new ModelAttemptBudgetError("attempts");
  }

  signal(caller?: AbortSignal): AbortSignal {
    return caller ? AbortSignal.any([caller, this.deadline]) : this.deadline;
  }

  consumeAttempt(): void {
    this.assertCapacity();
    this.attempts -= 1;
  }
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
