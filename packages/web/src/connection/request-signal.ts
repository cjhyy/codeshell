/** Older webviews can cancel fetch but lack AbortSignal.any. Keep cancellation
 * scoped to this request, including while its response body is being read. */
export function timedRequestSignal(timeoutMs: number, ...sources: AbortSignal[]) {
  if (typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function") {
    return {
      signal: AbortSignal.any([...sources, AbortSignal.timeout(timeoutMs)]),
      dispose: () => {},
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Request timed out", "TimeoutError")),
    timeoutMs,
  );
  function cancel(this: AbortSignal) {
    controller.abort(this.reason);
  }
  for (const source of sources) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    source.addEventListener("abort", cancel, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      for (const source of sources) source.removeEventListener("abort", cancel);
    },
  };
}
