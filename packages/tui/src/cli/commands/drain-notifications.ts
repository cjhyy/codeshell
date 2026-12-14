/**
 * Headless background-work notification drain (Phase 1, headless tail).
 *
 * The TUI drains the notification queue on idle and injects results as a new
 * turn. Headless `run` has no idle loop, so it must drain explicitly before
 * exiting — otherwise a background agent that finishes after the main result
 * has its completion silently dropped when the server/client close.
 *
 * Lifecycle contract: draining once immediately after `client.run()` and then
 * exiting would miss any background agent or job (including DriveAgent) still
 * in flight. So when waiting is enabled we observe the registries up to
 * `timeoutMs`, then drain whatever has accumulated. A timeout is reported
 * by the caller, not silently swallowed.
 */

import { setTimeout as delay } from "node:timers/promises";
import {
  backgroundShellManager,
  notificationQueue,
  asyncAgentRegistry,
  backgroundJobRegistry,
  type NotificationItem,
} from "@cjhyy/code-shell-core/internal";

/**
 * Whether this Session still owns in-process work that can notify it,
 * transitively: a background agent registers under its SPAWNER's session id,
 * so work spawned by a (possibly already-finished) child agent lives under
 * that child's own session id. Following childSessionId edges keeps the
 * headless exit wait alive for grandchildren instead of truncating them the
 * moment their parent agent finishes.
 */
export function hasRunningBackgroundWork(sessionId: string): boolean {
  const pending = [sessionId];
  const seen = new Set(pending);
  while (pending.length > 0) {
    const sid = pending.pop()!;
    if (
      asyncAgentRegistry.hasRunningForSession(sid) ||
      backgroundJobRegistry.hasRunningForSession(sid)
    ) {
      return true;
    }
    for (const entry of asyncAgentRegistry.list()) {
      if (entry.sessionId === sid && entry.childSessionId && !seen.has(entry.childSessionId)) {
        seen.add(entry.childSessionId);
        pending.push(entry.childSessionId);
      }
    }
  }
  return false;
}

interface DrainOptions {
  /** Wait for in-flight background agents before draining. Default true. */
  wait?: boolean;
  /** Max time to wait for background agents to finish. Default 5000ms. */
  timeoutMs?: number;
}

function waitForOwnedWork(sessionId: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(deadline);
      unsubscribeJobs();
      unsubscribeAgents();
      resolve();
    };
    const check = () => {
      if (!hasRunningBackgroundWork(sessionId)) finish();
    };
    let queued = false;
    const onChange = () => {
      if (queued) return;
      queued = true;
      // Native agents can publish their notification in the same stack as the
      // terminal registry transition. Drain only after that transition returns.
      queueMicrotask(() => {
        queued = false;
        check();
      });
    };
    const unsubscribeAgents = asyncAgentRegistry.subscribe(onChange);
    const unsubscribeJobs = backgroundJobRegistry.subscribe(onChange);
    const deadline = setTimeout(finish, timeoutMs);
    check();
  });
}

/**
 * Drain completion notifications for `sessionId`. Optionally waits for any
 * still-running background agents to finish first. Returns the drained items
 * (possibly empty). Never throws.
 */
export async function drainBackgroundNotifications(
  sessionId: string,
  opts: DrainOptions = {},
): Promise<NotificationItem[]> {
  if (opts.wait ?? true) await waitForOwnedWork(sessionId, opts.timeoutMs ?? 5000);
  return notificationQueue.drainAll(sessionId);
}

/** A port is a selector, not a readiness check. The caller must probe the
 * service itself. Pin the chosen shell so a replacement cannot inherit it. */
export async function waitForServices(
  sessionId: string,
  graceMs: number,
  recipient: {
    port: number;
    startedAfter: number;
    connected: () => boolean;
    notify: (shellId: string) => void;
    signal: AbortSignal;
  },
  manager: Pick<
    typeof backgroundShellManager,
    "listForSession" | "wakePolicy" | "kill"
  > = backgroundShellManager,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(graceMs) ||
    graceMs <= 0 ||
    !Number.isInteger(recipient.port) ||
    recipient.port < 1 ||
    recipient.port > 65535 ||
    recipient.signal.aborted ||
    !recipient.connected()
  )
    return false;
  const running = () =>
    manager
      .listForSession(sessionId)
      .filter(
        (shell) =>
          shell.sessionId === sessionId &&
          shell.startedAt >= recipient.startedAfter &&
          (shell.status === "running" || shell.status === "starting"),
      );
  const shells = running();
  const matches = shells.filter(
    (shell) =>
      shell.status === "running" &&
      shell.detectedPort === recipient.port &&
      manager.wakePolicy(shell.shellId, sessionId) !== "automatic",
  );
  if (matches.length !== 1) return false;
  const id = matches[0]!.shellId;
  const deadline = performance.now() + graceMs;
  try {
    // Without a handoff, normal one-shot shutdown would reclaim these now.
    for (const shell of shells)
      if (shell.shellId !== id) await manager.kill(shell.shellId, sessionId);
    let announced = false;
    while (
      !recipient.signal.aborted &&
      recipient.connected() &&
      running().some((shell) => shell.shellId === id && shell.status === "running")
    ) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (!announced) {
        recipient.notify(id);
        announced = true;
      }
      try {
        await delay(Math.min(250, remaining), undefined, { signal: recipient.signal });
      } catch (error) {
        if (!recipient.signal.aborted) throw error;
      }
    }
    return announced;
  } finally {
    await manager.kill(id, sessionId);
  }
}
