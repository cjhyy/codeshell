import { open } from "node:fs/promises";
import {
  PET_HOST_ACTION_RECEIPT_CLIENT_ID_PREFIX,
  replacementReceiptDisplayMetadata,
} from "../../shared/pet-host-action-receipt.js";

/**
 * A line of Mimi's chat that only her own transcript holds: a brief, a notice,
 * a report or the receipt of what a turn actually sent. The phone reads her
 * Session's output, which never carries these, and places each one as the
 * Desktop chat does: `replaces` stands in for that turn's reply, anything else
 * follows the turn of `after` (or precedes everything when there is none).
 */
export type MimiChatNote = {
  id: string;
  text: string;
  at?: number;
  after?: string;
  replaces?: string;
  channel?: string;
};

const TAIL_BYTES = 1024 * 1024;
const MAX_NOTES = 50;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("");
}

/** The notes in the last `tailBytes` of a Mimi transcript, oldest first. */
export async function readMimiChatNotes(
  file: string,
  tailBytes = TAIL_BYTES,
): Promise<MimiChatNote[]> {
  let text: string;
  let partial: boolean;
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return [];
  try {
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    text = buffer.toString("utf8");
    partial = start > 0;
  } finally {
    await handle.close();
  }
  const lines = text.split("\n");
  if (partial) lines.shift();
  const notes: MimiChatNote[] = [];
  let after: string | undefined;
  for (const line of lines) {
    if (!line.trim()) continue;
    let event: { type?: unknown; data?: Record<string, unknown>; timestamp?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== "message" || !event.data) continue;
    const { role, clientMessageId: id, displayOnly } = event.data;
    if (typeof id !== "string" || !id) continue;
    if (role === "user" && !displayOnly) after = id;
    if (role !== "assistant" || !displayOnly) continue;
    if (!id.startsWith(PET_HOST_ACTION_RECEIPT_CLIENT_ID_PREFIX)) continue;
    const body = textOf(event.data.content).trim();
    if (!body) continue;
    const replacement = replacementReceiptDisplayMetadata(id, body);
    notes.push({
      id,
      text: body,
      ...(typeof event.timestamp === "number" && { at: event.timestamp }),
      ...(replacement
        ? {
            replaces: replacement.sourceClientMessageId,
            ...(replacement.deliveryChannel && { channel: replacement.deliveryChannel }),
          }
        : after && { after }),
    });
  }
  return notes.slice(-MAX_NOTES);
}
