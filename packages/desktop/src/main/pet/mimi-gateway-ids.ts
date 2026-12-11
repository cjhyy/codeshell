import { createHash, randomUUID } from "node:crypto";
import { stablePromptHash } from "@cjhyy/code-shell-server/storage";
import type { PetChatControlRequest } from "../im-gateway-control-server.js";

type Origin = PetChatControlRequest["origin"];

/** The IM channel name as Mimi's turns and chat rows record it. */
export function mimiGatewayChannel(origin: Origin): string {
  return (
    origin?.channel
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .slice(0, 32) || "unknown"
  );
}

/**
 * The id of an owner's IM message. A redelivered platform message gets the
 * same id, so Mimi answers it once and the chat shows it once; the same
 * platform id from another account or thread stays a different message.
 */
export function mimiGatewayMessageId(origin: Origin): string {
  const channel = mimiGatewayChannel(origin);
  if (!origin?.messageId) return `im:${channel}:${randomUUID()}`;
  const scoped =
    origin.accountId || origin.threadId
      ? createHash("sha256")
          .update(
            JSON.stringify([
              origin.channel,
              origin.target,
              origin.senderId,
              origin.messageId,
              origin.accountId,
              origin.threadId,
            ]),
          )
          .digest("hex")
      : undefined;
  return `im:${channel}:${scoped ?? stablePromptHash([origin.channel, origin.target, origin.senderId, origin.messageId].join("\0"))}`;
}
