/**
 * Context compaction strategies.
 *
 * Tier 0: truncateToolResult — truncate oversized individual results
 * Tier 1: microcompact — zero-cost, clears old tool_result content
 * Tier 2: LLM summary — generates summary via model call (async)
 * Tier 3: window compact — keeps first + last N messages (sync fallback)
 * Emergency: dropOldestRounds — progressive API-round-based truncation
 *
 * All slicing functions use adjustIndexToPreserveAPIInvariants()
 * to prevent splitting tool_use / tool_result pairs.
 */

import type { ContentBlock, Message } from "../types.js";
import { joinToolResultText } from "../utils/tool-schema-discovery.js";
import { estimateMessagesTokens, estimateStringTokens } from "./token-counter.js";
import { toolSchemaResultIds } from "./tool-schema-results.js";
import {
  replaceToolResultText,
  createToolTextReplacement,
  toolResultText,
  truncateToolOutput,
} from "./tool-output-budget.js";

/**
 * Estimate token count from messages.
 * Uses per-block-type estimation with 33% overhead padding.
 */
export function estimateTokens(messages: Message[]): number {
  return Math.ceil(estimateMessagesTokens(messages) * (4 / 3));
}

export const IMAGE_HISTORY_PLACEHOLDER_PREFIX = "[image #";
export const IMAGE_HISTORY_PLACEHOLDER_SUFFIX =
  ", pixels omitted; reload with view_image(imageNumber) if needed]";
const LEGACY_IMAGE_HISTORY_PLACEHOLDER_SUFFIX = ", 已处理 / already provided earlier]";

interface ImagePreserveSet {
  has(message: Message): boolean;
}

export interface DowngradeImageHistoryOptions {
  /**
   * Messages whose image payloads should remain available in this request.
   * Preserved payloads still count toward stable image numbering.
   */
  preserveMessages?: ImagePreserveSet;
  /** Individual images retained by a bounded history window. */
  preserveImages?: ReadonlySet<ContentBlock>;
}

export interface DowngradeImageHistoryResult {
  messages: Message[];
  replacedCount: number;
}

export interface Base64ImageHistoryEntry {
  imageNumber: number;
  block: ContentBlock;
}

export function collectBase64Images(messages: Message[]): Base64ImageHistoryEntry[] {
  const entries: Base64ImageHistoryEntry[] = [];
  let nextImageNumber = 1;

  const visitBlocks = (blocks: ContentBlock[]) => {
    for (const block of blocks) {
      const placeholderNumber = imageHistoryPlaceholderNumber(block);
      if (placeholderNumber !== undefined) {
        nextImageNumber = Math.max(nextImageNumber, placeholderNumber + 1);
        continue;
      }

      if (isBase64ImageBlock(block)) {
        entries.push({ imageNumber: nextImageNumber++, block });
        continue;
      }

      if (block.type === "tool_result" && Array.isArray(block.content)) {
        visitBlocks(block.content);
      }
    }
  };

  for (const msg of messages) {
    if (Array.isArray(msg.content)) visitBlocks(msg.content);
  }

  return entries;
}

export function findImageByNumber(
  messages: Message[],
  imageNumber: number,
): Base64ImageHistoryEntry | undefined {
  if (!Number.isSafeInteger(imageNumber) || imageNumber <= 0) return undefined;
  return collectBase64Images(messages).find((entry) => entry.imageNumber === imageNumber);
}

/**
 * Replace image payload blocks outside the caller's retention window with markers.
 *
 * The transcript may retain the full image bytes for rendering/resume, but the
 * working history may omit older pixels without claiming they were understood.
 * This handles both our internal Anthropic-style image
 * blocks and OpenAI-style data-url image blocks defensively, including images
 * nested inside tool_result.content arrays (view_image / browser screenshots).
 */
export function downgradeImagePayloadsInHistory(
  messages: Message[],
  options: DowngradeImageHistoryOptions = {},
): DowngradeImageHistoryResult {
  let replacedCount = 0;
  let changed = false;
  const imageNumberQueues = new WeakMap<object, number[]>();

  for (const entry of collectBase64Images(messages)) {
    const key = entry.block as object;
    const existing = imageNumberQueues.get(key);
    if (existing) {
      existing.push(entry.imageNumber);
    } else {
      imageNumberQueues.set(key, [entry.imageNumber]);
    }
  }

  const takeImageNumber = (block: ContentBlock): number | undefined => {
    const queue = imageNumberQueues.get(block as object);
    return queue?.shift();
  };

  const placeholderFor = (imageNumber: number): ContentBlock => ({
    type: "text",
    text: `${IMAGE_HISTORY_PLACEHOLDER_PREFIX}${imageNumber}${IMAGE_HISTORY_PLACEHOLDER_SUFFIX}`,
  });

  const transformBlocks = (
    blocks: ContentBlock[],
    preserve: boolean,
  ): { blocks: ContentBlock[]; changed: boolean } => {
    let blocksChanged = false;
    const out = blocks.map((block) => {
      const placeholderNumber = imageHistoryPlaceholderNumber(block);
      if (placeholderNumber !== undefined) {
        return block;
      }

      if (isBase64ImageBlock(block)) {
        const imageNumber = takeImageNumber(block);
        if (imageNumber === undefined) return block;
        if (preserve || options.preserveImages?.has(block)) return block;
        replacedCount++;
        blocksChanged = true;
        return placeholderFor(imageNumber);
      }

      if (block.type === "tool_result" && Array.isArray(block.content)) {
        const nested = transformBlocks(block.content, preserve);
        if (nested.changed) {
          blocksChanged = true;
          return { ...block, content: nested.blocks };
        }
      }

      return block;
    });

    return { blocks: blocksChanged ? out : blocks, changed: blocksChanged };
  };

  const out = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const preserve = options.preserveMessages?.has(msg) === true;
    const result = transformBlocks(msg.content, preserve);
    if (!result.changed) return msg;
    changed = true;
    return { ...msg, content: result.blocks };
  });

  return { messages: changed ? out : messages, replacedCount };
}

