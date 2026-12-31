import type { ContentBlock, ToolCall, TranscriptEvent } from "../types.js";

export function prepareSelectedToolHistory(
  events: TranscriptEvent[],
  options: { includeToolHistory?: boolean; normalizeExternalToolOrder?: boolean },
): TranscriptEvent[] {
  if (options.includeToolHistory === false) return events.flatMap(withoutToolHistory);
  const replay = options.normalizeExternalToolOrder ? normalizeExternalToolRounds(events) : events;
  if (!replay) throw new Error("Context range contains an incomplete or mismatched tool round");
  validateSelectedToolPairs(replay);
  return replay;
}

/**
 * External runtimes persist tool events as they arrive, including results
 * that arrive after a later assistant message. Core replay needs the entire
 * result batch immediately after its assistant message. Move the matching
 * tool events in the child only, within the same conversation turn.
 */
export function normalizeExternalToolRounds(
  events: readonly TranscriptEvent[],
): TranscriptEvent[] | undefined {
  const batches = new Map<TranscriptEvent, string[]>();
  const uses = new Map<string, TranscriptEvent>();
  const results = new Map<string, TranscriptEvent>();
  const pending = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_use" || event.type === "tool_result") {
      const id = event.data.toolCallId;
      if (typeof id !== "string" || !id) return undefined;
      if (event.type === "tool_use") {
        if (uses.has(id)) return undefined;
        uses.set(id, event);
      } else {
        if (!uses.has(id) || !pending.delete(id)) return undefined;
        results.set(id, event);
      }
    } else if (event.type === "message" && event.data.role === "assistant") {
      const content = event.data.content;
      if (!Array.isArray(content)) continue;
      const ids: string[] = [];
      for (const block of content as ContentBlock[]) {
        if (block.type !== "tool_use") continue;
        if (
          typeof block.id !== "string" ||
          !block.id ||
          pending.has(block.id) ||
          results.has(block.id)
        )
          return undefined;
        ids.push(block.id);
        pending.add(block.id);
      }
      if (ids.length > 0) batches.set(event, ids);
    } else if (
      (pending.size > 0 || uses.size !== results.size) &&
      (event.type === "message" ||
        event.type === "turn_boundary" ||
        event.type === "summary" ||
        event.type === "context_transfer" ||
        event.type === "context_checkpoint" ||
        event.type === "range_archive")
    ) {
      return undefined;
    }
  }
  if (pending.size > 0 || uses.size !== results.size) return undefined;

  const normalized: TranscriptEvent[] = [];
  for (const event of events) {
    if (event.type === "tool_use" || event.type === "tool_result") continue;
    normalized.push(event);
    const ids = batches.get(event);
    if (!ids) continue;
    for (const id of ids) normalized.push(uses.get(id)!, results.get(id)!);
  }
  return normalized;
}

function withoutToolHistory(event: TranscriptEvent): TranscriptEvent[] {
  if (event.type === "tool_use" || event.type === "tool_result") return [];
  if (event.type !== "message") return [event];
  if (event.data.role === "tool") return [];
  const content = event.data.content;
  if (!Array.isArray(content)) return [event];
  const blocks = (content as ContentBlock[]).filter(
    (block) => block.type !== "tool_use" && block.type !== "tool_result",
  );
  if (blocks.length === content.length) return [event];
  return blocks.length > 0 ? [{ ...event, data: { ...event.data, content: blocks } }] : [];
}

function validateSelectedToolPairs(events: readonly TranscriptEvent[]): void {
  const providerUses: string[] = [];
  const metadataUses: string[] = [];
  const results: string[] = [];

  for (const event of events) {
    if (event.type === "message") {
      const content = event.data.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as ContentBlock[]) {
        if (block.type === "tool_use" && typeof block.id === "string") providerUses.push(block.id);
      }
    } else if (event.type === "tool_use") {
      if (typeof event.data.toolCallId === "string") metadataUses.push(event.data.toolCallId);
    } else if (event.type === "tool_result") {
      if (typeof event.data.toolCallId === "string") results.push(event.data.toolCallId);
    }
  }

  if (new Set(providerUses).size !== providerUses.length) {
    throw new Error("Context range contains duplicate provider tool metadata");
  }
  if (new Set(metadataUses).size !== metadataUses.length) {
    throw new Error("Context range contains duplicate tool metadata");
  }
  if (new Set(results).size !== results.length) {
    throw new Error("Context range contains duplicate tool results");
  }
  if (
    providerUses.length !== metadataUses.length ||
    providerUses.some((id, index) => metadataUses[index] !== id)
  ) {
    throw new Error("Context range has orphaned or mismatched tool metadata");
  }

  const pending = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_use") {
      const id = event.data.toolCallId;
      if (typeof id === "string") pending.add(id);
    } else if (event.type === "tool_result") {
      const id = event.data.toolCallId;
      if (typeof id !== "string" || !pending.delete(id)) {
        throw new Error("Context range contains an orphaned or out-of-order tool result");
      }
    }
  }
  if (pending.size > 0) throw new Error("Context range ends with an unfinished tool round");
}

