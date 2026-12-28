import { Worker } from "node:worker_threads";

/** What HostOutput needs from a store: ordered request/response. */
export interface OutputStore {
  request<T>(command: string, payload?: unknown): Promise<T | null>;
}

/**
 * Start the dedicated output worker. A dead worker rejects every pending and
 * later request; HostOutput turns that into a Host fault and a new epoch.
 */
export function startOutputLane(
  sessionsRoot: string,
  create: (workerData: { sessionsRoot: string }) => Worker,
): OutputStore & { close(): Promise<void> } {
  const worker = create({ sessionsRoot });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let sequence = 0;
  let stopped: Error | undefined;
  const stop = (error: Error) => {
    stopped ??= error;
    for (const entry of pending.values()) entry.reject(stopped);
    pending.clear();
  };
  worker.on("message", (message: { id: number; value?: unknown; error?: string }) => {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error !== undefined) waiter.reject(new Error(message.error));
    else waiter.resolve(message.value);
    if (!pending.size) worker.unref();
  });
  worker.once("error", (error) => stop(error instanceof Error ? error : new Error(String(error))));
  worker.once("exit", () => stop(new Error("Output lane exited")));
  worker.unref();
  return {
    request<T>(command: string, payload?: unknown): Promise<T | null> {
      if (stopped) return Promise.reject(stopped);
      const id = ++sequence;
      worker.ref();
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: (value) => resolve(value as T), reject });
        try {
          worker.postMessage({ id, command, payload });
        } catch (error) {
          pending.delete(id);
          if (!pending.size) worker.unref();
          reject(error as Error);
        }
      });
    },
    async close() {
      stop(new Error("Output lane closed"));
      await worker.terminate();
    },
  };
}

export function failSessionOutput(error: unknown): never {
  // An append failure requires a new epoch. Clients recover from their durable cursor.
  console.error("[Desktop Host] Session output storage unavailable", error);
  process.exit(1);
}
