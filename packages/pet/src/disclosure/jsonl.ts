/**
 * Tail-read a JSONL transcript without loading unbounded files: files larger
 * than TAIL_BYTES read only the last TAIL_BYTES and drop the first partial
 * line. Malformed lines are skipped (mirrors core Transcript.loadFromFile).
 */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";

const TAIL_BYTES = 512 * 1024;
/**
 * Wider bound for a caller that must look further back than TAIL_BYTES, such
 * as finding a long-running Session's last real request behind megabytes of
 * tool output.
 */
export const WIDE_TAIL_BYTES = 8 * 1024 * 1024;

export interface DiskTranscriptEvent {
  id?: string;
  type?: string;
  timestamp?: number;
  turnNumber?: number;
  data?: Record<string, unknown>;
}

export async function readTranscriptTail(
  transcriptPath: string,
  options: { maxBytes?: number } = {},
): Promise<DiskTranscriptEvent[]> {
  return readTranscriptWindow(transcriptPath, options.maxBytes ?? TAIL_BYTES, false);
}

export function readTranscriptHead(transcriptPath: string): Promise<DiskTranscriptEvent[]> {
  return readTranscriptWindow(transcriptPath, TAIL_BYTES, true);
}

/** Bounded, regular files directly inside an owned session directory. */
export async function readSessionFileWindow(
  path: string,
  maxBytes: number,
  mode: "head" | "tail" | "whole",
): Promise<{ text: string; start: number; cutEnd: boolean } | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const parent = dirname(path);
    const before = await lstat(parent);
    if (!before.isDirectory()) return null;
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = await handle.stat();
    const [file, directory] = await Promise.all([lstat(path), lstat(parent)]);
    if (
      !file.isFile() ||
      !opened.isFile() ||
      !directory.isDirectory() ||
      file.dev !== opened.dev ||
      file.ino !== opened.ino ||
      directory.dev !== before.dev ||
      directory.ino !== before.ino
    )
      return null;
    const start = mode === "tail" ? Math.max(0, opened.size - maxBytes) : 0;
    const cutEnd = mode !== "tail" && opened.size > maxBytes;
    if (mode === "whole" && cutEnd) return { text: "", start, cutEnd };
    const buffer = Buffer.alloc(Math.min(opened.size, maxBytes));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        start + offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { text: buffer.subarray(0, offset).toString("utf8"), start, cutEnd };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function readTranscriptWindow(
  transcriptPath: string,
  maxBytes: number,
  head: boolean,
): Promise<DiskTranscriptEvent[]> {
  const window = await readSessionFileWindow(transcriptPath, maxBytes, head ? "head" : "tail");
  if (!window) return [];
  const { text, start, cutEnd } = window;
  const lines = text.split("\n");
  if (start > 0) lines.shift();
  if (cutEnd) lines.pop();
  const events: DiskTranscriptEvent[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as DiskTranscriptEvent;
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      // skip malformed line
    }
  }
  return events;
}

export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: "text"; text: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("");
  }
  return "";
}
