import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
} from "@cjhyy/code-shell-host/session-v2";

export type { SessionHistoryReadCommand, SessionHistoryReadReply };

/** 业务存储线程上的私有命令名，只在 `serveSessionIndexWorker` 注入了历史工厂时处理。 */
export const readHistoryCommand = "session-history/read";

/**
 * 把一条历史读命令交给已有的业务存储线程。存储不是 SQLite、线程没有应答、
 * 命令无法克隆或在途失败时都是 `unavailable`：不回退到别的读法，不抛内部错误。
 */
export async function requestSessionHistoryRead<Command extends SessionHistoryReadCommand>(
  storage: Promise<StateStorage>,
  command: Command,
): Promise<SessionHistoryReadReply<Command>> {
  try {
    const db = await storage;
    if (db.mode === "sqlite") {
      const reply = await db.request<SessionHistoryReadReply<Command>>(readHistoryCommand, command);
      if (reply) return reply;
    }
  } catch {
    // 历史暂不可用。上游可以重试，原因留在线程内。
  }
  return { status: "unavailable" };
}
