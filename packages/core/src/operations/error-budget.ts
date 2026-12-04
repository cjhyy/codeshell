/** Generic repeat-error budget. It never authorizes retrying a non-idempotent write. */
export class OperationErrorBudget {
  private readonly fingerprints = new Map<string, number>();
  private readonly strategies = new Set<string>();
  private browserRestarts = 0;
  observe(input: {
    fingerprint: string;
    strategy: string;
    pollingWithStopCondition?: boolean;
  }): boolean {
    if (input.pollingWithStopCondition) return true;
    if (
      !input.fingerprint ||
      input.fingerprint.length > 500 ||
      !input.strategy ||
      input.strategy.length > 100
    )
      return false;
    const count = (this.fingerprints.get(input.fingerprint) ?? 0) + 1;
    this.fingerprints.set(input.fingerprint, count);
    this.strategies.add(input.strategy);
    return count <= 2 && this.strategies.size <= 2 && this.fingerprints.size <= 100;
  }
  restartBrowser(): boolean {
    return ++this.browserRestarts <= 1;
  }
}
