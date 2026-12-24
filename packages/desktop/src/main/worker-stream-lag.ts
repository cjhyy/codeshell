import { monitorEventLoopDelay } from "node:perf_hooks";

const LAG_MS = 10_000;
const REPORT_EVERY_MS = 30_000;
const MAX_SESSIONS = 256;

/** Main's own longest block since the last call, or since the first one. */
function mainBlocked(): () => number {
  const delay = monitorEventLoopDelay({ resolution: 500 });
  delay.enable();
  return () => {
    const ms = Math.round(delay.max / 1e6);
    delay.reset();
    return ms;
  };
}

/**
 * Names the side that held streamed text back when it reaches Main long after
 * the worker produced it. `mainBlockedMs` near `lagMs` means Main itself was
 * stuck; `workerSilentMs` near it means nothing at all left the worker; neither
 * means only this Session's text was held back.
 */
export class WorkerStreamLag {
  private readonly reported = new Map<string, number>();
  private lastLine: number | undefined;

  constructor(private readonly blockedMs: () => number = mainBlocked()) {}

  /** Every worker event passes here; the result is what to log, rarely. */
  observe(sessionId: string, value: unknown, now = Date.now()) {
    const workerSilentMs = this.lastLine === undefined ? undefined : now - this.lastLine;
    this.lastLine = now;
    const event = value as { type?: unknown; timestamp?: unknown } | null;
    // Only live deltas are always fresh; other events may carry an older time.
    if (event?.type !== "text_delta" && event?.type !== "thinking_delta") return;
    if (typeof event.timestamp !== "number") return;
    const lagMs = now - event.timestamp;
    if (lagMs < LAG_MS || now - (this.reported.get(sessionId) ?? -Infinity) < REPORT_EVERY_MS)
      return;
    if (this.reported.size >= MAX_SESSIONS) this.reported.clear();
    this.reported.set(sessionId, now);
    return { sessionId, lagMs, workerSilentMs, mainBlockedMs: this.blockedMs() };
  }
}