export function messageHasBase64ImagePayload(message: Message): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some(blockHasBase64ImagePayload);
}

function blockHasBase64ImagePayload(block: ContentBlock): boolean {
  if (isBase64ImageBlock(block)) return true;
  return (
    block.type === "tool_result" &&
    Array.isArray(block.content) &&
    block.content.some(blockHasBase64ImagePayload)
  );
}

function imageHistoryPlaceholderNumber(block: ContentBlock): number | undefined {
  if (block.type !== "text" || typeof block.text !== "string") return undefined;
  const escapedPrefix = IMAGE_HISTORY_PLACEHOLDER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const suffixes = [IMAGE_HISTORY_PLACEHOLDER_SUFFIX, LEGACY_IMAGE_HISTORY_PLACEHOLDER_SUFFIX]
    .map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const match = block.text.match(new RegExp(`^${escapedPrefix}(\\d+)(?:${suffixes})$`));
  if (!match?.[1]) return undefined;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function isBase64ImageBlock(block: ContentBlock): boolean {
  if (
    block.type === "image" &&
    block.source?.type === "base64" &&
    typeof block.source.data === "string" &&
    block.source.data.length > 0
  ) {
    return true;
  }

  const maybeOpenAI = block as unknown as {
    type?: string;
    image_url?: { url?: string };
  };
  return (
    maybeOpenAI.type === "image_url" &&
    typeof maybeOpenAI.image_url?.url === "string" &&
    /^data:image\/[^;,]+;base64,/i.test(maybeOpenAI.image_url.url)
  );
}

/**
 * Reconcile user-supplied compaction ratios into a safe ordering.
 *
 * The three ratios must satisfy `floor < compact < summarize`: a cut that
 * stops at `summarize` would otherwise remove more than a compaction asks for.
 * Users edit these freely in settings.json, so we clamp
 * rather than trust: summarize is pulled up to at least compact, floor is
 * pushed down to at most compact. Absent fields are left undefined so the
 * ContextManager keeps its own default for them.
 */
export function clampContextRatios(input: {
  compactAtRatio?: number;
  summarizeAtRatio?: number;
  microcompactFloorRatio?: number;
}): {
  compactAtRatio?: number;
  summarizeAtRatio?: number;
  microcompactFloorRatio?: number;
} {
  const compact = input.compactAtRatio;
  const summarize =
    input.summarizeAtRatio !== undefined && compact !== undefined
      ? Math.max(input.summarizeAtRatio, compact)
      : input.summarizeAtRatio;
  const floor =
    input.microcompactFloorRatio !== undefined && compact !== undefined
      ? Math.min(input.microcompactFloorRatio, compact)
      : input.microcompactFloorRatio;
  return {
    compactAtRatio: compact,
    summarizeAtRatio: summarize,
    microcompactFloorRatio: floor,
  };
}

// ─── Tool Use / Result Pair Protection ──────────────────────────────

/**
 * Expand a slice start-index backwards so that every tool_result in the
 * kept range has its corresponding tool_use in the kept range too.
 *
 * Without this, windowCompact / applySummaryCompaction can produce
 * messages where tool_result references a tool_use_id that was
 * compacted away, causing an API validation error.
 */
export function adjustIndexToPreserveAPIInvariants(
  messages: Message[],
  startIndex: number,
): number {
  let adjusted = startIndex;

  // Collect all tool_use_ids referenced by tool_results in the kept range
  const neededToolUseIds = new Set<string>();
  for (let i = adjusted; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_result" && block.tool_use_id) {
        neededToolUseIds.add(block.tool_use_id);
      }
    }
  }

  // Remove IDs that are already in the kept range
  for (let i = adjusted; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id) {
        neededToolUseIds.delete(block.id);
      }
    }
  }

  if (neededToolUseIds.size === 0) return adjusted;

  // Search backwards for assistant messages containing needed tool_use blocks
  for (let i = adjusted - 1; i >= 0 && neededToolUseIds.size > 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id && neededToolUseIds.has(block.id)) {
        neededToolUseIds.delete(block.id);
        if (i < adjusted) adjusted = i;
      }
    }
  }

  return adjusted;
}

/**
 * Shrink a kept-prefix end-index so that every tool_use in the prefix keeps
 * its tool_result in the prefix too. The counterpart of
 * adjustIndexToPreserveAPIInvariants for slices that keep the beginning.
 */
function adjustPrefixEndToPreserveAPIInvariants(messages: Message[], endIndex: number): number {
  let end = Math.min(endIndex, messages.length);
  for (;;) {
    const useIndexById = new Map<string, number>();
    for (let i = 0; i < end; i++) {
      const msg = messages[i];
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type === "tool_use" && block.id) useIndexById.set(block.id, i);
      }
    }
    let next = end;
    for (let i = end; i < messages.length && useIndexById.size > 0; i++) {
      const msg = messages[i];
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const useIndex = useIndexById.get(block.tool_use_id);
        if (useIndex !== undefined && useIndex < next) next = useIndex;
      }
    }
    if (next === end) return end;
    end = next;
  }
}

/** What a positional cut carries over, and where the model can read the rest. */
export interface CutOptions {
  /** Messages the cut must not lose, mapped to the form they keep (history-cut.ts). */
  keep?: ReadonlyMap<Message, Message>;
  transcriptPath?: string;
}

