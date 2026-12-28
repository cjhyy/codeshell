/**
 * Stream Idle Watchdog — guarantees an upper bound on the time a streaming
 * LLM call can spend with no bytes arriving. Without this, a wedged HTTP/2
 * connection can hang the session indefinitely; the SDK's request timeout
 * only covers the initial fetch, not the streaming body.
 *
 * On by default (see STREAM_WATCHDOG_CONFIG). While it is on, a reply that has
 * begun has no other time limit of its own.
 */

export interface StreamWatchdogOptions {
  /** Abort the stream when no chunks arrive within this window. */
  idleTimeoutMs: number;
  /** Called when the watchdog decides to abort. */
  onTimeout: () => void;
  /**
   * Called at idleTimeoutMs/2 (or warningMs if provided). Logging only —
   * the watchdog does not abort on warning. The argument is the configured
   * warning threshold (NOT real-time elapsed) so callers can format the log
   * without re-deriving it.
   */
  onWarning?: (warnThresholdMs: number) => void;
  /** Override the warning trigger; defaults to idleTimeoutMs / 2. */
  warningMs?: number;
}

export interface StreamWatchdog {
  /** Re-arm both timers — call after every chunk. */
  reset(): void;
  /** Clear all timers permanently — call in finally. */
  dispose(): void;
}

export class StreamIdleTimeoutError extends Error {
  readonly kind = "stream-idle-timeout";
  constructor(
    public idleMs: number,
    public requestId?: string,
  ) {
    super(`Stream idle for ${idleMs}ms — aborted`);
    this.name = "StreamIdleTimeoutError";
  }
}

export function createStreamWatchdog(opts: StreamWatchdogOptions): StreamWatchdog {
  const warnMs = opts.warningMs ?? Math.floor(opts.idleTimeoutMs / 2);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let warnTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function arm(): void {
    if (disposed) return;
    if (opts.onWarning) {
      warnTimer = setTimeout(() => {
        if (disposed) return;
        opts.onWarning?.(warnMs);
      }, warnMs);
    }
    idleTimer = setTimeout(() => {
      if (disposed) return;
      opts.onTimeout();
    }, opts.idleTimeoutMs);
  }

  function clear(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (warnTimer !== null) {
      clearTimeout(warnTimer);
      warnTimer = null;
    }
  }

  arm();

  return {
    reset() {
      if (disposed) return;
      clear();
      arm();
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}

/** Environment-driven defaults. Read once at import time is fine — these never change inside a process. */
export const STREAM_WATCHDOG_CONFIG = {
  // ON by default — a streamed response that connects then stalls mid-flight
  // would otherwise hang until the SDK's (unreliable-for-half-dead-sockets)
  // timeout, which we observed take 15–33 min in practice. Opt OUT with
  // CODESHELL_ENABLE_STREAM_WATCHDOG=0 (rollback knob).
  enabled: process.env.CODESHELL_ENABLE_STREAM_WATCHDOG !== "0",
  idleTimeoutMs:
    parseInt(process.env.CODESHELL_STREAM_IDLE_TIMEOUT_MS || "", 10) || 90_000,
  retries:
    parseInt(process.env.CODESHELL_STREAM_WATCHDOG_RETRIES || "", 10) || 2,
};

/**
 * Watch the event streams a transport returns for silence, counted in bytes. A
 * provider that is still at work says so in frames which its SDK does not pass
 * on. Until the first byte, the request's own time limit applies.
 */
export function idleLimitedFetch(underlying: typeof globalThis.fetch): typeof globalThis.fetch {
  return (async (input, init) => {
    const response = await underlying(input, init);
    if (
      !STREAM_WATCHDOG_CONFIG.enabled ||
      !response.body ||
      !response.headers.get("content-type")?.includes("text/event-stream")
    )
      return response;
    const { status, statusText, headers } = response;
    return new Response(idleLimitedBody(response.body, STREAM_WATCHDOG_CONFIG.idleTimeoutMs), {
      status,
      statusText,
      headers,
    });
  }) as typeof globalThis.fetch;
}

function idleLimitedBody(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<never>((_resolve, reject) => {
        if (started)
          timer = setTimeout(
            () => reject(new StreamIdleTimeoutError(idleTimeoutMs)),
            idleTimeoutMs,
          );
      });
      try {
        const next = await Promise.race([reader.read(), silence]);
        started = true;
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        void reader.cancel(error).catch(() => {});
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
