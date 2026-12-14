import { createHash } from "node:crypto";
import type { ContentBlock, Message, TranscriptEvent } from "../types.js";

/** Host-generated replay state. Models supply the note text, never this snapshot. */
export interface ContextCheckpointSnapshot {
  version: 1;
  noteId: string;
  coveredThroughEventId: string;
  messages: Message[];
  clientMessageIds: Array<[string, number]>;
}

export function checkpointHash(snapshot: ContextCheckpointSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

/** Complete, ordered provider pairs are required before a checkpoint can commit. */
export function hasCompleteContextToolPairs(messages: readonly Message[]): boolean {
  const pending = new Set<string>();
  const used = new Set<string>();
  for (const message of messages) {
    if (
      pending.size > 0 &&
      (message.role !== "user" ||
        !Array.isArray(message.content) ||
        message.content.length === 0 ||
        message.content.some((block) => block.type !== "tool_result"))
    )
      return false;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        if (message.role !== "assistant" || !block.id || used.has(block.id)) return false;
        used.add(block.id);
        pending.add(block.id);
      } else if (block.type === "tool_result") {
        if (message.role !== "user" || !block.tool_use_id || !pending.delete(block.tool_use_id)) {
          return false;
        }
      }
    }
  }
  return pending.size === 0;
}

export function readCheckpoint(
  event: TranscriptEvent,
  precedingEvents: readonly TranscriptEvent[],
): ContextCheckpointSnapshot | undefined {
  if (event.type !== "context_checkpoint") return undefined;
  const data = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    data.version !== 1 ||
    typeof data.noteId !== "string" ||
    typeof data.coveredThroughEventId !== "string" ||
    !Array.isArray(data.messages) ||
    data.messages.length === 0 ||
    !Array.isArray(data.clientMessageIds)
  )
    return undefined;
  const noteIndex = precedingEvents.findIndex((candidate) => candidate.id === data.noteId);
  const cursorIndex = precedingEvents.findIndex(
    (candidate) => candidate.id === data.coveredThroughEventId,
  );
  const note = precedingEvents[noteIndex];
  if (
    cursorIndex < 0 ||
    noteIndex <= cursorIndex ||
    note?.type !== "context_note" ||
    !note.data ||
    typeof note.data.text !== "string" ||
    note.data.text.trim().length === 0 ||
    note.data.coveredThroughEventId !== data.coveredThroughEventId
  )
    return undefined;
  for (const value of data.messages) {
    if (!value || typeof value !== "object") return undefined;
    const message = value as Message;
    if (!["user", "assistant", "system", "tool"].includes(message.role)) return undefined;
    if (!validCheckpointContent(message.content)) return undefined;
  }
  const seen = new Set<string>();
  for (const pair of data.clientMessageIds) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      seen.has(pair[0]) ||
      !Number.isSafeInteger(pair[1]) ||
      pair[1] < 0 ||
      pair[1] >= data.messages.length
    )
      return undefined;
    seen.add(pair[0]);
  }
  const snapshot: ContextCheckpointSnapshot = {
    version: 1,
    noteId: data.noteId,
    coveredThroughEventId: data.coveredThroughEventId,
    messages: data.messages,
    clientMessageIds: data.clientMessageIds,
  };
  if (
    data.checksum !== checkpointHash(snapshot) ||
    !hasCompleteContextToolPairs(snapshot.messages)
  ) {
    return undefined;
  }
  return snapshot;
}

export function validCheckpointContent(content: unknown, depth = 0): boolean {
  if (typeof content === "string") return true;
  if (!Array.isArray(content) || depth > 8) return false;
  return content.every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const block = value as ContentBlock;
    switch (block.type) {
      case "text":
      case "reasoning":
        return (
          (block.text === undefined || typeof block.text === "string") &&
          (block.reasoningContent === undefined || typeof block.reasoningContent === "string")
        );
      case "image":
        return (
          block.source?.type === "base64" &&
          typeof block.source.media_type === "string" &&
          typeof block.source.data === "string"
        );
      case "tool_use":
        return (
          depth === 0 &&
          typeof block.id === "string" &&
          (block.name === undefined || typeof block.name === "string") &&
          (block.input === undefined ||
            (block.input !== null &&
              typeof block.input === "object" &&
              !Array.isArray(block.input)))
        );
      case "tool_result":
        return (
          depth === 0 &&
          typeof block.tool_use_id === "string" &&
          (block.content === undefined || validCheckpointContent(block.content, depth + 1))
        );
      default:
        return false;
    }
  });
}