/** Replace messages[start, end) with a note, except for the ones the cut must keep. */
function removeSpan(
  messages: Message[],
  start: number,
  end: number,
  { keep, transcriptPath }: CutOptions,
): Message[] {
  const note: Message = {
    role: "user",
    content:
      "<system-reminder>[Earlier messages were removed here to fit the context window." +
      (transcriptPath ? ` Read the full transcript if you need them: ${transcriptPath}` : "") +
      "]</system-reminder>",
  };
  const keptForm = (message: Message): Message => keep?.get(message) ?? message;
  const span = messages.slice(start, end);
  // An earlier cut's note is not content: replacing it alone changes nothing.
  const removes = span.some((message) => !keep?.has(message) && message.content !== note.content);
  if (!removes && messages.every((message) => keptForm(message) === message)) return messages;
  return [
    ...messages.slice(0, start).map(keptForm),
    ...(removes ? [note] : []),
    ...span.filter((message) => !removes || keep?.has(message)).map(keptForm),
    ...messages.slice(end).map(keptForm),
  ];
}

/**
 * Snip strategy: keep first N + last M messages, replace middle with a marker.
 * Less aggressive than windowCompact — preserves initial context AND recent history.
 * Protects tool pairs on both boundaries (tail start and kept-prefix end).
 */
export function snipCompact(
  messages: Message[],
  keepFirstN = 3,
  keepLastM = 8,
  options: CutOptions = {},
): Message[] {
  if (messages.length <= keepFirstN + keepLastM + 1) return messages;

  // Adjust last-M boundary to preserve tool pairs
  let lastStart = messages.length - keepLastM;
  lastStart = adjustIndexToPreserveAPIInvariants(messages, lastStart);

  // Ensure we don't overlap with the first-N range
  if (lastStart <= keepFirstN) return messages;

  // A prefix tool call must not lose its result to the snipped middle.
  const firstEnd = adjustPrefixEndToPreserveAPIInvariants(messages, keepFirstN);
  return removeSpan(messages, firstEnd, lastStart, options);
}

/**
 * Window strategy: keep first message + last N messages.
 * Uses adjustIndexToPreserveAPIInvariants to avoid splitting tool pairs.
 * With `options`, what must survive stays and a note marks the gap.
 */
export function windowCompact(
  messages: Message[],
  keepLastN: number,
  options?: CutOptions,
): Message[] {
  if (messages.length <= keepLastN + 1) return messages;

  let startIndex = messages.length - keepLastN;
  startIndex = adjustIndexToPreserveAPIInvariants(messages, startIndex);

  // Always keep first message (system context / user's initial prompt)
  if (startIndex <= 1) return messages;
  return options
    ? removeSpan(messages, 1, startIndex, options)
    : [messages[0], ...messages.slice(startIndex)];
}

/**
 * Tools whose results are safe to clear during microcompact.
 *
 * Tracks the CC `COMPACTABLE_TOOLS` set: only "data-fetching" tools where the
 * result is reconstructible (re-Read, re-Glob, re-Bash). Orchestration tools
 * (TaskCreate / TaskUpdate / Agent / Skill / etc.) are excluded — their
 * results carry conversation state the model needs to keep referencing.
 */
export const COMPACTABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "Bash",
  "PowerShell",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "REPL",
]);

/**
 * Build a tool_use_id → tool name map from the assistant messages preceding
 * the tool_results. tool_use always appears before its tool_result, so this
 * walk lets us decide per-result whether it's compactable.
 */
function buildToolUseIdToNameMap(messages: Message[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id && block.name) {
        map.set(block.id, block.name);
      }
    }
  }
  return map;
}

/**
 * Short fingerprint of the original call so cleared results still tell the
 * model what was here. Picks the most useful arg keys per tool, falls back
 * to a generic JSON preview. Caps total length so we don't reintroduce bulk.
 */
function summarizeToolCallArgs(
  toolName: string | undefined,
  input: Record<string, unknown> | undefined,
): string {
  if (!input || typeof input !== "object") return "";
  const pick = (keys: string[]): string => {
    const parts: string[] = [];
    for (const key of keys) {
      const v = (input as Record<string, unknown>)[key];
      if (typeof v === "string" && v.length > 0) {
        parts.push(`${key}=${v.length > 80 ? v.slice(0, 77) + "..." : v}`);
      }
    }
    return parts.join(" ");
  };

  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit":
      return pick(["file_path", "path", "notebook_path"]);
    case "Glob":
    case "Grep":
      return pick(["pattern", "path", "glob"]);
    case "Bash":
    case "PowerShell":
    case "REPL":
      return pick(["command"]);
    case "WebFetch":
    case "WebSearch":
      return pick(["url", "query"]);
    default: {
      const json = JSON.stringify(input);
      return json.length > 100 ? json.slice(0, 97) + "..." : json;
    }
  }
}

export interface MicrocompactOptions {
  /** Keep this many most-recent compactable tool-result rounds untouched. */
  keepRecentN?: number;
  /** Tool names whose results may be cleared. Defaults to COMPACTABLE_TOOL_NAMES. */
  compactableTools?: ReadonlySet<string>;
  /** Optional callback invoked once when any clearing actually happened. */
  onClear?: (info: { clearedRounds: number; toolNames: string[] }) => void;
}

/**
 * Remove old tool_result content (microcompact).
 *
 * For each tool_result block older than the most-recent N compactable rounds,
 * replaces its content with a short fingerprint of the originating call
 * (e.g. `[Old tool result cleared — Read file_path=/.../foo.ts]`) so the
 * model can decide whether it's worth re-running the tool instead of
 * guessing what it had seen.
 *
 * Behavior changes vs. earlier versions:
 *  - Only clears whitelisted tool names (Read/Glob/Bash/...). Orchestration
 *    tool results (TaskCreate/TaskUpdate/Agent/etc.) are left intact.
 *  - "Round" count is per *compactable* result, not per message with any
 *    tool_result. A round containing only TaskUpdate doesn't count toward N.
 *  - Replacement string includes tool name + key args so the model isn't
 *    forced into blind re-Reads (which then trip the Investigation guard).
 */
