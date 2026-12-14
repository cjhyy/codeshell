import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { encodeCwd } from "./claude-session-paths.js";

/** One tool call in a history message. `summary` is a lossy one-field preview;
 * `args` is the full tool_use input (e.g. a sub-agent's `prompt`) so a replayed
 * tool card can show the real parameters, not just the whitelisted field.
 * `id` is the transcript's tool_use id, so a live result appended after the
 * snapshot seals the replayed card; `result`/`isError` are present once the
 * transcript holds the matching tool_result (absent = still waiting). */
export interface HistoryTool {
  id?: string;
  name: string;
  summary: string;
  args?: Record<string, unknown>;
  result?: string;
  isError?: boolean;
}

/** Normalized external coding-agent history message. */
export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  tools?: HistoryTool[];
  ts?: number;
}

/** Bound on a tool result in a live tail event. */
const TAIL_TOOL_RESULT_MAX = 4000;
/** Bound for the one kind of result a history snapshot carries as text. */
const HISTORY_TOOL_RESULT_MAX = 1000;
/** Tools whose result the phone shows (the user's answer to a question).
 * Every other history tool only carries completion: its output (Bash, Read,
 * …) is not shown in a replayed card, so it is not shipped in the snapshot. */
const HISTORY_RESULT_TOOLS = new Set(["AskUserQuestion"]);

/** The result text a history snapshot keeps for this tool ("" = done, no body). */
function historyResultText(toolName: string, result: string): string {
  return HISTORY_RESULT_TOOLS.has(toolName) ? result.slice(0, HISTORY_TOOL_RESULT_MAX) : "";
}

/** Seal the newest history tool matching a tool_result. Copy-on-write, so a
 * previously served snapshot array is never mutated. Returns false when the
 * tool is not in `messages` (e.g. already evicted from a bounded ring). */
export function applyHistoryToolResult(
  messages: HistoryMessage[],
  event: Extract<SessionTailEvent, { type: "tool_result" }>,
): boolean {
  if (!event.id) return false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const tools = messages[index].tools;
    const at = tools?.findIndex((tool) => tool.id === event.id) ?? -1;
    if (!tools || at < 0) continue;
    const next = tools.slice();
    next[at] = {
      ...tools[at],
      result: historyResultText(tools[at].name, event.result),
      isError: event.isError,
    };
    messages[index] = { ...messages[index], tools: next };
    return true;
  }
  return false;
}

/** One render-relevant event parsed from an appended external-CLI transcript
 * line. Kept CLI-neutral so the desktop room follower can feed Claude Code and
 * Codex through the same RoomManager push path. */
export type SessionTailEvent =
  | { type: "user"; text: string }
  | { type: "assistant"; text: string }
  | {
      type: "tool";
      id?: string;
      name: string;
      summary: string;
      args?: Record<string, unknown>;
    }
  | { type: "tool_result"; id?: string; result: string; isError: boolean }
  | { type: "turn_end"; reason: string };

const NOISE = ["<local-command-caveat>", "<command-name>"];
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
  return "";
}
const TOOL_SUMMARY_MAX = 120;

/** Claude Code's AskUserQuestion input is `{ questions: [{ question, ... }] }`:
 * preview the first question, with a count when several are asked at once. */
function askUserQuestionSummary(inp: any): string | undefined {
  const questions = Array.isArray(inp?.questions) ? inp.questions : [];
  const first = questions.find(
    (q: any) => typeof q?.question === "string" && q.question.trim(),
  )?.question;
  if (typeof first !== "string") return undefined;
  // Keep the count visible when the caller's 120-char preview cut applies.
  const suffix = questions.length > 1 ? ` (+${questions.length - 1})` : "";
  return first.trim().slice(0, TOOL_SUMMARY_MAX - suffix.length) + suffix;
}
function toolsOf(content: unknown): HistoryTool[] {
  if (!Array.isArray(content)) return [];
  const out: HistoryTool[] = [];
  for (const p of content as any[]) {
    if (p?.type === "tool_use") {
      const inp = p.input ?? {};
      const summary =
        inp.command ??
        inp.file_path ??
        inp.path ??
        inp.url ??
        inp.pattern ??
        inp.query ??
        askUserQuestionSummary(inp) ??
        "";
      const args = inp && typeof inp === "object" && Object.keys(inp).length > 0 ? inp : undefined;
      out.push({
        ...(typeof p.id === "string" ? { id: p.id } : {}),
        name: typeof p.name === "string" ? p.name : "tool",
        summary: String(summary).slice(0, TOOL_SUMMARY_MAX),
        args,
      });
    }
  }
  return out;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) =>
      typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "",
    )
    .join("");
}

function toolResultsOf(content: unknown): Extract<SessionTailEvent, { type: "tool_result" }>[] {
  if (!Array.isArray(content)) return [];
  const out: Extract<SessionTailEvent, { type: "tool_result" }>[] = [];
  for (const part of content) {
    if (part?.type !== "tool_result") continue;
    out.push({
      type: "tool_result",
      id: typeof part.tool_use_id === "string" ? part.tool_use_id : undefined,
      result: toolResultText(part.content).slice(0, TAIL_TOOL_RESULT_MAX),
      isError: Boolean(part.is_error),
    });
  }
  return out;
}

