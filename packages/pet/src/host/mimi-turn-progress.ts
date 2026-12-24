import { open } from "node:fs/promises";

/**
 * Tools whose host-confirmed outcome is the turn's reply. Text the model says
 * after calling one is not shown: the host's own text replaces it.
 */
const REPLY_TOOLS: ReadonlySet<string> = new Set([
  "GatewayReply",
  "SendMessage",
  "DelegateWork",
  "BindConversationSession",
]);
const CHUNK_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

export interface MimiTurnProgress {
  /** What Mimi said before each tool call, in order. */
  progress: string[];
  /** Her last words, unless a reply tool made the host's text the reply. */
  trailing?: string;
}

interface Record {
  type?: unknown;
  data?: {
    role?: unknown;
    clientMessageId?: unknown;
    content?: unknown;
    displayOnly?: unknown;
    toolName?: unknown;
  };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? String((block as { text?: unknown }).text ?? "")
        : "",
    )
    .join("")
    .trim();
}

function toolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block && typeof block === "object" && (block as { type?: unknown }).type === "tool_use"
      ? [String((block as { name?: unknown }).name ?? "")]
      : [],
  );
}

/**
 * Splits one finished run of Mimi's transcript (from the owner message that
 * started it to its run result) into what she said along the way and her
 * last words. Messages the host only displays are skipped.
 */
export function mimiTurnProgressFromRecords(records: readonly Record[]): MimiTurnProgress {
  const progress: string[] = [];
  let pending: string | undefined;
  let replied = false;
  const settle = () => {
    if (pending && !replied) progress.push(pending);
    pending = undefined;
  };
  for (const record of records) {
    const data = record.data ?? {};
    if (record.type === "tool_use") {
      settle();
      if (REPLY_TOOLS.has(String(data.toolName ?? ""))) replied = true;
      continue;
    }
    if (record.type !== "message" || data.role !== "assistant" || data.displayOnly === true)
      continue;
    const text = messageText(data.content);
    const tools = toolNames(data.content);
    if (text) {
      settle();
      pending = text;
    }
    if (tools.length) {
      settle();
      if (tools.some((name) => REPLY_TOOLS.has(name))) replied = true;
    }
  }
  return { progress, ...(pending && !replied && { trailing: pending }) };
}

function parse(raw: string): Record | undefined {
  if (!raw.trim()) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as Record) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the run Mimi finished for `clientMessageId` from the tail of her
 * transcript. Undefined while the run's result is not written yet, or when
 * the run is not in the last few MiB.
 */
export async function readMimiTurnProgress(
  transcriptFile: string,
  clientMessageId: string,
  options: { maxScanBytes?: number; chunkBytes?: number } = {},
): Promise<MimiTurnProgress | undefined> {
  const handle = await open(transcriptFile, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  const maxScan = options.maxScanBytes ?? MAX_SCAN_BYTES;
  const chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  const run: Record[] = [];
  let finished = false;
  const take = (raw: string): boolean => {
    const record = parse(raw);
    if (!record) return false;
    const data = record.data ?? {};
    if (!finished) {
      finished = record.type === "run_result" && data.clientMessageId === clientMessageId;
      return false;
    }
    if (
      record.type === "message" &&
      data.role === "user" &&
      data.clientMessageId === clientMessageId &&
      data.displayOnly !== true
    )
      return true;
    run.push(record);
    return false;
  };
  try {
    const size = (await handle.stat()).size;
    let position = size;
    let carry = Buffer.alloc(0);
    while (position > 0 && size - position < maxScan) {
      const length = Math.min(chunkBytes, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      const buffer = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let end = buffer.length;
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        if (buffer[index] !== 0x0a) continue;
        if (take(buffer.subarray(index + 1, end).toString("utf8")))
          return mimiTurnProgressFromRecords(run.reverse());
        end = index;
      }
      carry = buffer.subarray(0, end);
      if (position === 0 && take(carry.toString("utf8")))
        return mimiTurnProgressFromRecords(run.reverse());
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Whether Mimi's transcript holds a conversation with the owner: one owner
 * message is enough. Reads from the start, at most `maxScanBytes`.
 */
export async function mimiTranscriptHasConversation(
  transcriptFile: string,
  options: { maxScanBytes?: number; chunkBytes?: number } = {},
): Promise<boolean> {
  const handle = await open(transcriptFile, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return false;
  const maxScan = options.maxScanBytes ?? 1024 * 1024;
  const chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  const isOwnerMessage = (raw: string): boolean => {
    const record = parse(raw);
    return (
      record?.type === "message" && record.data?.role === "user" && record.data.displayOnly !== true
    );
  };
  try {
    const size = Math.min((await handle.stat()).size, maxScan);
    let position = 0;
    let carry = Buffer.alloc(0);
    while (position < size) {
      const length = Math.min(chunkBytes, size - position);
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      position += length;
      const buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      for (let index = 0; index < buffer.length; index += 1) {
        if (buffer[index] !== 0x0a) continue;
        if (isOwnerMessage(buffer.subarray(start, index).toString("utf8"))) return true;
        start = index + 1;
      }
      carry = buffer.subarray(start);
    }
    return isOwnerMessage(carry.toString("utf8"));
  } finally {
    await handle.close();
  }
}