export function microcompact(messages: Message[], options: MicrocompactOptions = {}): Message[] {
  const keepRecentN = options.keepRecentN ?? 5;
  const compactable = options.compactableTools ?? COMPACTABLE_TOOL_NAMES;

  const idToName = buildToolUseIdToNameMap(messages);
  const idToInput = new Map<string, Record<string, unknown> | undefined>();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id) {
        idToInput.set(block.id, block.input);
      }
    }
  }

  // Walk back, counting only compactable rounds. A round is a message that
  // contains at least one *eligible* tool_result we haven't cleared yet.
  let compactableRoundCount = 0;
  const indicesToTouch: number[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    const hasEligible = msg.content.some(
      (b) =>
        b.type === "tool_result" &&
        b.tool_use_id != null &&
        compactable.has(idToName.get(b.tool_use_id) ?? "") &&
        typeof b.content === "string" &&
        !b.content.startsWith("[Old tool result cleared"),
    );
    if (!hasEligible) continue;
    compactableRoundCount++;
    if (compactableRoundCount > keepRecentN) {
      indicesToTouch.push(i);
    }
  }

  if (indicesToTouch.length === 0) return messages;

  const touchSet = new Set(indicesToTouch);
  const clearedToolNames = new Set<string>();
  let clearedBlocks = 0;

  const result = messages.map((msg, i) => {
    if (!touchSet.has(i) || !Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((block) => {
        if (block.type !== "tool_result" || !block.tool_use_id) return block;
        const toolName = idToName.get(block.tool_use_id);
        if (!toolName || !compactable.has(toolName)) return block;
        if (typeof block.content !== "string") return block;
        if (block.content.startsWith("[Old tool result cleared")) return block;
        const argsSummary = summarizeToolCallArgs(toolName, idToInput.get(block.tool_use_id));
        const fingerprint = argsSummary
          ? `[Old tool result cleared — ${toolName} ${argsSummary}]`
          : `[Old tool result cleared — ${toolName}]`;
        clearedToolNames.add(toolName);
        clearedBlocks++;
        return { ...block, content: fingerprint };
      }),
    };
  });

  if (clearedBlocks > 0) {
    options.onClear?.({
      clearedRounds: indicesToTouch.length,
      toolNames: [...clearedToolNames].sort(),
    });
  }

  return result;
}

/** Tools whose result is the content of a single file, keyed by path. */
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["Read"]);

export interface DedupeFileReadsResult {
  messages: Message[];
  /** How many stale Read results were cleared. */
  clearedCount: number;
}

/**
 * Dedup complete, successful Reads of the same requested file range. Different
 * pages remain useful together; errors and shortened previews cannot replace
 * the file content from a previous successful read.
 *
 * Distinct from microcompact (which is recency-gated and pressure-gated): a
 * range Read 3 times in the last 3 turns keeps 3 copies under microcompact but
 * only the newest complete successful copy under this pass. The ContextManager
 * calls it as an early tier without an LLM request.
 *
 * Only `Read` is deduped (its result is exactly the file content). Edit/Write
 * results are diffs/confirmations, not full snapshots, so they're left alone.
 */
export function dedupeFileReads(messages: Message[]): DedupeFileReadsResult {
  const idToName = buildToolUseIdToNameMap(messages);
  const idToInput = new Map<string, Record<string, unknown> | undefined>();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id) idToInput.set(block.id, block.input);
    }
  }

  // Read defaults to offset=1, limit=2000 (not the whole file). Match its
  // non-positive fallbacks, but leave malformed/fractional ranges untouched
  // rather than guessing which lines a permissive tool invocation returned.
  const rangeKeyOf = (toolUseId: string): string | undefined => {
    const input = idToInput.get(toolUseId);
    const p = input?.file_path ?? input?.path;
    if (typeof p !== "string" || p.length === 0) return undefined;
    if (
      (input?.offset !== undefined && typeof input.offset !== "number") ||
      (input?.limit !== undefined && typeof input.limit !== "number")
    ) {
      return undefined;
    }
    const offset = Math.max(1, (input?.offset as number) || 1);
    const rawLimit = input?.limit;
    const limit = typeof rawLimit === "number" && rawLimit > 0 ? rawLimit : 2000;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit)) return undefined;
    return JSON.stringify([p, offset, limit]);
  };

  const isCompleteRead = (block: ContentBlock): boolean => {
    if (block.is_error || typeof block.content !== "string") return false;
    const content = block.content;
    return !(
      content.length === 0 ||
      content === "(no output)" ||
      /^(?:Error:|Error reading file:)/.test(content) ||
      content.startsWith("[Old tool result cleared") ||
      content.startsWith("<persisted-output>") ||
      content.startsWith("Output too large (") ||
      /^(?:Image|Binary) file \(not displayed by Read\)\./.test(content) ||
      content.endsWith("\n\n... content truncated") ||
      content.includes("[... tool output truncated ...]") ||
      /\n\n\.\.\. \[\d+ characters truncated\] \.\.\.\n\n/.test(content)
    );
  };

  // Only a complete successful result may supersede an earlier complete
  // result for the exact same range. Keep failed/incomplete observations too.
  const byRange = new Map<string, string[]>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== "tool_result" || !block.tool_use_id) continue;
      if (!FILE_READ_TOOLS.has(idToName.get(block.tool_use_id) ?? "")) continue;
      if (!isCompleteRead(block)) continue;
      const rangeKey = rangeKeyOf(block.tool_use_id);
      if (!rangeKey) continue;
      const list = byRange.get(rangeKey) ?? [];
      list.push(block.tool_use_id);
      byRange.set(rangeKey, list);
    }
  }

  // For each range read more than once, mark all-but-last for clearing.
  const clearIds = new Set<string>();
  for (const reads of byRange.values()) {
    if (reads.length < 2) continue;
    for (let k = 0; k < reads.length - 1; k++) clearIds.add(reads[k]);
  }
  if (clearIds.size === 0) return { messages, clearedCount: 0 };

  let clearedCount = 0;
  const result = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((block) => {
        if (block.type !== "tool_result" || !block.tool_use_id) return block;
        if (!clearIds.has(block.tool_use_id)) return block;
        const argsSummary = summarizeToolCallArgs("Read", idToInput.get(block.tool_use_id));
        clearedCount++;
        return {
          ...block,
          content: `[Old tool result cleared — superseded by a newer Read${argsSummary ? ` of ${argsSummary}` : ""}]`,
        };
      }),
    };
  });

  return { messages: result, clearedCount };
}

