import { SessionHistoryIndex } from "./session-history-index.js";

/** 每个业务存储线程持有一个实例。 */
export function createSessionHistoryWorker(directory: string, sessionsRoot: string) {
  let index: SessionHistoryIndex | undefined;
  let closed = false;

  function release() {
    const current = index;
    index = undefined;
    try {
      current?.close();
    } catch {
      // 历史库关闭失败不能触发共用存储线程对 state.sqlite 的故障处理。
    }
  }

  // 读命令也在这个同步边界内先续投再查询，避免跨线程传递索引或内部异常。
  function withIndex<T>(run: (current: SessionHistoryIndex) => T): T | { status: "unavailable" } {
    if (closed) return { status: "unavailable" };
    try {
      index ??= new SessionHistoryIndex(directory, sessionsRoot);
      return run(index);
    } catch {
      // 只丢弃失败的连接，保留原件。下次通知或读取时再尝试打开。
      release();
      return { status: "unavailable" };
    }
  }

  return {
    project(sessionId: string) {
      return withIndex((current) => ({ status: current.project(sessionId).status }));
    },
    close() {
      closed = true;
      release();
    },
  };
}
