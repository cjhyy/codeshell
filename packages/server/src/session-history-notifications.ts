import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

export const projectHistoryCommand = "session-history/project";

// The final frame may have no later publication to repair a transient failure.
// Keep the shared storage lane available to other Sessions between attempts.
const retryDelays = [50, 250];

/** 同一时刻最多发出一条业务命令，等待中的每个会话只占一个位置。 */
export function sessionHistoryNotifications(storage: Promise<StateStorage>) {
  const pending = new Map<string, number>();
  const delayed = new Map<string, ReturnType<typeof setTimeout>>();
  let draining: Promise<void> | undefined;
  let closed = false;

  function enqueue(id: string, attempt: number) {
    if (closed) return;
    pending.set(id, attempt);
    draining ??= Promise.resolve().then(drain);
  }

  function retry(id: string, attempt: number) {
    const delay = retryDelays[attempt];
    if (closed || delay === undefined || pending.has(id)) return;
    const timer = setTimeout(() => {
      delayed.delete(id);
      enqueue(id, attempt + 1);
    }, delay);
    timer.unref();
    delayed.set(id, timer);
  }

  async function drain() {
    // 先移除再投影，在途追加就会排到队尾，并取代过时的重试。
    for (const [id, attempt] of pending) {
      pending.delete(id);
      try {
        const db = await storage;
        if (db.mode !== "sqlite") continue;
        const result = await db.request<{ status: string }>(projectHistoryCommand, id);
        if (result?.status === "busy" || result?.status === "unavailable") retry(id, attempt);
      } catch {
        retry(id, attempt);
      }
    }
    draining = undefined;
  }

  return {
    publish(sessionId: string) {
      const timer = delayed.get(sessionId);
      if (timer) clearTimeout(timer);
      delayed.delete(sessionId);
      enqueue(sessionId, 0);
    },
    drain: () => draining,
    close() {
      closed = true;
      for (const timer of delayed.values()) clearTimeout(timer);
      delayed.clear();
      return draining;
    },
  };
}
