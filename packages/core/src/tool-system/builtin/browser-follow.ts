import type { BrowserResult } from "../browser-bridge.js";

/**
 * Limits for following Host-owned browser state (handoffs, downloads) from a
 * worker. Mutable only so tests can shorten them.
 */
export const browserFollowLimits = {
  /** A handoff waits for a person; after this the session is told it expired. */
  takeoverLifetimeMs: 2 * 60 * 60_000,
  /** A download may be large; after this the session is told tracking stopped. */
  downloadLifetimeMs: 6 * 60 * 60_000,
  /** Consecutive failed status reads tolerated before the session is told. */
  unreachableAfterMs: 5 * 60_000,
  backoffMs: [1_000, 2_000, 5_000, 10_000, 30_000],
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

export type BrowserFollowEnd =
  /** A definitive Host answer: settled, or no longer known (TARGET_CLOSED). */
  | { kind: "reply"; reply: BrowserResult }
  | { kind: "expired" }
  | { kind: "unreachable"; detail: string }
  /** The caller stopped following (job cancelled or session removed). */
  | { kind: "detached" };

/**
 * Long-poll `read` until the Host reports a final state. A failed or thrown read
 * is retried with backoff; it never ends the follow on its own.
 */
export async function followHostState(options: {
  read: () => Promise<BrowserResult>;
  pending: (reply: BrowserResult) => boolean;
  live: () => boolean;
  lifetimeMs: number;
  onPending?: (reply: BrowserResult) => void;
}): Promise<BrowserFollowEnd> {
  const limits = browserFollowLimits;
  const deadline = limits.now() + options.lifetimeMs;
  let failingSince: number | undefined;
  let attempt = 0;
  for (;;) {
    if (!options.live()) return { kind: "detached" };
    if (limits.now() >= deadline) return { kind: "expired" };
    let reply: BrowserResult;
    try {
      reply = await options.read();
    } catch (error) {
      reply = { ok: false, detail: String(error) };
    }
    if (!options.live()) return { kind: "detached" };
    if (reply.ok || reply.code === "TARGET_CLOSED") {
      failingSince = undefined;
      attempt = 0;
      if (!reply.ok || !options.pending(reply)) return { kind: "reply", reply };
      options.onPending?.(reply);
      continue;
    }
    failingSince ??= limits.now();
    if (limits.now() - failingSince >= limits.unreachableAfterMs)
      return { kind: "unreachable", detail: reply.detail ?? "no reply" };
    const delays = limits.backoffMs;
    await limits.sleep(delays[Math.min(attempt++, delays.length - 1)]!);
  }
}
