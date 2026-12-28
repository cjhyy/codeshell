const MAX_DELAY_MS = 30_000;

/**
 * Runs one part of Mimi's startup, and settles after the first try. A part that
 * fails is tried again behind the rest until it works or `signal` ends it:
 * what it brings is missing meanwhile, and nothing else waits for it.
 */
export async function startMimiPart(
  work: () => Promise<unknown>,
  signal: AbortSignal,
  failed: (error: unknown) => void,
  delay = 1_000,
): Promise<void> {
  let reported: string | undefined;
  const attempt = async () => {
    if (signal.aborted) return;
    try {
      await work();
    } catch (error) {
      if (signal.aborted) return;
      if (reported !== String(error)) failed(error);
      reported = String(error);
      setTimeout(() => void attempt(), delay).unref();
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    }
  };
  await attempt();
}

/**
 * One startup per desktop process. A reconnect, a new window or an IPC call
 * can retry the failed step without installing earlier subscriptions twice.
 */
export function mimiStartup(signal: AbortSignal, steps: (() => unknown)[]) {
  let next = 0;
  let running: Promise<void> | undefined;
  async function hydrate() {
    signal.throwIfAborted();
    while (next < steps.length) {
      await steps[next]!();
      signal.throwIfAborted();
      next++;
    }
  }
  return () => {
    running ??= Promise.resolve()
      .then(hydrate)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
}
