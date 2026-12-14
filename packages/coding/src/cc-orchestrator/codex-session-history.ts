import { join } from "node:path";
import { findCodexRolloutFile, codexRolloutLines } from "./codex-rollout-file.js";
export { findCodexRolloutFile } from "./codex-rollout-file.js";
import { homedir } from "node:os";
import type { historyWindow, HistoryMessage, SessionTailEvent } from "./session-history.js";
import { codexUserText } from "./codex-user-text.js";

/**
 * Read the last `limit` user/assistant messages from a codex CLI session,
 * returning the SAME shape as the claude-side `readRecentHistory` so the room
 * UI stays CLI-blind.
 *
 * Codex storage differs from claude fundamentally (see `codex-session-discovery`):
 * rollouts live under `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, keyed by
 * DATE not cwd, with the thread id inside the file's `session_meta` first line.
 * So we first locate the rollout file whose `session_meta` matches both
 * `threadId` and `cwd`, then parse its event stream:
 *
 *   - {type:"response_item", payload:{type:"message", role:"user"|"assistant",
 *        content:[{type:"input_text"|"output_text", text}]}}  → message text
 *   - {type:"response_item", payload:{type:"function_call", name, arguments}}   → tool
 *   - {type:"response_item", payload:{type:"custom_tool_call", name, input}}    → tool
 *
 * `developer`-role messages and host-injected plugin/AGENTS/environment user
 * parts are skipped, while real input parts beside them remain visible.
 */
/** Read recent Codex CLI history for the coding host. */
export function readCodexRecentHistory(
  cwd: string,
  threadId: string,
  limit: number,
  codexHome = join(homedir(), ".codex"),
  before?: number,
): ReturnType<typeof historyWindow> {
  const empty = { messages: [] as HistoryMessage[], hasMore: false, totalCount: 0, startIndex: 0 };
  const file = findCodexRolloutFile(codexHome, cwd, threadId);
  if (!file) return empty;
  try {
    return codexHistoryWindow(codexRolloutLines(file, cwd, threadId), limit, before);
  } catch {
    return empty;
  }
}

/** Parse a bounded/raw Codex rollout snapshot. Shared with the desktop tail
 * follower so its initial history and EOF cursor are atomic. */
export function parseCodexRecentHistory(
  raw: string,
  limit: number,
  before?: number,
): ReturnType<typeof historyWindow> {
  return codexHistoryWindow(raw.split("\n"), limit, before);
}

function* codexMessages(lines: Iterable<string>): Generator<HistoryMessage> {
  let last: HistoryMessage | undefined;
  for (const line of lines) {
    if (!line.trim()) continue;
    let d: unknown;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const message = codexHistoryMessage(d);
    if (!message) continue;
    if (message.text) {
      if (last) yield last;
      last = message;
    } else if (last && last.role === "assistant") {
      // Attach the tool to the preceding assistant turn; otherwise start one.
      (last.tools ??= []).push(...message.tools!);
    } else {
      if (last) yield last;
      last = message;
    }
  }

  if (last) yield last;
}

/** The history message one already-parsed Codex rollout record contributes:
 * a text message, or a tool-only assistant message the caller merges into a
 * preceding assistant turn (as `parseCodexRecentHistory` does). */
export function codexHistoryMessage(record: unknown): HistoryMessage | undefined {
  const d = record as any;
  if (d?.type !== "response_item") return undefined;
  const p = d.payload;
  if (!p) return undefined;
  const timestamp = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
  const time = Number.isFinite(timestamp) ? { ts: timestamp } : {};
  if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
    const t = (p.role === "user" ? codexUserText(p.content) : textOf(p.content)).trim();
    return t ? { role: p.role, text: t, ...time } : undefined;
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    const tool = {
      name: typeof p.name === "string" ? p.name : "tool",
      summary: summaryOf(p),
      args: argsOf(p),
    };
    return { role: "assistant", text: "", tools: [tool], ...time };
  }
  return undefined;
}

function codexHistoryWindow(
  lines: Iterable<string>,
  limit: number,
  before?: number,
): ReturnType<typeof historyWindow> {
  const size = limit > 0 ? limit : 20;
  const capacity = Math.ceil(size);
  const available = Math.trunc(before ?? Infinity);
  const retained: HistoryMessage[] = [];
  let totalCount = 0;
  let offset = 0;
  for (const message of codexMessages(lines)) {
    if (totalCount++ < available) {
      retained.push(message);
      // Remove old messages in batches instead of moving a full page on every line.
      if (retained.length > 2 * capacity) {
        offset += retained.splice(0, retained.length - capacity).length;
      }
    }
  }
  const end = before === undefined ? totalCount : Math.max(0, Math.min(before, totalCount));
  const startIndex = Math.max(0, end - size);
  return {
    messages: retained.slice(Math.trunc(startIndex) - offset),
    hasMore: startIndex > 0,
    totalCount,
    startIndex,
  };
}

/** Parse one newly-appended Codex rollout JSONL line. `response_item` is the
 * authoritative rendered stream; parallel `event_msg.agent_message` records
 * are deliberately ignored to avoid duplicate assistant bubbles. */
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
export function codexTranscriptEvents(record: unknown): SessionTailEvent[] {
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
