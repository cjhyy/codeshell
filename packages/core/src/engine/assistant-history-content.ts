import type { ContentBlock, LLMResponse, Message, ToolCall } from "../types.js";

/** One representation for live and persisted assistant history, including reasoning. */
export function assistantHistoryContent(
  response: Pick<LLMResponse, "text" | "reasoningContent" | "toolCalls" | "openaiResponsesReplay">,
  toolCalls: readonly ToolCall[] = response.toolCalls,
  text = response.text,
): Message["content"] {
  const replay =
    text === response.text &&
    toolCalls.length === response.toolCalls.length &&
    toolCalls.every(
      (call, i) =>
        call.id === response.toolCalls[i]?.id &&
        call.toolName === response.toolCalls[i]?.toolName &&
        !call.invalidArguments,
    )
      ? response.openaiResponsesReplay
      : undefined;
  if (!response.reasoningContent && !replay && toolCalls.length === 0) return text;
  const blocks: ContentBlock[] = [];
  if (replay) blocks.push({ type: "reasoning", openaiResponsesReplay: replay });
  if (response.reasoningContent) {
    blocks.push({ type: "reasoning", reasoningContent: response.reasoningContent });
  }
  if (text) blocks.push({ type: "text", text });
  for (const call of toolCalls) {
    blocks.push({ type: "tool_use", id: call.id, name: call.toolName, input: call.args });
  }
  return blocks;
}
