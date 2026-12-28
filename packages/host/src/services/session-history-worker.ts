import {
  prepareSessionHistoryRead,
  type SessionHistoryReadCommand,
  type SessionHistoryReadReply,
} from "./session-history-commands.js";
import { directoryActivitySink } from "./session-directory-activity.js";
import { ChangeCursors } from "./session-history-change-cursor.js";
import { HistoryCursorCodec } from "./session-history-cursor.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SessionHistoryPages } from "./session-history-pages.js";
import { directoryChildLinks } from "./session-child-links.js";

export type { SessionHistoryReadCommand, SessionHistoryReadReply };

/** 每个业务存储线程持有一个实例。 */
export function createSessionHistoryWorker(directory: string, sessionsRoot: string) {
  let index: SessionHistoryIndex | undefined;
  let pages: SessionHistoryPages | undefined;
  let closed = false;
  // 游标密钥随实例长驻。索引连接失败后重开，已发出的游标仍然有效。
  const sink = directoryActivitySink(directory, sessionsRoot);
  const cursors = new HistoryCursorCodec();
  const changes = new ChangeCursors(cursors);

  function release() {
    const current = index;
    index = pages = undefined;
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
      index ??= new SessionHistoryIndex(directory, sessionsRoot, { publish: sink.publish });
      return run(index);
    } catch {
      // 只丢弃失败的连接，保留原件。下次通知或读取时再尝试打开。
      release();
      return { status: "unavailable" };
    }
  }

  return {
    project(sessionId: string) {
      return withIndex((current) => {
        let reject: ReturnType<typeof sink.guard>;
        try {
          reject = sink.guard(sessionId);
        } catch {
          /* A directory probe cannot block history. */
        }
        const projection = current.project(sessionId);
        const { status } = projection;
        if (status === "ok" && projection.directoryPending) return { status: "busy" as const };
        if (status === "damaged" || status === "gap") {
          try {
            reject?.();
          } catch {
            /* The index remains authoritative. */
          }
        }
        return { status };
      });
    },
    /**
     * 五个私有读操作和附件定位，见 `session-history-commands.ts`。命令先整体
     * 核对，通过后才打开历史库并投影。应答只有状态和普通数据。
     */
    read<Command extends SessionHistoryReadCommand>(
      command: Command,
    ): SessionHistoryReadReply<Command> {
      type Reply = SessionHistoryReadReply<Command>;
      if (closed) return { status: "unavailable" };
      const prepared = prepareSessionHistoryRead(command, sink.registration, (id, coverage) =>
        directoryChildLinks(sink.database, sessionsRoot, id, coverage),
      );
      if (typeof prepared !== "function") return prepared as Reply;
      return withIndex((current) => {
        pages ??= new SessionHistoryPages(current, cursors, changes);
        return prepared(pages, current, sessionsRoot);
      }) as Reply;
    },
    /** Rows of one Quick Chat, or of every Quick Chat when no id is given. */
    purgeQuickChats(sessionId?: string) {
      return withIndex((current) => ({
        status: "ok" as const,
        purged: current.purgeQuickChats(sessionId),
      }));
    },
    close() {
      if (closed) return;
      closed = true;
      sink.close();
      release();
    },
  };
}
