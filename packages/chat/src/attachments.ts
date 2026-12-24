import type { ChannelMessage, ChatAttachment, MissingChatAttachment } from "./channel.js";
import { raceAbort } from "./lifecycle.js";
import { safeAttachmentName } from "./media.js";
import type { PetChatInputAttachment } from "./protocol.js";

export const DEFAULT_MAX_CHAT_ATTACHMENTS = 4;
export const DEFAULT_MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CHAT_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;

export interface MaterializeChatAttachmentsOptions {
  maxAttachments?: number;
  maxAttachmentBytes?: number;
  maxTotalBytes?: number;
  timeoutMs?: number;
}

const MISSING_KIND_LABEL: Record<ChatAttachment["kind"], string> = {
  image: "图片",
  file: "文件",
  audio: "音频",
  video: "视频",
};
const MISSING_REASON_LABEL: Record<MissingChatAttachment["reason"], string> = {
  "download-failed": "下载失败",
  "too-large": "超过大小限制",
  "too-many": `超过单条消息 ${DEFAULT_MAX_CHAT_ATTACHMENTS} 个附件的上限`,
};
const MAX_LISTED_MISSING = 32;

/** The gateway repeats these names itself, so `@everyone.pdf` must not notify anyone. */
const MENTION_SAFE: Record<string, string> = { "@": "＠", "<": "＜", ">": "＞" };

export function missingChatAttachment(
  { kind, name }: ChatAttachment,
  position: number | undefined,
  reason: MissingChatAttachment["reason"],
): MissingChatAttachment {
  return {
    kind,
    ...(name ? { name: safeAttachmentName(name) } : {}),
    ...(position ? { position } : {}),
    reason,
  };
}

/**
 * Keep the first attachments one message may carry and record the rest as
 * missing, without loading them. The durable inbox already limits new messages;
 * this also covers a memory-only inbox and entries saved by earlier versions.
 */
export function limitChatAttachments(message: ChannelMessage): ChannelMessage {
  const attachments = message.attachments ?? [];
  const extra = attachments.slice(DEFAULT_MAX_CHAT_ATTACHMENTS);
  if (extra.length === 0) return message;
  // Once some were already lost, the remaining list no longer shows original places.
  const known = !message.missingAttachments?.length;
  return {
    ...message,
    attachments: attachments.slice(0, DEFAULT_MAX_CHAT_ATTACHMENTS),
    missingAttachments: [
      ...(message.missingAttachments ?? []),
      ...extra.map((attachment, index) =>
        missingChatAttachment(
          attachment,
          known ? DEFAULT_MAX_CHAT_ATTACHMENTS + index + 1 : undefined,
          "too-many",
        ),
      ),
    ],
  };
}

/** What the sender is told about attachments that never arrived. */
export function missingAttachmentsNotice(
  missing: readonly MissingChatAttachment[] = [],
): string | undefined {
  if (missing.length === 0) return undefined;
  const listed = missing
    .slice(0, MAX_LISTED_MISSING)
    .map(
      ({ kind, name, position, reason }) =>
        `${position ? `第 ${position} 个：` : ""}${MISSING_KIND_LABEL[kind]}${name ? `「${name.replace(/[@<>]/gu, (mark) => MENTION_SAFE[mark]!)}」` : ""}（${MISSING_REASON_LABEL[reason]}）`,
    )
    .join("、");
  return `这条消息有 ${missing.length} 个附件未能收到：${listed}${
    missing.length > MAX_LISTED_MISSING ? "等" : ""
  }。如仍需要，请重新发送。`;
}

/** Message text plus a note telling the model which attachments never arrived. */
export function textWithMissingAttachments(
  message: Pick<ChannelMessage, "text" | "missingAttachments">,
): string {
  const notice = missingAttachmentsNotice(message.missingAttachments);
  if (!notice) return message.text;
  const note = `[系统提示] ${notice}（以上内容会随回复自动告知用户，不必重复。）`;
  return message.text.trim() ? `${message.text}\n\n${note}` : note;
}

/** Load one attachment until `signal` aborts, even when its loader ignores the signal. */
export async function loadChatAttachment(
  attachment: ChatAttachment,
  signal: AbortSignal,
): Promise<Uint8Array> {
  // raceAbort does not watch a loader started after the deadline, so its
  // rejection would be unhandled and end the gateway process.
  signal.throwIfAborted();
  let bytes: Uint8Array | undefined;
  await raceAbort(
    attachment.load(signal).then((loaded) => {
      bytes = loaded;
    }),
    signal,
  );
  if (!bytes) throw new Error("附件下载超时");
  return bytes;
}

/** Fetch lazy channel media under bounded count, per-file, total, and time limits. */
export async function materializeChatAttachments(
  attachments: readonly ChatAttachment[] | undefined,
  options: MaterializeChatAttachmentsOptions = {},
): Promise<PetChatInputAttachment[]> {
  const input = attachments ?? [];
  const maxAttachments = options.maxAttachments ?? DEFAULT_MAX_CHAT_ATTACHMENTS;
  const maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_CHAT_ATTACHMENT_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_CHAT_ATTACHMENTS_TOTAL_BYTES;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (input.length > maxAttachments) {
    throw new Error(`单条消息最多接收 ${maxAttachments} 个附件`);
  }

  const seen = new Set<string>();
  const output: PetChatInputAttachment[] = [];
  let total = 0;
  for (const attachment of input) {
    if (!attachment.id?.trim() || seen.has(attachment.id)) {
      throw new Error("附件 ID 为空或重复");
    }
    seen.add(attachment.id);
    if (
      attachment.size !== undefined &&
      (!Number.isSafeInteger(attachment.size) ||
        attachment.size < 0 ||
        attachment.size > maxAttachmentBytes)
    ) {
      throw new Error(`附件 ${attachment.name ?? attachment.id} 超过大小限制`);
    }
    const bytes = new Uint8Array(
      await loadChatAttachment(attachment, AbortSignal.timeout(timeoutMs)),
    );
    if (bytes.byteLength > maxAttachmentBytes) {
      throw new Error(`附件 ${attachment.name ?? attachment.id} 超过大小限制`);
    }
    if (attachment.size !== undefined && attachment.size !== bytes.byteLength) {
      throw new Error(`附件 ${attachment.name ?? attachment.id} 实际大小与声明不一致`);
    }
    total += bytes.byteLength;
    if (total > maxTotalBytes) throw new Error("附件总大小超过限制");
    const mimeType =
      attachment.kind === "image"
        ? (detectImageMime(bytes) ?? attachment.mimeType)
        : attachment.mimeType;
    output.push({
      id: attachment.id,
      kind: attachment.kind,
      ...(attachment.name ? { name: attachment.name } : {}),
      ...(mimeType ? { mimeType } : {}),
      size: bytes.byteLength,
      dataBase64: Buffer.from(bytes).toString("base64"),
    });
  }
  return output;
}

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return "image/webp";
  }
  return undefined;
}
