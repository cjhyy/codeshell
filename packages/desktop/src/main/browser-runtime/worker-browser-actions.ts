import { Methods } from "@cjhyy/code-shell-core";

/** Browser actions one AgentBridge worker awaits, each until it is answered or withdrawn. */
export class WorkerBrowserActions {
  private readonly awaited = new Map<string, AbortController>();

  /** The signal aborts once the worker no longer awaits the action. */
  begin(requestId: string): AbortSignal {
    const controller = new AbortController();
    this.awaited.set(requestId, controller);
    return controller.signal;
  }

  /** Whether the worker still awaits the answer. */
  finish(requestId: string): boolean {
    return this.awaited.delete(requestId);
  }

  /** Consumes the worker's notice that one of these requests is no longer pending. */
  withdraw(message: { method?: unknown; params?: unknown } | undefined): boolean {
    if (message?.method !== Methods.ApprovalResolved) return false;
    const requestId = (message.params as { requestId?: unknown } | undefined)?.requestId;
    const controller = typeof requestId === "string" ? this.awaited.get(requestId) : undefined;
    if (!controller) return false;
    this.awaited.delete(requestId as string);
    controller.abort();
    return true;
  }

  /** The worker exited, and every request with it. */
  close(): void {
    const controllers = [...this.awaited.values()];
    this.awaited.clear();
    for (const controller of controllers) controller.abort();
  }
}
