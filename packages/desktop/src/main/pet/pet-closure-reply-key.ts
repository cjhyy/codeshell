import { createHash } from "node:crypto";
import type { PetLongTaskCompletionTarget } from "@cjhyy/code-shell-pet";

/** Tombstones identify an answered inbound message even after the owner clears the task. */
export function closureReplyKey(
  sessionId: string,
  messageId: string,
  route?: Partial<PetLongTaskCompletionTarget>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        sessionId,
        messageId,
        route
          ? [
              route.channel,
              route.accountId,
              route.target,
              route.threadId,
              route.senderId,
              route.isDirectMessage === true,
            ]
          : "desktop",
      ]),
    )
    .digest("hex");
}