/** Build id → true for tool_use blocks that are a browser snapshot observation,
 *  i.e. `browser_observe` with mode "snapshot" (the default when mode omitted).
 *  Only snapshots produce large, supersede-able element lists worth masking. */
function buildSnapshotObserveIdSet(messages: Message[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== "tool_use" || !block.id || block.name !== "browser_observe") continue;
      const mode = (block.input as { mode?: string } | undefined)?.mode;
      if (mode === undefined || mode === "snapshot") ids.add(block.id);
    }
  }
  return ids;
}

const OLD_SNAPSHOT_PLACEHOLDER =
  "[Old browser snapshot collapsed — superseded by a newer browser_observe(snapshot). " +
  "Re-run browser_observe for the current page's elements.]";

/**
 * Observation masking for browser_observe(snapshot) results (the research's
 * highest-leverage browser-token saving: a page snapshot is large and only the
 * LATEST one matters for the next decision; older ones are stale element lists).
 * Keep the most recent snapshot result verbatim; replace every earlier one with
 * a one-line placeholder. Deterministic — no LLM summarization needed.
 *
 * Keyed on the snapshot OBSERVATION (browser_observe with mode snapshot) — read/
 * extract observations and act results are left untouched. Renamed from
 * maskOldBrowserSnapshots when the 9 browser_* tools collapsed into 3.
 */
export function maskOldObservations(messages: Message[]): {
  messages: Message[];
  maskedCount: number;
} {
  const snapshotIds = buildSnapshotObserveIdSet(messages);
  const snapResults: string[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== "tool_result" || !block.tool_use_id) continue;
      if (!snapshotIds.has(block.tool_use_id)) continue;
      if (typeof block.content !== "string") continue;
      if (block.content.startsWith("[Old browser snapshot collapsed")) continue;
      snapResults.push(block.tool_use_id);
    }
  }
  if (snapResults.length < 2) return { messages, maskedCount: 0 };

  // Mask all but the last (newest walked-forward).
  const maskIds = new Set(snapResults.slice(0, -1));
  let maskedCount = 0;
  const result = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((block) => {
        if (block.type !== "tool_result" || !block.tool_use_id) return block;
        if (!maskIds.has(block.tool_use_id)) return block;
        maskedCount++;
        return { ...block, content: OLD_SNAPSHOT_PLACEHOLDER };
      }),
    };
  });
  return { messages: result, maskedCount };
}

/**
 * Apply aggregate per-message tool result budget.
 * When total tool_result content in a single message exceeds maxTotalChars,
 * truncates the largest results first with a notice.
 */
export function applyToolResultBudget(
  messages: Message[],
  maxTotalChars = 100_000,
  maxTotalTokens = Number.POSITIVE_INFINITY,
): Message[] {
  const schemaResultIds = toolSchemaResultIds(messages);
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;

    // Collect tool_result blocks with their sizes
    const resultBlocks: Array<{ index: number; size: number; tokens: number; text: string }> = [];
    let totalSize = 0;
    let totalTokens = 0;

    for (let i = 0; i < msg.content.length; i++) {
      const block = msg.content[i];
      const text = block.type === "tool_result" ? toolResultText(block.content) : undefined;
      if (text !== undefined) {
        const size = text.length;
        const tokens = estimateStringTokens(text);
        if (!schemaResultIds.has(block.tool_use_id ?? "")) {
          resultBlocks.push({ index: i, size, tokens, text });
        }
        totalSize += size;
        totalTokens += tokens;
      }
    }

    if ((totalSize <= maxTotalChars && totalTokens <= maxTotalTokens) || resultBlocks.length === 0)
      return msg;

    // Sort by size descending — truncate largest first
    resultBlocks.sort(
      (a, b) =>
        Math.max(b.size / maxTotalChars, b.tokens / maxTotalTokens) -
        Math.max(a.size / maxTotalChars, a.tokens / maxTotalTokens),
    );

    let remaining = totalSize;
    let remainingTokens = totalTokens;
    const replacements = new Map<number, { text: string; parts?: string[] }>();

    for (const rb of resultBlocks) {
      if (remaining <= maxTotalChars && remainingTokens <= maxTotalTokens) break;
      // Persistence normally handles these first. This is the no-disk/error
      // backstop: keep the tail diagnostic and never suggest repeating a write.
      const replaced = createToolTextReplacement(msg.content[rb.index]!.content, {
        maxChars: 600,
        maxTokens: 200,
      });
      // Only truncate if it actually shrinks the block; otherwise skip it
      // (truncating a barely-oversized block would grow the message).
      if (replaced.text.length >= rb.size) continue;
      replacements.set(rb.index, replaced);
      remaining -= rb.size - replaced.text.length;
      remainingTokens -= rb.tokens - estimateStringTokens(replaced.text);
    }

    if (replacements.size === 0) return msg;

    const newContent = msg.content.map((block, i) => {
      const replaced = replacements.get(i);
      return replaced === undefined
        ? block
        : {
            ...block,
            content: replaceToolResultText(block.content, replaced.text, replaced.parts),
          };
    });

    return { ...msg, content: newContent };
  });
}

