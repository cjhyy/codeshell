import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
  SessionHistoryReadTrust,
} from "./session-history-commands.js";
import { sessionHistoryReply } from "./session-history-reply.js";

type Read = Extract<SessionHistoryReadCommand, { read: "sessions/changes" | "verifyChanges" }>;
export async function recoverSessionHistory(
  context: SessionHistoryReadTrust,
  params: unknown,
  read: <C extends Read>(command: C) => Promise<SessionHistoryReadReply<C>>,
) {
  const command = { read: "sessions/changes", context, params } as const;
  const answer = sessionHistoryReply(command, await read(command));
  if ("error" in answer) return answer;
  const proof = await read({ ...command, read: "verifyChanges" });
  if (proof.status === "expired")
    return sessionHistoryReply(command, { status: "expired", code: -32021 });
  if (proof.status === "denied")
    return sessionHistoryReply(command, { status: "invalid", reason: "address" });
  const page = answer.result;
  if (
    proof.status !== "current" ||
    !Number.isSafeInteger(proof.watermark) ||
    (page.reset
      ? page.watermark > proof.watermark
      : typeof page.next === "number"
        ? page.next > proof.watermark
        : page.turns.some((t) => t.updatedOrdinal > proof.watermark) ||
          page.items.some((i) => i.updatedOrdinal > proof.watermark) ||
          page.removed.some((i) => i.removedOrdinal > proof.watermark))
  )
    return sessionHistoryReply(command, { status: "unavailable" });
  return answer;
}
