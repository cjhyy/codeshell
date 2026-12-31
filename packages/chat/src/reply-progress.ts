import type { ChannelMessage, ChatAttachment, OutgoingMessage } from "./channel.js";

export interface ReplyProgress {
  next: number;
  parts: Array<Omit<OutgoingMessage, "attachments"> & { media?: number[] }>;
  marked?: boolean;
}

export type ReplySend = (outgoing: OutgoingMessage, clientId: string) => Promise<void>;

export interface ReplyRecovery {
  saveAndSend(outgoing: OutgoingMessage[], send: ReplySend): Promise<void>;
  resume(send: ReplySend): Promise<boolean>;
  resend(send: ReplySend, missed: (message: ChannelMessage) => string | undefined): Promise<void>;
}

export function prepareReply(messages: OutgoingMessage[]) {
  const attachments: ChatAttachment[] = [];
  const parts = messages.map(({ attachments: files, ...body }) => ({
    ...body,
    ...(files?.length
      ? {
          media: files.map(({ data, ...meta }) => {
            const index = attachments.length;
            attachments.push({
              ...meta,
              id: "reply-" + index,
              size: data.byteLength,
              load: async () => data,
            });
            return index;
          }),
        }
      : {}),
  }));
  return { parts, attachments };
}

export function validProgress(reply: ReplyProgress, files: number): boolean {
  return (
    !!reply &&
    Number.isSafeInteger(reply.next) &&
    reply.next >= 0 &&
    Array.isArray(reply.parts) &&
    reply.next <= reply.parts.length &&
    (reply.marked === undefined || typeof reply.marked === "boolean") &&
    reply.parts.every(
      (part) =>
        part &&
        typeof part.text === "string" &&
        !("attachments" in part) &&
        (part.textFormat === undefined ||
          part.textFormat === "plain" ||
          part.textFormat === "markdown") &&
        (part.button === undefined ||
          (!!part.button &&
            typeof part.button.text === "string" &&
            typeof part.button.url === "string")) &&
        (part.media === undefined ||
          (Array.isArray(part.media) &&
            part.media.length <= files &&
            part.media.every((i) => Number.isSafeInteger(i) && i >= 0 && i < files))),
    )
  );
}

export async function sendRemaining(
  id: string,
  progress: ReplyProgress,
  files: readonly ChatAttachment[],
  resend: boolean,
  send: ReplySend,
  checkpoint: (update: () => void) => Promise<void>,
) {
  // Keep the original platform chunks and their ids, even at a platform's
  // text limit. A separate marker also works for a remaining media-only part.
  if (resend && progress.next < progress.parts.length && !progress.marked) {
    await send({ text: "【补发 / Redelivery】", textFormat: "plain" }, id + "-resend");
    await checkpoint(() => {
      progress.marked = true;
    });
  }
  while (progress.next < progress.parts.length) {
    const { media, ...part } = progress.parts[progress.next]!;
    const attachments =
      media &&
      (await Promise.all(
        media.map(async (index) => {
          const file = files[index]!;
          return {
            name: file.name!,
            mimeType: file.mimeType!,
            kind: file.kind,
            data: await file.load(),
          };
        }),
      ));
    await send({ ...part, ...(attachments ? { attachments } : {}) }, id + "-" + progress.next);
    await checkpoint(() => {
      progress.next++;
    });
  }
}

export function sameRoute(before: ChannelMessage, next: ChannelMessage) {
  return (
    before.channel === next.channel &&
    before.target === next.target &&
    before.senderId === next.senderId &&
    before.threadId === next.threadId &&
    before.interactionId === next.interactionId &&
    before.isDirectMessage === next.isDirectMessage
  );
}
