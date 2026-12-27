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
