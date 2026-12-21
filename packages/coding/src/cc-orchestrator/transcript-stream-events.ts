import { claudeCodeToolPresentation, type StreamEvent } from "@cjhyy/code-shell-core/extension";
import {
  externalItemSource,
  visiblePresentation,
} from "../external-runtimes/shared/item-source.js";
import { codexUserText } from "./codex-user-text.js";

const NOISE = ["<local-command-caveat>", "<command-name>"];
const MAX_TRACKED = 1024;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}

function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value!);
}

/**
 * Lifts records of an observed CLI's own transcript (Claude Code's session
 * JSONL, Codex's rollout) into the same stream events its driver produces,
 * identified by the CLI's own ids: a Claude message id with its original
 * content-block index, a `tool_use` / `call_id`, a record uuid for a prompt.
 * A user prompt is a `session_user_message`; the end of a turn is a
 * `turn_complete`. One instance follows one file in order.
 */
export class TranscriptStreamEvents {
  /** Blocks already seen per Claude message: Claude writes one block per record. */
  private readonly blocks = new Map<string, number>();
  private readonly tools = new Map<string, string>();

  constructor(private readonly kind: "claude-code" | "codex") {}

  events(value: unknown): StreamEvent[] {
    return this.kind === "codex" ? this.codex(value) : this.claude(value);
  }

  private claude(value: unknown): StreamEvent[] {
    const d = record(value);
    const message = record(d?.message);
    if (!d || !message) return [];
    if (d.type === "user") return this.claudeUser(d, message.content);
    if (d.type !== "assistant" || !Array.isArray(message.content)) return [];
    // Without an API message id, a complete record is identified by its uuid.
    const id = str(message.id) ?? str(d.uuid);
    const first = id === undefined ? 0 : (this.blocks.get(id) ?? 0);
    if (id !== undefined) remember(this.blocks, id, first + message.content.length);
    const out: StreamEvent[] = [];
    for (const [offset, raw] of message.content.entries()) {
      const block = record(raw);
      const source = id === undefined ? {} : { itemSource: externalItemSource(id, first + offset) };
      if (block?.type === "text" && typeof block.text === "string" && block.text) {
        out.push({ type: "text_delta", text: block.text, ...source });
      } else if (
        block?.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking
      ) {
        out.push({ type: "thinking_delta", text: block.thinking, ...source });
      } else if (block?.type === "tool_use") {
        const toolId = str(block.id);
        const name = str(block.name);
        if (!toolId || !name) continue;
        remember(this.tools, toolId, name);
        out.push({
          type: "tool_use_start",
          toolCall: {
            id: toolId,
            toolName: name,
            args: record(block.input) ?? {},
            presentation: visiblePresentation(claudeCodeToolPresentation(name)),
          },
          itemSource: externalItemSource(toolId),
        });
      }
    }
    if (message.stop_reason === "end_turn")
      out.push({ type: "turn_complete", reason: "completed" });
    return out;
  }

  private claudeUser(d: Record<string, any>, content: unknown): StreamEvent[] {
    const out: StreamEvent[] = [];
    if (Array.isArray(content))
      for (const raw of content) {
        const block = record(raw);
        const id = str(block?.tool_use_id);
        if (block?.type !== "tool_result" || !id) continue;
        const toolName = this.tools.get(id) ?? "unknown";
        const text =
          typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content
                  .map((part: unknown) => record(part)?.text)
                  .filter((part: unknown): part is string => typeof part === "string" && !!part)
                  .join("\n")
              : undefined;
        out.push({
          type: "tool_result",
          result: {
            id,
            toolName,
            presentation: visiblePresentation(claudeCodeToolPresentation(toolName)),
            ...(text !== undefined ? { result: text } : {}),
            ...(block.is_error === true ? { isError: true } : {}),
          },
          itemSource: externalItemSource(id),
        });
      }
    const text = textOf(content).trim();
    if (text && !NOISE.some((noise) => text.startsWith(noise))) {
      const id = str(d.uuid);
      out.unshift({
        type: "session_user_message",
        text,
        ...(id ? { itemSource: externalItemSource(id) } : {}),
      });
    }
    return out;
  }

  private codex(value: unknown): StreamEvent[] {
    const d = record(value);
    const p = record(d?.payload);
    if (!d || !p) return [];
    if (d.type === "event_msg")
      return p.type === "task_complete" ? [{ type: "turn_complete", reason: "completed" }] : [];
    if (d.type !== "response_item") return [];
    const own = str(p.id);
    const source = own ? { itemSource: externalItemSource(own) } : {};
    if (p.type === "message" && p.role === "user") {
      const text = codexUserText(p.content).trim();
      return text ? [{ type: "session_user_message", text, ...source }] : [];
    }
    if (p.type === "message" && p.role === "assistant") {
      const text = textOf(p.content).trim();
      return text ? [{ type: "text_delta", text, ...source }] : [];
    }
    const callId = str(p.call_id);
    if (!callId) return [];
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const name = str(p.name) ?? "tool";
      remember(this.tools, callId, name);
      return [
        {
          type: "tool_use_start",
          toolCall: { id: callId, toolName: name, args: codexArgs(p) },
          itemSource: externalItemSource(callId),
        },
      ];
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const output = p.output ?? p.content;
      const result =
        typeof output === "string"
          ? output
          : typeof output?.content === "string"
            ? output.content
            : JSON.stringify(output ?? "");
      return [
        {
          type: "tool_result",
          result: {
            id: callId,
            toolName: this.tools.get(callId) ?? "tool",
            result,
            ...(p.is_error === true || output?.success === false ? { isError: true } : {}),
          },
          itemSource: externalItemSource(callId),
        },
      ];
    }
    return [];
  }
}

function codexArgs(p: Record<string, any>): Record<string, unknown> {
  if (typeof p.arguments === "string") {
    try {
      return record(JSON.parse(p.arguments)) ?? { arguments: p.arguments };
    } catch {
      return { arguments: p.arguments };
    }
  }
  return typeof p.input === "string" ? { input: p.input } : {};
}
