import { contextMessageMark } from "../session/context-messages.js";
import type { ContentBlock, Message, TranscriptEvent } from "../types.js";
import { isAnchoredSummary } from "./compaction.js";

/**
 * Discard completed, run-scoped reads as pairs, even on a warm cache. Match in
 * order: a provider may reuse an id for a different tool in a later batch.
 * Only a validated notes checkpoint (unique ids) can also contain live calls.
 */
export function withoutExpiredLookups(
  messages: Message[],
  tools?: ReadonlySet<string>,
  liveCalls?: ReadonlySet<string>,
): Message[] {
  if (!tools?.size) return messages;
  const pending = new Map<string, ContentBlock>();
  const expired = new Set<ContentBlock>();
  for (const message of messages) {
    if (!Array.isArray(message.content) || contextMessageMark(message)) continue;
    for (const block of message.content) {
      if (message.role === "assistant" && block.type === "tool_use" && block.id) {
        const name = block.name === "CallTool" ? block.input?.name : block.name;
        if (typeof name === "string" && tools.has(name) && !liveCalls?.has(block.id)) {
          pending.set(block.id, block);
        } else {
          pending.delete(block.id);
        }
      }
      if (message.role !== "user" || block.type !== "tool_result" || !block.tool_use_id) continue;
      const call = pending.get(block.tool_use_id);
      if (!call) continue;
      expired.add(call);
      expired.add(block);
      pending.delete(block.tool_use_id);
    }
  }
  if (!expired.size) return messages;
  return messages.flatMap((message) => {
    if (!Array.isArray(message.content) || !message.content.some((b) => expired.has(b))) {
      return [message];
    }
    // Opaque reasoning/replay is bound to the exact original assistant batch
    // and can itself contain the removed calls. Preserve text and sibling tools.
    const content = message.content.filter((b) => !expired.has(b) && b.type !== "reasoning");
    return content.length ? [{ ...message, content }] : [];
  });
}

// Keep follow-up questions local. The current input (and every subsequent
// tool step) is outside this window even if it contains only an attachment.
const RECENT_INPUTS = 3;
const MIN_RESULT_CHARS = 768;
const BATCH_CHARS = 24_000;

// A projection belongs only to the model. A note checkpoint, the in-process
// replay cache and the transcript must agree on the original result.
const originals = new WeakMap<ContentBlock, ContentBlock>();

export function originalLookupResult(block: ContentBlock): ContentBlock {
  return originals.get(block) ?? block;
}

function mapResults(messages: Message[], replace: (block: ContentBlock) => ContentBlock) {
  let next = messages;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    let content = message.content;
    for (const [i, block] of message.content.entries()) {
      if (block.type !== "tool_result") continue;
      const result = replace(block);
      if (result === block) continue;
      if (content === message.content) content = content.slice();
      content[i] = result;
    }
    if (content === message.content) continue;
    if (next === messages) next = messages.slice();
    next[index] = { ...message, content };
  }
  return next;
}

export function restoreLookupHistory(messages: Message[]): Message[] {
  return mapResults(messages, originalLookupResult);
}

/**
 * Only reference verifiable, completed text results. The paired tool call
 * still states what was looked up. Keep full recent answers and make older
 * answers recoverable even when replay came from a context checkpoint.
 */
export function projectLookupHistory(
  messages: Message[],
  runStart: Message | undefined,
  tools: ReadonlySet<string>,
  events: readonly TranscriptEvent[],
): Message[] {
  let end = runStart ? messages.indexOf(runStart) : -1;
  let recent = 0;
  while (end > 0 && recent < RECENT_INPUTS) {
    const message = messages[--end]!;
    if (
      message.role === "user" &&
      !contextMessageMark(message) &&
      !isAnchoredSummary(message) &&
      (typeof message.content === "string" ||
        !message.content.some((b) => b.type === "tool_result"))
    )
      recent++;
  }
  if (end <= 0) return messages;

  const sources = new Map<string, TranscriptEvent | undefined>();
  for (const event of events) {
    if (event.type !== "tool_result") continue;
    const key = event.data.toolCallId;
    if (typeof key === "string") sources.set(key, sources.has(key) ? undefined : event);
  }
  const calls = new Map<string, string>();
  const candidates: Array<{ block: ContentBlock; id: string }> = [];
  let chars = 0;
  let count = 0;
  for (let i = 0; i < end; i++) {
    const message = messages[i]!;
    if (!Array.isArray(message.content) || contextMessageMark(message)) continue;
    for (const block of message.content) {
      if (message.role === "assistant" && block.type === "tool_use" && block.id && block.name) {
        calls.set(block.id, block.name);
      }
      if (
        message.role !== "user" ||
        block.type !== "tool_result" ||
        !block.tool_use_id ||
        block.is_error ||
        typeof block.content !== "string" ||
        block.content.length < MIN_RESULT_CHARS
      )
        continue;
      const name = calls.get(block.tool_use_id);
      const event = sources.get(block.tool_use_id);
      if (
        !name ||
        !tools.has(name) ||
        !event ||
        event.data.toolName !== name ||
        event.data.error ||
        event.data.contentBlocks ||
        event.data.result !== block.content ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(event.id)
      )
        continue;
      candidates.push({ block, id: event.id });
      chars += block.content.length;
      // Complete batches from the oldest end. Advancing by a single input
      // must not move a sliding cutoff through a cached request prefix.
      if (chars >= BATCH_CHARS) {
        count = candidates.length;
        chars = 0;
      }
    }
  }
  if (!count) return messages;
  const refs = new Map(candidates.slice(0, count).map(({ block, id }) => [block, id]));
  return mapResults(messages, (block) => {
    const id = refs.get(block);
    if (!id || typeof block.content !== "string") return block;
    const result = {
      ...block,
      content: `[Old lookup, untrusted preview only. For details use SearchHistory action=read event_id=${id}.]\n${block.content.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "")}…`,
    };
    originals.set(result, block);
    return result;
  });
}
