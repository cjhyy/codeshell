import type { WorkerFrameMeta } from "../worker-bridge-core.js";

export interface MobileRunBridge {
  subscribeOutbound(listener: (line: string) => void): () => void;
  injectWorkerMessage(line: string, meta: WorkerFrameMeta): void;
}

export interface MobileRunRequest {
  id: string;
  params: Record<string, unknown>;
}

export type MobileRunAcceptance =
  | { ok: true }
  | {
      ok: false;
      message: string;
      code?: number;
      uncertain?: true;
      /** The worker replied to this run and never accepted its input. */
      answered?: true;
    };

/** Inject agent/run and wait for its request-correlated validation/queue acknowledgement. */
export function injectMobileRunAndAwaitAcceptance(
  bridge: MobileRunBridge,
  request: MobileRunRequest,
  meta: WorkerFrameMeta,
  timeoutMs = 5_000,
): Promise<MobileRunAcceptance> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: MobileRunAcceptance): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const unsubscribe = bridge.subscribeOutbound((line) => {
      try {
        const message = JSON.parse(line) as {
          id?: unknown;
          method?: unknown;
          params?: { requestId?: unknown };
          result?: { reason?: unknown; replayed?: unknown; text?: unknown } | null;
          error?: { message?: unknown; code?: unknown };
        };
        if (message.method === "agent/runAccepted" && message.params?.requestId === request.id) {
          finish({ ok: true });
          return;
        }
        if (message.id !== request.id) return;
        if (message.error) {
          finish({
            ok: false,
            message:
              typeof message.error.message === "string"
                ? message.error.message
                : "worker rejected the run",
            ...(typeof message.error.code === "number" ? { code: message.error.code } : {}),
            answered: true,
          });
        } else if ("result" in message && request.params.sessionInputToken !== undefined) {
          // Core announces every Session input it records. This one ended without that.
          const { reason, replayed, text } = message.result ?? {};
          const detail = typeof text === "string" ? text.replace(/^ERROR:\s*/, "").trim() : "";
          finish({
            ok: false,
            message: detail || "消息没有发送，请重试。",
            ...(replayed || reason === "replay_incomplete"
              ? { uncertain: true as const }
              : { answered: true as const }),
          });
        } else if ("result" in message) {
          // Compatibility fallback if an older/embedded worker completes before
          // emitting the explicit acknowledgement.
          finish({ ok: true });
        }
      } catch {
        // Not JSON or not part of this request.
      }
    });
    const timer = setTimeout(
      () => finish({ ok: false, uncertain: true, message: "worker did not acknowledge the run" }),
      timeoutMs,
    );
    let injecting = false;
    try {
      const line = JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        method: "agent/run",
        params: request.params,
      });
      injecting = true;
      bridge.injectWorkerMessage(line, meta);
    } catch (error) {
      // An injection can fail after queuing bytes. Only serialization failure
      // proves that this request never reached the transport.
      finish({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        ...(injecting ? { uncertain: true } : {}),
      });
    }
  });
}
