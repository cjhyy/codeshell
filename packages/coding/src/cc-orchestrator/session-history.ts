/** Bound on a tool result in a live tail event. */
const TAIL_TOOL_RESULT_MAX = 4000;
/** Compact events for CLI discovery and desktop activity digests. */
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
function toolSummary(input: Record<string, unknown>): string {
  const summary =
    input.command ??
    input.file_path ??
    input.path ??
    input.url ??
    input.pattern ??
    input.query ??
    askUserQuestionSummary(input) ??
    "";
  return String(summary).slice(0, TOOL_SUMMARY_MAX);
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

export function countClaudeMessages(raw: string): number {
  let count = 0;
  for (const line of raw.split("\n")) {
    let entry: { type?: string; message?: { content?: unknown } } | null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    const text = textOf(content).trim();
    if (entry?.type === "user" && text && !NOISE.some((prefix) => text.startsWith(prefix))) count++;
    if (
      entry?.type === "assistant" &&
      (text || (Array.isArray(content) && content.some((part) => part?.type === "tool_use")))
    )
      count++;
  }
  return count;
}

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
function claudeTranscriptEvents(record: unknown): SessionTailEvent[] {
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
          summary: toolSummary(input ?? {}),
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
