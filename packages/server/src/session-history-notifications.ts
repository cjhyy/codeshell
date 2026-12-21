import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

export const projectHistoryCommand = "session-history/project";

/** 同一时刻最多发出一条业务命令，等待中的每个会话只占一个位置。 */
export function sessionHistoryNotifications(storage: Promise<StateStorage>) {
  const pending = new Set<string>();
  let draining: Promise<void> | undefined;

  async function drain() {
    // Set 按插入顺序迭代。先移除再投影，在途追加就会排到队尾。
    for (const id of pending) {
      pending.delete(id);
      try {
        const db = await storage;
        if (db.mode === "sqlite") await db.request(projectHistoryCommand, id);
      } catch {
        // 队列拒绝或线程退出不影响输出。仅在收到新通知或读取时重试。
      }
    }
    draining = undefined;
  }

  return {
    publish(sessionId: string) {
      pending.add(sessionId);
      draining ??= Promise.resolve().then(drain);
    },
    drain: () => draining,
  };
}