/** Parse a bounded/raw Claude Code transcript snapshot. Exported so a live
 * follower can take its initial snapshot and EOF cursor from the same read,
 * eliminating the snapshot→subscribe race. */
/** Messages [start, end) of the parsed transcript: the newest `limit` before
 * `before` (an index into the full parse; omitted = the end). Parsed indices are
 * stable while the transcript only grows, so `startIndex` pages backwards. */
export function historyWindow(
  all: HistoryMessage[],
  limit: number,
  before?: number,
): { messages: HistoryMessage[]; hasMore: boolean; totalCount: number; startIndex: number } {
  const lim = limit > 0 ? limit : 20;
  const end = before === undefined ? all.length : Math.max(0, Math.min(before, all.length));
  const start = Math.max(0, end - lim);
  return {
    messages: all.slice(start, end),
    hasMore: start > 0,
    totalCount: all.length,
    startIndex: start,
  };
}

export function parseRecentHistory(
  raw: string,
  limit: number,
  before?: number,
): ReturnType<typeof historyWindow> {
  const all: HistoryMessage[] = [];
  const pending = new Map<string, HistoryTool>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    // A valid JSON scalar (e.g. `null`) is not a record; skip it like noise.
    if (!d || typeof d !== "object") continue;
    if (d.type === "user") {
      for (const result of toolResultsOf(d.message?.content)) {
        const tool = result.id ? pending.get(result.id) : undefined;
        if (!tool) continue;
        tool.result = historyResultText(tool.name, result.result);
        tool.isError = result.isError;
        pending.delete(result.id!);
      }
    }
    const message = claudeHistoryMessage(d);
    if (!message) continue;
    for (const tool of message.tools ?? []) if (tool.id) pending.set(tool.id, tool);
    all.push(message);
  }
  return historyWindow(all, limit, before);
}

/** The history message one already-parsed Claude Code record contributes, if
 * any. Tool results are paired by the caller (`applyHistoryToolResult` or the
 * pending map in `parseRecentHistory`), so callers parse each line once. */
export function claudeHistoryMessage(record: unknown): HistoryMessage | undefined {
  const d = record as any;
  if (!d || typeof d !== "object") return undefined;
  // Snapshot and earlier pages use this time to interleave Host-only room rows.
  const timestamp = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
  const time = Number.isFinite(timestamp) ? { ts: timestamp } : {};
  if (d.type === "user") {
    const t = textOf(d.message?.content).trim();
    if (!t || NOISE.some((n) => t.startsWith(n))) return undefined;
    return { role: "user", text: t, ...time };
  }
  if (d.type === "assistant") {
    const t = textOf(d.message?.content).trim();
    const tools = toolsOf(d.message?.content);
    if (!t && tools.length === 0) return undefined;
    return { role: "assistant", text: t, tools: tools.length ? tools : undefined, ...time };
  }
  return undefined;
}

/** Parse one newly-appended Claude Code transcript JSONL line into the compact
 * event vocabulary consumed by the desktop room follower. */
export function parseClaudeTranscriptLine(line: string): SessionTailEvent[] {
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return [];
  }
  return claudeTranscriptEvents(d);
}

/** `parseClaudeTranscriptLine` for a record the caller already parsed. */
export function claudeTranscriptEvents(record: unknown): SessionTailEvent[] {
  const d = record as any;
  if (!d || typeof d !== "object") return [];
  const out: SessionTailEvent[] = [];
  if (d.type === "user") {
    const content = d.message?.content;
    out.push(...toolResultsOf(content));
    const text = textOf(content).trim();
    if (text && !NOISE.some((noise) => text.startsWith(noise))) {
      out.unshift({ type: "user", text });
    }
    return out;
  }
  if (d.type === "assistant" && Array.isArray(d.message?.content)) {
    for (const part of d.message.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text) {
        out.push({ type: "assistant", text: part.text });
      } else if (part?.type === "tool_use") {
        const input =
          part.input && typeof part.input === "object"
            ? (part.input as Record<string, unknown>)
            : undefined;
        out.push({
          type: "tool",
          id: typeof part.id === "string" ? part.id : undefined,
          name: typeof part.name === "string" ? part.name : "tool",
          summary: toolsOf([part])[0]?.summary ?? "",
          args: input,
        });
      }
    }
    if (d.message.stop_reason === "end_turn") {
      out.push({ type: "turn_end", reason: "completed" });
    }
    return out;
  }
  if (d.type === "result") {
    return [
      {
        type: "turn_end",
        reason: typeof d.subtype === "string" ? d.subtype : "completed",
      },
    ];
  }
  return [];
}

/** Read the last `limit` user/assistant messages from a claude session jsonl. */
export function readRecentHistory(
  cwd: string,
  sessionId: string,
  limit: number,
  claudeHome = join(homedir(), ".claude"),
  before?: number,
): ReturnType<typeof historyWindow> {
  const empty = { messages: [], hasMore: false, totalCount: 0, startIndex: 0 };
  const file = join(claudeHome, "projects", encodeCwd(cwd), `${sessionId}.jsonl`);
  if (!existsSync(file)) return empty;
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return empty;
  }
  return parseRecentHistory(raw, limit, before);
}