const INTERRUPTED_TOOL_RESULT_ERROR = "[Tool result missing due to interrupted session]";

export function isSyntheticInterruptedToolResult(event: TranscriptEvent): boolean {
  return (
    event.type === "tool_result" &&
    (event.data.interrupted === true ||
      (event.data.toolName === "unknown" && event.data.error === INTERRUPTED_TOOL_RESULT_ERROR))
  );
}

export function toolResultContentBlock(event: TranscriptEvent): ContentBlock {
  const { toolCallId, result, error, contentBlocks } = event.data as {
    toolCallId: string;
    result?: string;
    error?: string;
    contentBlocks?: ContentBlock[];
  };
  return {
    type: "tool_result",
    tool_use_id: toolCallId,
    content: error
      ? `Error: ${error}`
      : Array.isArray(contentBlocks) && contentBlocks.length > 0
        ? structuredClone(contentBlocks)
        : (result ?? "(no output)"),
    // As the live block (toolResultToBlock): a replayed request must match it.
    ...(error ? { is_error: true } : {}),
  };
}

/**
 * Choose at most one result for every declared tool call. A real late result
 * wins over the legacy synthetic "interrupted" placeholder that an older
 * reader could persist while the tool was merely waiting for approval.
 */
export function preferredToolResults(
  events: readonly TranscriptEvent[],
) {
  // A provider may reuse an id. A new proposal or dispatch ends the previous
  // group, including any synthetic result or checkpoint block it contained.
  const open = new Map<
    string,
    { dispatch?: TranscriptEvent; embedded?: ContentBlock; result?: TranscriptEvent }
  >();
  const selected = new Set<TranscriptEvent>();
  const byDispatch = new Map<TranscriptEvent, TranscriptEvent>();
  const replacements = new Map<ContentBlock, TranscriptEvent>();
  const merged = new Set<TranscriptEvent>();
  for (const event of events) {
    if (event.type === "message" && Array.isArray(event.data.content)) {
      for (const block of event.data.content as ContentBlock[]) {
        if (
          block.type === "tool_use" &&
          event.data.role === "assistant" &&
          typeof block.id === "string"
        ) {
          // External recorders emit the dispatch before the assistant block.
          const group = open.get(block.id);
          if (!group?.dispatch || group.result || group.embedded) open.set(block.id, {});
        }
        if (block.type === "tool_result" && block.tool_use_id) {
          const group = open.get(block.tool_use_id);
          if (group) group.embedded = block;
        }
      }
      continue;
    }
    if (event.type !== "tool_use" && event.type !== "tool_result") continue;
    const id = event.data.toolCallId;
    if (typeof id !== "string") continue;
    if (event.type === "tool_use") {
      open.set(id, { dispatch: event });
      continue;
    }
    const group = open.get(id);
    if (!group) continue;
    if (group.embedded) {
      merged.add(event);
      if (!isSyntheticInterruptedToolResult(event)) replacements.set(group.embedded, event);
      continue;
    }
    if (group.result) {
      if (
        isSyntheticInterruptedToolResult(event) &&
        !isSyntheticInterruptedToolResult(group.result)
      )
        continue;
      selected.delete(group.result);
    }
    selected.add(event);
    group.result = event;
    if (group.dispatch) byDispatch.set(group.dispatch, event);
  }
  return { selected, byDispatch, replacements, merged };
}

/** Only a dispatch record indicates a possible side effect. An assistant
 * proposal alone (e.g. over the per-turn cap) never triggers reapproval. */
export function unresolvedToolUses(events: readonly TranscriptEvent[]): ToolCall[] {
  const results = preferredToolResults(events);
  const pending: ToolCall[] = [];
  let externalRun = false;
  for (const event of events) {
    if (event.type === "message" && event.data.role === "user") {
      if (event.data.externalRuntimeSubmission) externalRun = true;
      else if (!event.data.injected) externalRun = false;
    }
    if (event.type === "external_run_result" || event.type === "run_result") externalRun = false;
    if (event.type !== "tool_use") continue;
    const { toolCallId, toolName, args } = event.data;
    if (
      typeof toolCallId !== "string" ||
      typeof toolName !== "string" ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      continue;
    const result = results.byDispatch.get(event);
    // Older external recorders had no explicit interruption marker. Match only
    // their empty placeholder within the originating run, never a native error.
    const legacyMissing =
      externalRun &&
      result?.data.toolName === toolName &&
      result.data.result === undefined &&
      result.data.contentBlocks === undefined &&
      result.data.error === "External runtime turn ended before this tool returned a result.";
    if (!result || legacyMissing || isSyntheticInterruptedToolResult(result)) {
      pending.push({ id: toolCallId, toolName, args: args as ToolCall["args"] });
    }
  }
  return pending;
}