/**
 * Truncate a single tool result if it exceeds the character limit.
 * Returns the truncated string with a notice.
 */
export function truncateToolResult(result: string, maxChars = 30_000): string {
  return truncateToolOutput(result, { maxChars });
}

/**
 * Build a structured summarization prompt from messages to be compacted.
 * Produces a 9-section summary preserving key details.
 */
const SUMMARY_SECTION_LIST =
  "1. **Primary Request**: What the user originally asked for\n" +
  "2. **Key Concepts**: Important technical terms, patterns, file paths\n" +
  "3. **Files Referenced**: List of files read/edited with key content\n" +
  "4. **Errors & Fixes**: Any errors encountered and how they were resolved\n" +
  "5. **Actions Taken**: Tools used and their outcomes\n" +
  "6. **User Messages**: All distinct user requests (verbatim if short)\n" +
  "7. **Pending Tasks**: Anything started but not finished\n" +
  "8. **Current State**: Where things stand right now\n" +
  "9. **Next Steps**: What should happen next\n";

export function buildSummarizationPrompt(
  messagesToSummarize: Message[],
  priorSummary?: string,
  options: { maxTextChars?: number; maxInputTokens?: number } = {},
): string {
  let parts: string[] = [];
  const maxTextChars = options.maxTextChars ?? 3_000;

  for (const msg of messagesToSummarize) {
    if (typeof msg.content === "string") {
      parts.push(`[${msg.role}]: ${msg.content.slice(0, maxTextChars)}`);
    } else {
      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          parts.push(`[${msg.role}]: ${block.text.slice(0, 3000)}`);
        } else if (block.type === "tool_use") {
          const args = JSON.stringify(block.input).slice(0, 500);
          parts.push(`[tool_use]: ${block.name}(${args})`);
        } else if (block.type === "tool_result") {
          parts.push(`[tool_result]: ${summaryToolResultText(block.content).slice(0, 1500)}`);
        }
      }
    }
  }
  if (options.maxInputTokens !== undefined) {
    parts = fitSummaryEntries(parts, options.maxInputTokens - promptTokens(priorSummary ?? ""));
  }

  if (priorSummary) {
    return (
      "You are updating an anchored conversation summary. A prior summary is " +
      "shown first, followed by NEW conversation that occurred after that " +
      "summary was produced. Produce an UPDATED summary that:\n" +
      "- Preserves every critical fact from the prior summary (file paths, " +
      "decisions, the user's original intent, errors that were fixed)\n" +
      "- Merges in new facts from the new conversation\n" +
      "- Resolves contradictions in favor of the newer information\n" +
      "- Stays in the same 9-section structure below\n" +
      "- Is factual; preserves file paths, function names, and error " +
      "messages exactly\n\n" +
      SUMMARY_SECTION_LIST +
      "\n=== Prior summary ===\n" +
      priorSummary +
      "\n\n=== New conversation ===\n\n" +
      parts.join("\n")
    );
  }

  return (
    "Summarize the following conversation into these sections. " +
    "Be factual. Preserve file paths, function names, and error messages exactly.\n\n" +
    SUMMARY_SECTION_LIST +
    "\nConversation:\n\n" +
    parts.join("\n")
  );
}

const promptTokens = (text: string): number => estimateTokens([{ role: "user", content: text }]);

/** Bound a summary request: keep how the work began and, mostly, where it stands now. */
function fitSummaryEntries(entries: string[], maxTokens: number): string[] {
  const sizes = entries.map(promptTokens);
  let left = maxTokens - sizes.reduce((total, size) => total + size, 0);
  if (left >= 0) return entries;
  let start = 0;
  for (let used = 0; start < entries.length; start++) {
    used += sizes[start]!;
    if (used > maxTokens / 4) break;
  }
  let end = start;
  while (end < entries.length && left < 0) left += sizes[end++]!;
  return [
    ...entries.slice(0, start),
    `[${end - start} entries left out to fit this request]`,
    ...entries.slice(end),
  ];
}

/** Text of a scalar or structured tool result, with media named rather than dropped. */
function summaryToolResultText(content: ContentBlock["content"]): string {
  if (typeof content === "string") return content;
  return joinToolResultText(
    (content ?? []).map((part) => ({
      ...part,
      type: "text",
      text:
        part.type === "text"
          ? (part.text ?? "")
          : part.type === "image"
            ? `[image ${part.source?.media_type ?? "unknown"}]`
            : `[${part.type}]`,
    })),
    "\n",
  );
}

/** Target size for a portable context package (roughly one background page). */
export const CONTEXT_PACKAGE_TARGET_TOKENS = 1_500;
/** Hard output ceiling; the design allows a 1,500-2,000 token final package. */
export const CONTEXT_PACKAGE_MAX_OUTPUT_TOKENS = 2_000;

export interface SerializedContextPackage {
  /** Complete textual representation. Image bytes are replaced by explicit metadata placeholders. */
  text: string;
  /** False when the selection contains images/placeholders but no facts a text model can summarize. */
  hasSummarizableContent: boolean;
}

