import { createHash } from "node:crypto";
import type { ChannelMessage } from "./channel.js";

export type MissedMessage = Pick<
  ChannelMessage,
  "target" | "senderId" | "messageId" | "threadId" | "isDirectMessage"
> & { sentAt: number };

/** Discard the old command and its media. Only carry enough information for
 * the sender to identify a missed message without executing or quoting it. */
export function missedNotices(
  channel: string,
  missed: readonly MissedMessage[],
  allowed: (message: ChannelMessage) => boolean,
): ChannelMessage[] {
  const conversations = new Map<string, ChannelMessage>();
  for (const item of missed) {
    const { target, senderId, threadId, isDirectMessage, sentAt, messageId } = item;
    const message = { channel, target, senderId, threadId, isDirectMessage, text: "" };
    if (!Number.isFinite(new Date(sentAt).getTime()) || !allowed(message)) continue;
    const key = JSON.stringify([target, threadId]);
    let notice = conversations.get(key);
    if (!notice) {
      notice = { ...message, missed: [] };
      conversations.set(key, notice);
    }
    notice.missed!.push({ senderId, sentAt, messageId });
  }
  for (const notice of conversations.values()) {
    notice.messageId =
      "offline-" + createHash("sha256").update(JSON.stringify(notice.missed)).digest("hex");
  }
  return [...conversations.values()];
}

export function missedNoticeText(
  message: ChannelMessage,
  allowed: (message: ChannelMessage) => boolean,
): string | undefined {
  const items = message.missed?.filter((item) => allowed({ ...message, senderId: item.senderId }));
  if (!items?.length) return;
  const times = items.map(({ sentAt, messageId }) => {
    const id = messageId && /^\d{1,30}$/u.test(messageId) ? " #" + messageId : "";
    return new Date(sentAt).toISOString().slice(0, 19).replace("T", " ") + id;
  });
  return [
    `电脑离线或收信延迟，以下 ${items.length} 条消息已超过时限，未执行。如需处理，请重新发送。`,
    "These messages arrived too late and were not run. Please resend any you still want handled.",
    "UTC · " + times.join(" / "),
  ].join("\n");
}
