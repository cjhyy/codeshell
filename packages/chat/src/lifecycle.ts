import { setTimeout as delay } from "node:timers/promises";
import type { ChannelRunLifecycle, ChannelMessage, ChannelMessageHandler } from "./channel.js";

export async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

/**
 * Settle with `promise`, or early when `signal` aborts. Unlike racing against
 * waitForAbort, the abort listener is removed afterwards, so retry loops on a
 * long-lived gateway signal do not accumulate one listener per attempt.
 */
export async function raceAbort(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export { formatOutgoingMarkdown } from "./message-format.js";

export async function dispatchSafely(
  handler: ChannelMessageHandler,
  message: ChannelMessage,
): Promise<boolean> {
  try {
    await handler(message);
    return true;
  } catch (error) {
    console.error(
      `[chat] ${message.channel} 消息处理失败：${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * These push sockets have no negative acknowledgement. Retain each frame
 * until the durable receiver accepts it. Independent rooms can make progress
 * during a failure, but later messages cannot pass their own room's head.
 */
export function retryPushInbox(
  handler: ChannelMessageHandler,
  signal: AbortSignal,
  lifecycle?: ChannelRunLifecycle,
): ChannelMessageHandler {
  const tails = new Map<string, Promise<void>>();
  let pending = 0;
  return async (message) => {
    if (pending >= 256) {
      const error = new Error(
        "IM inbox unavailable, 256 incoming messages still waiting for storage",
      );
      lifecycle?.unavailable(error);
      throw error;
    }
    pending++;
    const previous = tails.get(message.target);
    const store = async () => {
      if (previous) await previous.catch(() => {});
      let backoff = 250;
      while (!signal.aborted) {
        try {
          await handler(message);
          return;
        } catch {
          if (signal.aborted) break;
          lifecycle?.unavailable(new Error("IM inbox write failed, retrying"));
          await delay(backoff, undefined, { signal }).catch(() => {});
          backoff = Math.min(30_000, backoff * 2);
        }
      }
      throw new Error("IM adapter stopped before inbox storage");
    };
    const current = store();
    tails.set(message.target, current);
    try {
      await current;
    } finally {
      pending--;
      if (tails.get(message.target) === current) tails.delete(message.target);
    }
  };
}