function serializeContextPackageBlock(block: ContentBlock): SerializedContextPackage {
  switch (block.type) {
    case "text": {
      const text = block.text ?? "";
      return { text, hasSummarizableContent: text.trim().length > 0 };
    }
    case "reasoning": {
      const text = block.reasoningContent ?? block.text ?? "";
      return {
        text: `[reasoning]: ${text}`,
        hasSummarizableContent: text.trim().length > 0,
      };
    }
    case "tool_use": {
      const args = JSON.stringify(block.input ?? {});
      const name = block.name ?? "unknown_tool";
      return {
        text: `[tool_use id=${block.id ?? "unknown"}]: ${name}(${args})`,
        hasSummarizableContent: name !== "unknown_tool" || args !== "{}",
      };
    }
    case "tool_result": {
      if (typeof block.content === "string") {
        return {
          text: `[tool_result tool_use_id=${block.tool_use_id ?? "unknown"}${block.is_error ? " is_error=true" : ""}]: ${block.content}`,
          hasSummarizableContent: block.content.trim().length > 0,
        };
      }
      const nested = (block.content ?? []).map(serializeContextPackageBlock);
      return {
        text:
          `[tool_result tool_use_id=${block.tool_use_id ?? "unknown"}${block.is_error ? " is_error=true" : ""}]:\n` +
          joinToolResultText(
            (block.content ?? []).map((part, index) => ({
              ...part,
              type: "text",
              text: nested[index]!.text,
            })),
            "\n",
          ),
        hasSummarizableContent: nested.some((item) => item.hasSummarizableContent),
      };
    }
    case "image": {
      const source = block.source;
      const mediaType = source?.media_type ?? "unknown";
      const encoding = source?.type ?? "unknown";
      const encodedChars = source?.data.length ?? 0;
      return {
        text: `[image media_type=${mediaType} encoding=${encoding} encoded_chars=${encodedChars}; binary payload intentionally represented by metadata]`,
        hasSummarizableContent: false,
      };
    }
    default: {
      return {
        text: `[unknown content block]: ${JSON.stringify(block)}`,
        hasSummarizableContent: true,
      };
    }
  }
}

/**
 * Serialize a selected context range without head-only truncation. Text, tool
 * arguments/results, nested structured results, and reasoning are retained in
 * full. Raw image bytes are intentionally not copied into a text prompt; an
 * explicit metadata placeholder makes that conversion visible and bounded.
 */
export function serializeContextPackageMessages(messages: Message[]): SerializedContextPackage {
  const lines: string[] = [];
  let hasSummarizableContent = false;
  for (const message of messages) {
    if (typeof message.content === "string") {
      lines.push(`[${message.role}]: ${message.content}`);
      if (message.content.trim()) hasSummarizableContent = true;
      continue;
    }
    for (const block of message.content) {
      const serialized = serializeContextPackageBlock(block);
      lines.push(`[${message.role}] ${serialized.text}`);
      hasSummarizableContent ||= serialized.hasSummarizableContent;
    }
  }
  return { text: lines.join("\n"), hasSummarizableContent };
}

export function buildContextPackagePromptFromSerialized(
  serializedConversation: string,
  priorSummary?: string,
): string {
  const instruction =
    "Create a portable background context package for a new session. " +
    "Target about 1,500 tokens (never more than 2,000). Preserve the selected " +
    "range's questions, conclusions, failed attempts, files and symbols, commands, " +
    "exact errors, unresolved items, and concrete next steps. Do not imply that work " +
    "outside the supplied range occurred. Be factual and retain explicit image placeholders.\n\n";
  return (
    instruction +
    buildSummarizationPrompt([{ role: "user", content: serializedConversation }], priorSummary, {
      maxTextChars: Number.POSITIVE_INFINITY,
    })
  );
}

/** Whether a context-package request plus its output reserve fits a model window. */
export function contextPackageRequestFits(systemPrompt: string, maxContextTokens: number) {
  return (conversation: string, priorSummary?: string): boolean => {
    const prompt = buildContextPackagePromptFromSerialized(conversation, priorSummary);
    const requestTokens = estimateTokens([
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
    ]);
    return requestTokens + CONTEXT_PACKAGE_MAX_OUTPUT_TOKENS <= maxContextTokens;
  };
}

/**
 * Take the next rolling-merge input from serialized API rounds. Complete rounds
 * are preserved whenever they fit; a single round larger than the window is
 * split losslessly at its largest fitting prefix, leaving the remainder queued.
 */
export function takeContextPackageWindow(
  pending: string[],
  fits: (conversation: string) => boolean,
  maxContextTokens: number,
): string {
  let conversation = "";
  while (pending.length > 0) {
    const next = pending[0]!;
    const candidate = conversation ? `${conversation}\n${next}` : next;
    if (fits(candidate)) {
      conversation = candidate;
      pending.shift();
      continue;
    }
    if (conversation) break;

    let low = 1;
    let high = next.length;
    let fitLength = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(next.slice(0, middle))) {
        fitLength = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (fitLength === 0) {
      throw new Error(
        `Auxiliary model context window (${maxContextTokens}) cannot fit the rolling context package prompt`,
      );
    }
    conversation = next.slice(0, fitLength);
    const remainder = next.slice(fitLength);
    if (remainder) pending[0] = remainder;
    else pending.shift();
    break;
  }
  return conversation;
}

/**
 * Build the session-transfer variant on top of the same structured prompt used
 * by /compact. Keeping this wrapper small makes changes to the canonical nine
 * sections flow into both compaction and context packaging.
 */
export function buildContextPackagePrompt(
  messagesToSummarize: Message[],
  priorSummary?: string,
): string {
  return buildContextPackagePromptFromSerialized(
    serializeContextPackageMessages(messagesToSummarize).text,
    priorSummary,
  );
}

