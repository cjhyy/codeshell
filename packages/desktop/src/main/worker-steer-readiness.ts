import { Methods } from "@cjhyy/code-shell-core";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";

export interface HostWorkerRequestOptions {
  settleOnExit?: boolean;
  failFast?: boolean;
  waitForRunCompletion?: boolean;
  onSteerReady?: () => void;
  meta: WorkerFrameMeta;
}

/** A ready receipt belongs to a single live Main-initiated run request. */
export class WorkerSteerReadiness {
  private readonly pending = new Map<
    string,
    {
      sessionId: string;
      clientMessageId: string;
      ready: () => void;
    }
  >();

  request<T>(
    id: string,
    method: string,
    params: Record<string, unknown>,
    ready: (() => void) | undefined,
    send: (params: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const { sessionId, clientMessageId } = params;
    if (
      method !== Methods.Run ||
      !ready ||
      typeof sessionId !== "string" ||
      typeof clientMessageId !== "string"
    )
      return send(params);
    this.pending.set(id, { sessionId, clientMessageId, ready });
    const forget = () => {
      this.pending.delete(id);
    };
    try {
      const result = send({ ...params, notifySteerReady: true });
      void result.then(forget, forget);
      return result;
    } catch (error) {
      forget();
      throw error;
    }
  }

  consume(message: { method?: unknown; id?: unknown; params?: unknown } | undefined): boolean {
    if (message?.method !== Methods.SteerReady) return false;
    if ("id" in message || typeof message.params !== "object" || !message.params) return true;
    const { requestId, sessionId, clientMessageId } = message.params as Record<string, unknown>;
    if (typeof requestId !== "string") return true;
    const run = this.pending.get(requestId);
    if (run && run.sessionId === sessionId && run.clientMessageId === clientMessageId) {
      this.pending.delete(requestId);
      run.ready();
    }
    return true;
  }
}
