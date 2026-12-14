import type OpenAI from "openai";
import type {
  Response,
  ResponseInput,
  ResponseInputContent,
} from "openai/resources/responses/responses";
import { LLMError } from "../../exceptions.js";
import type { LLMResponse, OpenAIResponsesReplay, TokenUsage, ToolCall } from "../../types.js";

export function responsesInput(
  messages: OpenAI.ChatCompletionMessageParam[],
  replay?: WeakMap<OpenAI.ChatCompletionMessageParam, OpenAIResponsesReplay>,
  connection?: string,
): ResponseInput {
  const input: ResponseInput = [];
  for (const message of messages) {
    const state = replay?.get(message);
    const restored =
      message.role === "assistant" && state?.connection === connection
        ? replayItems(message, state)
        : undefined;
    if (restored) {
      input.push(...restored);
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output:
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => part.text).join("\n"),
      });
      continue;
    }
    if (message.role === "function") continue;
    const { role, content } = message;
    if (typeof content === "string" && content) input.push({ role, content });
    if (Array.isArray(content)) {
      const parts: ResponseInputContent[] = [];
      for (const part of content) {
        if (part.type === "text") parts.push({ type: "input_text", text: part.text });
        if (part.type === "image_url") {
          parts.push({
            type: "input_image",
            image_url: part.image_url.url,
            detail: part.image_url.detail ?? "auto",
          });
        }
        if (part.type === "refusal" && part.refusal)
          parts.push({ type: "input_text", text: part.refusal });
      }
      if (parts.length) input.push({ role, content: parts });
    }
    if (message.role === "assistant") {
      for (const tool of message.tool_calls ?? []) {
        if ("function" in tool) {
          input.push({
            type: "function_call",
            call_id: tool.id,
            name: tool.function.name,
            arguments: tool.function.arguments,
          });
        }
      }
    }
  }
  return input;
}

function replayItems(
  message: OpenAI.ChatCompletionAssistantMessageParam,
  state: OpenAIResponsesReplay | undefined,
): ResponseInput | undefined {
  if (
    state?.version !== 1 ||
    !Array.isArray(state.items) ||
    state.items.length > 128 ||
    JSON.stringify(state).length > 65_536
  )
    return undefined;
  const out: ResponseInput = [];
  const calls = message.tool_calls ?? [];
  const text: string[] = [];
  let index = 0;
  for (const item of state.items) {
    if (item?.kind === "message" && typeof item.text === "string") {
      out.push({ role: "assistant", content: item.text });
      text.push(item.text);
    } else if (item?.kind === "call" && typeof item.arguments === "string") {
      const call = calls[index++];
      if (!call || !("function" in call) || call.id !== item.id || call.function.name !== item.name)
        return undefined;
      try {
        if (
          JSON.stringify(JSON.parse(item.arguments)) !==
          JSON.stringify(JSON.parse(call.function.arguments))
        )
          return undefined;
      } catch {
        return undefined;
      }
      out.push({
        type: "function_call",
        call_id: item.id,
        name: item.name,
        arguments: item.arguments,
      });
    } else if (
      item?.kind === "reasoning" &&
      typeof item.id === "string" &&
      typeof item.encrypted === "string" &&
      item.encrypted
    ) {
      out.push({ type: "reasoning", id: item.id, summary: [], encrypted_content: item.encrypted });
    } else {
      return undefined;
    }
  }
  return index === calls.length && text.join("") === (message.content ?? "") ? out : undefined;
}

export function responsesUsage(response: Response): TokenUsage {
  const usage = response.usage;
  return {
    promptTokens: usage?.input_tokens ?? 0,
    completionTokens: usage?.output_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? 0,
    ...(typeof usage?.input_tokens_details?.cached_tokens === "number"
      ? { cacheReadTokens: usage.input_tokens_details.cached_tokens }
      : {}),
  };
}

/** Use the terminal item list for execution, so partial deltas never start a tool. */
export function responsesResult(
  response: Response,
  usage: TokenUsage,
  connection: string,
): LLMResponse {
  if (response.status !== "completed" && response.status !== "incomplete") {
    throw new LLMError("OpenAI Responses did not complete successfully", "openai");
  }
  if (
    response.status === "incomplete" &&
    response.incomplete_details?.reason !== "max_output_tokens" &&
    response.incomplete_details?.reason !== "content_filter"
  )
    throw new LLMError("Unknown incomplete Responses result", "openai");
  if (
    response.output.some(
      (item) => item.type === "message" && item.content.some((part) => part.type === "refusal"),
    )
  ) {
    const text = response.output
      .flatMap((item) =>
        item.type === "message"
          ? item.content.map((part) => (part.type === "refusal" ? part.refusal : part.text))
          : [],
      )
      .join("");
    return { text, toolCalls: [], usage, stopReason: "refusal" };
  }
  const toolCalls: ToolCall[] = [];
  const text: string[] = [];
  const items: OpenAIResponsesReplay["items"] = [];
  const seen = new Set<string>();
  for (const item of response.output) {
    if (item.type === "message") {
      const value = item.content
        .map((content) => (content.type === "output_text" ? content.text : content.refusal))
        .join("");
      text.push(value);
      if (value) items.push({ kind: "message", text: value });
    }
    if (item.type === "reasoning" && item.encrypted_content) {
      items.push({ kind: "reasoning", id: item.id, encrypted: item.encrypted_content });
    }
    if (item.type !== "function_call" || response.status !== "completed") continue;
    if (!item.call_id || !item.name || (item.status !== undefined && item.status !== "completed")) {
      throw new LLMError("Incomplete function call in OpenAI Responses", "openai");
    }
    if (seen.has(item.call_id))
      throw new LLMError("Duplicate function call ID in OpenAI Responses", "openai");
    seen.add(item.call_id);
    items.push({ kind: "call", id: item.call_id, name: item.name, arguments: item.arguments });
    let args: Record<string, unknown> = {};
    let invalidArguments: true | undefined;
    try {
      const value: unknown = JSON.parse(item.arguments);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      args = value as Record<string, unknown>;
    } catch {
      invalidArguments = true;
    }
    toolCalls.push({ id: item.call_id, toolName: item.name, args, invalidArguments });
  }
  const state = { version: 1 as const, connection, items };
  const replay =
    response.status === "completed" &&
    items.length <= 128 &&
    JSON.stringify(state).length <= 65_536 &&
    !toolCalls.some(({ invalidArguments }) => invalidArguments);
  return {
    text: text.join(""),
    ...(replay && items.length ? { openaiResponsesReplay: state } : {}),
    toolCalls,
    usage,
    stopReason:
      response.status === "incomplete"
        ? response.incomplete_details?.reason === "max_output_tokens"
          ? "length"
          : "content_filter"
        : toolCalls.length
          ? "tool_calls"
          : "stop",
  };
}
