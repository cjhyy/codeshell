import type { SessionIndex } from "@cjhyy/code-shell-server/storage";
import type { OutputPublication } from "./stored-output.js";

export function notifySessionHistory(
  index: Pick<SessionIndex, "outputPublished">,
  { envelope }: OutputPublication,
): void {
  const cursor = (envelope.event as { outputCursor?: unknown } | null)?.outputCursor;
  if (typeof cursor !== "string" || !cursor.trim()) return;
  try {
    index.outputPublished(envelope.sessionId);
  } catch {
    // 投影通知失败不能使 HostOutput 将已发布的整批帧判为写入失败。
  }
}
