import { monitorEventLoopDelay } from "node:perf_hooks";
import { loopDelayFromHistogram, PERF_DEBUG_CHANNEL } from "../../shared/perf-debug.js";
import type { PerfRecorder } from "./perf-recorder.js";

type Handler = (event: unknown, ...args: unknown[]) => unknown;
interface HandleRegistrar {
  handle(channel: string, listener: Handler): void;
}

const instrumented = new WeakSet<object>();

/**
 * Wrap `ipcMain.handle` so every handler registered afterwards reports its
 * duration. Installed once at Main startup, before any registration; while
 * developer mode is off the wrapper only checks `recorder.enabled`.
 *
 * Only `handle` is wrapped: `removeHandler` works by channel, whereas
 * wrapping `on` would break `removeListener(original)` identity.
 */
export function instrumentIpcHandle(ipc: HandleRegistrar, recorder: PerfRecorder): void {
  if (instrumented.has(ipc)) return;
  instrumented.add(ipc);
  const original = ipc.handle.bind(ipc);
  ipc.handle = (channel: string, listener: Handler) => {
    if (channel === PERF_DEBUG_CHANNEL) return original(channel, listener);
    return original(channel, (event: unknown, ...args: unknown[]) => {
      if (!recorder.enabled) return listener(event, ...args);
      const started = performance.now();
      const done = () => recorder.recordIpc(channel, performance.now() - started);
      let result: unknown;
      try {
        result = listener(event, ...args);
      } catch (error) {
        done();
        throw error;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === "function")
        return Promise.resolve(result).finally(done);
      done();
      return result;
    });
  };
}

/** Samples Main's event-loop delay once per second while started. */
export function createMainLoopMonitor(recorder: PerfRecorder, intervalMs = 1_000) {
  let stop: (() => void) | null = null;
  return {
    start(): void {
      if (stop) return;
      const histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
      const timer = setInterval(() => {
        recorder.recordMainLoop(loopDelayFromHistogram(histogram, Date.now()));
        histogram.reset();
      }, intervalMs);
      timer.unref?.();
      stop = () => {
        clearInterval(timer);
        histogram.disable();
      };
    },
    stop(): void {
      stop?.();
      stop = null;
    },
  };
}
