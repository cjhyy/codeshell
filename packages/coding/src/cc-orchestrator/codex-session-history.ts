import type { SessionTailEvent } from "./session-history.js";
import { codexUserText } from "./codex-user-text.js";

/** Discovery counts a run of tool calls with the preceding assistant reply. */
export function countCodexMessages(raw: string): number {
  let count = 0;
  let lastAssistant = false;
  for (const line of raw.split("\n")) {
    for (const event of parseCodexTranscriptLine(line)) {
      if (event.type === "tool") {
        if (!lastAssistant) count++;
        lastAssistant = true;
      } else if (event.type === "user" || event.type === "assistant") {
        count++;
        lastAssistant = event.type === "assistant";
      }
    }
  }
  return count;
}

export function parseCodexTranscriptLine(line: string): SessionTailEvent[] {
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return [];
  }
  return codexTranscriptEvents(d);
}

/** `parseCodexTranscriptLine` for a record the caller already parsed. */
function codexTranscriptEvents(record: unknown): SessionTailEvent[] {
  const d = record as any;
  if (d?.type === "event_msg" && d.payload?.type === "task_complete") {
    return [{ type: "turn_end", reason: "completed" }];
  }
  if (d?.type !== "response_item" || !d.payload) return [];
  const p = d.payload;
  if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
    const text = (p.role === "user" ? codexUserText(p.content) : textOf(p.content)).trim();
    if (!text) return [];
    return [{ type: p.role === "user" ? "user" : "assistant", text }];
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    return [
      {
        type: "tool",
        id: typeof p.call_id === "string" ? p.call_id : undefined,
        name: typeof p.name === "string" ? p.name : "tool",
        summary: summaryOf(p),
        args: argsOf(p),
      },
    ];
  }
  if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
    const result =
      typeof p.output === "string"
        ? p.output
        : typeof p.content === "string"
          ? p.content
          : JSON.stringify(p.output ?? p.content ?? "");
    return [
      {
        type: "tool_result",
        id: typeof p.call_id === "string" ? p.call_id : undefined,
        result: result.slice(0, 4000),
        isError: Boolean(p.is_error),
      },
    ];
  }
  return [];
}

/** Join the text of codex content parts (`input_text`/`output_text`). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("");
  return "";
}

/** Build a short summary for a codex tool event from its arguments/input. */
function summaryOf(payload: any): string {
  // function_call carries `arguments` as a JSON string; custom_tool_call carries `input` as a string.
  if (typeof payload.arguments === "string") {
    try {
      const a = JSON.parse(payload.arguments);
      const s = a?.cmd ?? a?.command ?? a?.file_path ?? a?.path ?? a?.workdir ?? "";
      if (s) return String(s).slice(0, 120);
    } catch {
      /* fall through to raw */
    }
    return payload.arguments.slice(0, 120);
  }
  if (typeof payload.input === "string") return payload.input.slice(0, 120);
  return "";
}

/**
 * Build the FULL structured tool args for a codex tool event so a replayed tool
 * card can show the real parameters (not just the lossy one-field summary).
 * `function_call.arguments` is a JSON string → parse it; `custom_tool_call.input`
 * is a raw string → keep it under `{input}`. Returns undefined when neither is
 * present or the JSON is malformed.
 */
function argsOf(payload: any): Record<string, unknown> | undefined {
  if (typeof payload.arguments === "string") {
    try {
      const a = JSON.parse(payload.arguments);
      if (a && typeof a === "object") return a as Record<string, unknown>;
    } catch {
      /* malformed JSON → fall through */
    }
    return { arguments: payload.arguments };
  }
  if (typeof payload.input === "string") return { input: payload.input };
  return undefined;
}
