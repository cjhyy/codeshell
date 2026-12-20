/** Display selections shared by the live fold and verified history range reads. */
import type { SessionItem } from "../../protocol/session-v3-items.js";
import type { ToolResult } from "../../types.js";
import { itemHistoryAttachments } from "../history-attachments.js";
import { boundedText, serializeArguments } from "./apply.js";
import type { FoldEvent } from "./events.js";
import { repeatsImage, selectToolImage } from "./tool-images.js";
import type { LargeText } from "./types.js";

type Of<T extends FoldEvent["type"]> = Extract<FoldEvent, { type: T }>;

function userText(event: Of<"session_user_message"> | Of<"steer_injected">): string {
  if (event.text) return event.text;
  const shown = event.transcriptMessage;
  if (!shown) return "";
  if (typeof shown.displayText === "string") return shown.displayText;
  if (typeof shown.content === "string") return shown.content;
  return shown.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function userMessageText(
  event: Of<"session_user_message"> | Of<"steer_injected">,
  history = itemHistoryAttachments(event.historyAttachments),
): string {
  return history?.text ?? (event.historyAttachments === undefined ? userText(event) : "");
}

/** Only trailing text after the last tool belongs to an aggregate message.
 * Undefined closes the segment without settling it. */
export function assistantBody(
  content: Of<"assistant_message">["message"]["content"],
): string | undefined {
  if (typeof content === "string") return content;
  const boundary = content.map((block) => block.type).lastIndexOf("tool_use");
  const text = content
    .slice(boundary + 1)
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("");
  return boundary >= 0 && !text ? undefined : text;
}

// The original (unfiltered) block index belongs to this particular field
// object. No public item, op, fold checkpoint or archive gains a property.
const blocks = new WeakMap<LargeText, number>();
export function assistantText(text: string, block?: number): LargeText {
  const value = boundedText(text);
  if (value.truncated && block !== undefined) blocks.set(value, block);
  return value;
}

export function historyBlockIndex(value: LargeText): number | undefined {
  return blocks.get(value);
}

export function displayedResult(result: ToolResult) {
  const withheld = result.withheld === true || result.sensitive === true;
  const shown =
    result.displayResult ?? result.transcriptResult ?? (withheld ? undefined : result.result);
  const error = withheld ? undefined : result.error;
  function display(text: string | undefined) {
    if (
      text &&
      Array.isArray(result.contentBlocks) &&
      result.contentBlocks.some((block) => repeatsImage(text, block))
    )
      return;
    return text;
  }
  return { withheld, shown: display(shown), error: display(error) };
}

/** Ownership has already been decided by the applied operation. Select only
 * the requested display field of its event, never a model payload or file. */
export function historyDetailField(
  event: FoldEvent,
  item: SessionItem,
  field:
    | "text"
    | "args"
    | "command"
    | "image"
    | "imagePage"
    | "result"
    | "error"
    | "action"
    | "diff"
    | "objective"
    | "gaps"
    | "openQuestion"
    | "waitingForUser"
    | "transferSummary"
    | "answer",
  block?: number,
  path?: string,
) {
  switch (event.type) {
    case "goal_set":
    case "goal_updated":
    case "goal_progress": {
      if (
        item.type !== "goal" ||
        item.goalId !== event.goalId ||
        item.source.agentId !== ("agentId" in event ? event.agentId : undefined) ||
        (item.revision !== undefined && item.revision !== event.revision)
      )
        return;
      if (event.type === "goal_progress") {
        if (
          item.event !== "progress" ||
          item.round !== event.round ||
          item.progress !== event.status
        )
          return;
        if (field === "gaps" || field === "openQuestion" || field === "waitingForUser")
          return event[field];
        return;
      }
      if (field === "objective" && item.event === (event.type === "goal_set" ? "set" : "updated"))
        return event.objective;
      return;
    }
    case "context_transfer":
      if (
        field === "transferSummary" &&
        item.type === "contextCompaction" &&
        item.boundary === "transfer" &&
        item.sourceSessionId === event.sourceSessionId &&
        item.sourceEventCount === event.sourceEventCount
      )
        return event.summary;
      return;
    case "session_user_message":
    case "steer_injected":
      // One frame can write the user text and answer a question from a different turn.
      if (
        field === "answer" &&
        item.type === "question" &&
        item.asynchronous &&
        item.outcome === "answered" &&
        event.asyncAnswer &&
        item.requestId === event.asyncAnswer.requestId &&
        item.answeredBy &&
        (!event.clientMessageId || item.answeredBy === event.clientMessageId)
      )
        return event.asyncAnswer.answer;
      return field === "text" ? userMessageText(event) : undefined;
    case "assistant_message": {
      if (field !== "text") return;
      const { content } = event.message;
      if (block === undefined) return assistantBody(content);
      const part = Array.isArray(content) ? content[block] : undefined;
      return part?.type === "text" ? part.text : undefined;
    }
    case "turn_complete":
      return field === "text" ? event.text : undefined;
    case "error":
      return field === "text" ? event.error : undefined;
    case "memory_recalled":
      return field === "text" ? event.name : undefined;
    case "approval_requested":
      return field === "action" ? event.action : undefined;
    case "tool_use_start":
    case "tool_use_args_delta": {
      if (event.type === "tool_use_start" && event.toolCall.uiVisibility === "hidden") return;
      const args = event.type === "tool_use_start" ? event.toolCall.args : event.args;
      if (field === "args") return serializeArguments(args);
      return field === "command" && typeof args.command === "string" ? args.command : undefined;
    }
    case "tool_result": {
      if (event.result.uiVisibility === "hidden") return;
      const { withheld, shown, error } = displayedResult(event.result);
      if (withheld) return;
      if (field === "image" || field === "imagePage") {
        if (
          !("images" in item) ||
          item.withheld ||
          block === undefined ||
          item.toolCallId !== event.result.id ||
          item.source.agentId !== event.agentId ||
          (!event.agentId && event.runId !== undefined && event.runId !== item.turnId)
        )
          return;
        if (!item.images || !item.imageCount) return;
        return selectToolImage(
          event.result,
          item.images,
          item.imageCount,
          block,
          field === "imagePage",
        );
      }
      if (
        field === "answer" &&
        item.type === "question" &&
        !item.asynchronous &&
        item.outcome === "answered" &&
        item.toolCallId === event.result.id &&
        item.source.agentId === event.agentId &&
        event.result.question?.status === "answered"
      )
        return event.result.question.answer;
      if (field === "diff") {
        if (
          !path ||
          item.type !== "fileChange" ||
          item.scope !== "tool" ||
          item.toolCallId !== event.result.id ||
          item.source.agentId !== event.agentId
        )
          return;
        // The unique original record by path, as for a turn's capture below.
        let selected: NonNullable<typeof event.result.fileChanges>[number] | undefined;
        for (const entry of event.result.fileChanges ?? []) {
          if (entry?.path !== path) continue;
          if (selected) return;
          selected = entry;
        }
        return selected?.diff;
      }
      return field === "result" ? shown : field === "error" ? error : undefined;
    }
    case "agent_end":
      return field === "result" ? event.text : field === "error" ? event.error : undefined;
    case "background_agent_completed":
      if (field === "command") return event.command;
      return field === "result" ? event.finalText : field === "error" ? event.error : undefined;
    case "turn_diff": {
      if (
        field !== "diff" ||
        !path ||
        item.type !== "fileChange" ||
        event.turnId !== item.turnId ||
        event.agentId !== undefined
      )
        return;
      // Look up the unique original record, not a position in the filtered
      // display array. Equal previews do not establish file identity.
      let selected: (typeof event.files)[number] | undefined;
      for (const entry of event.files) {
        if (entry?.path !== path) continue;
        if (selected) return;
        selected = entry;
      }
      return selected?.diff;
    }
  }
}