// ─── Anchored summary marker ────────────────────────────────────────
//
// applySummaryCompaction wraps the LLM-generated summary in these tags so the
// next compaction pass can grep it out and ask the LLM to merge-update it
// (rolling summary), instead of re-summarizing from scratch each time. The
// marker also survives session resume: messages persist via the session
// transcript, so a process restart can still recover the latest summary
// without needing a side-channel state file.

const ANCHORED_OPEN = "<anchored-summary>";
const ANCHORED_CLOSE = "</anchored-summary>";

export function isAnchoredSummary(message: Message): boolean {
  return extractAnchoredSummary([message]) !== undefined;
}

export function extractAnchoredSummary(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content) continue;
    const start = content.indexOf(ANCHORED_OPEN);
    if (start < 0) continue;
    const end = content.indexOf(ANCHORED_CLOSE, start + ANCHORED_OPEN.length);
    if (end <= start) continue;
    return content.slice(start + ANCHORED_OPEN.length, end).trim();
  }
  return undefined;
}

/**
 * Build the single anchored-summary message that replaces a compacted span.
 * Emits the same `<anchored-summary>` marker `extractAnchoredSummary` reads, so
 * a later compaction pass can feed it back for a rolling merge-update. The
 * optional referenced-file list points the model at paths it may want to Read
 * back; the transcript path lets it recover exact detail on demand. Shared by
 * applySummaryCompaction (recency-window compaction) and any caller that
 * collapses a specific span into one summary, keeping the marker format
 * identical across both.
 */
export function buildAnchoredSummaryMessage(
  summary: string,
  options: { transcriptPath?: string; referencedFiles?: string[] } = {},
): Message {
  const { transcriptPath, referencedFiles = [] } = options;

  let body =
    `This session is being continued from a previous conversation that ran out of context. ` +
    `The summary below covers the earlier portion of the conversation.\n\n` +
    `${ANCHORED_OPEN}\n${summary}\n${ANCHORED_CLOSE}`;

  if (transcriptPath) {
    body +=
      `\n\nIf you need specific details from before compaction (like exact code snippets, ` +
      `error messages, or content you generated), read the full transcript at: ${transcriptPath}`;
  }

  if (referencedFiles.length > 0) {
    body +=
      `\n\nFiles referenced before compaction (use Read tool if you need their current content):\n` +
      referencedFiles.map((f) => `- ${f}`).join("\n");
  }

  body += `\n\nRecent messages are preserved verbatim below. Continue from where you left off.`;

  return {
    role: "user",
    content: `<system-reminder>${body}</system-reminder>`,
  };
}

/**
 * Apply LLM-generated summary compaction (hybrid mode).
 *
 * Instead of eagerly restoring file contents (wastes tokens), gives the
 * model a summary + the transcript path so it can Read on demand.
 * Also lists recently-referenced files so the model knows what to re-read.
 */
export function applySummaryCompaction(
  messages: Message[],
  summary: string,
  keepRecentN: number,
  transcriptPath?: string,
  keep?: ReadonlyMap<Message, Message>,
): Message[] {
  if (messages.length <= keepRecentN + 2) return messages;

  // Adjust slice point to preserve tool pairs
  let startIndex = messages.length - keepRecentN;
  startIndex = adjustIndexToPreserveAPIInvariants(messages, startIndex);
  if (startIndex <= 1) return messages;

  const first = messages[0];
  const compactedMessages = messages.slice(1, startIndex);
  const recent = messages.slice(startIndex);

  // Extract file paths (not contents) that were referenced before compaction
  const referencedFiles = extractReferencedFilePaths(compactedMessages);

  const summaryMsg = buildAnchoredSummaryMessage(summary, {
    ...(transcriptPath ? { transcriptPath } : {}),
    referencedFiles,
  });

  const requests = compactedMessages.filter(
    (message) => keep?.has(message) && !isAnchoredSummary(message),
  );
  return [first, summaryMsg, ...requests, ...recent];
}

// ─── API Round Grouping & Progressive Recovery ──────────────────────

/**
 * Group messages by API round-trip boundaries.
 * Each group represents one complete assistant response + its tool results.
 */
export function groupMessagesByApiRound(messages: Message[]): Message[][] {
  const groups: Message[][] = [];
  let current: Message[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && current.length > 0) {
      // New assistant message = new API round
      groups.push(current);
      current = [msg];
    } else {
      current.push(msg);
    }
  }

  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Drop the oldest `share` of the API rounds, for progressive prompt-too-long
 * recovery. What precedes the first model reply (instructions, run context) and
 * the last round always stay.
 */
export function dropOldestRounds(
  messages: Message[],
  share: number,
  options: CutOptions = {},
): Message[] {
  const groups = groupMessagesByApiRound(messages);
  const preamble = groups[0]?.[0]?.role === "assistant" ? 0 : 1;
  const dropped = Math.ceil(Math.max(0, groups.length - preamble - 1) * share);
  const start = groups.slice(0, preamble).flat().length;
  const end = start + groups.slice(preamble, preamble + dropped).flat().length;
  return removeSpan(messages, start, adjustIndexToPreserveAPIInvariants(messages, end), options);
}

// ─── Post-Compaction: Lightweight File Path Extraction ──────────────

/**
 * Extract file paths that were referenced (Read/Edit/Write) in compacted
 * messages. Returns paths only — the model uses Read tool on demand.
 */
export function extractReferencedFilePaths(messages: Message[]): string[] {
  const paths = new Set<string>();
  const FILE_TOOLS = new Set(["Read", "Edit", "Write", "Glob", "Grep"]);

  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.name && FILE_TOOLS.has(block.name) && block.input) {
        const input = block.input as Record<string, unknown>;
        const fp = (input.file_path ?? input.path) as string | undefined;
        if (fp) paths.add(fp);
      }
    }
  }

  return [...paths];
}
