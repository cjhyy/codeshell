import { OperationErrorBudget } from "@cjhyy/code-shell-core/internal/operations";
import type { BrowserBridge } from "@cjhyy/code-shell-core";
import type { BrowserActionRequest } from "../browser-driver/automation-host.js";

const passive = new Set([
  "listTabs",
  "waitForLoad",
  "requestTakeover",
  "resumeControl",
  "takeoverStatus",
  "downloadStatus",
]);

/**
 * One recovery per owned target and Run. Recovery never replays the failed action.
 * `signal` ends the Run; `request` also ends when nobody awaits this one action,
 * which says nothing about the transport.
 */
export class BrowserTimeoutRecovery {
  private failures = 0;
  private blocked = false;
  private restarted = false;
  private generation = 0;
  private recovery?: Promise<boolean>;
  private readonly budget = new OperationErrorBudget();

  async run(
    action: BrowserActionRequest["action"],
    bridge: BrowserBridge,
    signal: AbortSignal,
    next: () => Promise<string>,
    request: AbortSignal = signal,
  ): Promise<string> {
    if (passive.has(action) || !bridge.recoverTransport) return next();
    if (this.recovery) await this.recovery;
    if (signal.aborted)
      return JSON.stringify({ ok: false, code: "STOPPED", detail: "Browser Run stopped." });
    if (this.blocked) return this.blocker();
    const generation = this.generation;
    const output = await next();
    if (request.aborted) return output;
    if (this.blocked) return this.blocker();
    if (generation !== this.generation) return output;
    const result = JSON.parse(output);
    if (result?.code !== "TIMEOUT") {
      this.failures = 0;
      return output;
    }
    if (!this.restarted && ++this.failures < 2) return output;
    if (!this.budget.restartBrowser()) {
      this.blocked = true;
      return this.blocker();
    }
    this.restarted = true;
    this.generation++;
    const recover = bridge.recoverTransport;
    this.recovery = Promise.resolve()
      .then(() => recover.call(bridge, signal))
      .catch(() => false);
    const restored = await this.recovery;
    this.recovery = undefined;
    if (!restored || signal.aborted) {
      this.blocked = true;
      return this.blocker();
    }
    this.failures = 0;
    return JSON.stringify({
      ok: false,
      code: "FAILED",
      retryable: false,
      detail:
        "Reconnected to the same browser tab after two timeouts. Take a fresh snapshot. If an action may have been sent, verify the page before taking any new action.",
    });
  }

  private blocker(): string {
    return JSON.stringify({
      ok: false,
      code: "FAILED",
      retryable: false,
      detail:
        "The browser transport exhausted its recovery budget for this Run. Report the unfinished browser step. Do not repeat or substitute a write whose outcome is unknown.",
      blocker: { kind: "browser_transport_timeout", scope: "run" },
    });
  }
}
