import { withoutContextEvents } from "@cjhyy/code-shell-core/extension/host";
import type { RawTranscriptEvent } from "./external-runtime-host-contracts.js";

const MAX_HANDOFF_CHARS = 48_000;
const MAX_LINE_CHARS = 12_000;
/** A session that starts from a summary has nothing else; never trim it away. */
const SUMMARY_PREFIX = "BACKGROUND SUMMARY OF THE PREVIOUS SESSION: ";

function boundedJson(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, MAX_LINE_CHARS);
  } catch {
    return "[unserializable]";
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((value): string[] => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const block = value as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") return [block.text];
      if (block.type === "tool_use") {
        const name = typeof block.name === "string" ? block.name : "unknown";
        return [`TOOL CALL ${name}: ${boundedJson(block.input ?? {})}`];
      }
      if (block.type === "tool_result") {
        return [`TOOL RESULT: ${contentText(block.content) || boundedJson(block.content)}`];
      }
      return [];
    })
    .join("\n");
}

/** The newest conversation lines that fit, oldest first; empty when there is none. */
export function conversationLines(events: readonly RawTranscriptEvent[]): string[] {
  // A runtime switch must inherit only admitted inputs, just like a native resume.
  const lines = withoutContextEvents(events).flatMap((event): string[] => {
    if (event.type !== "message") return [];
    const text = contentText(event.data.content).trim();
    if (!text) return [];
    const role = event.data.role;
    if (role === "assistant") return [`ASSISTANT: ${text}`];
    if (role === "system" || event.data.injected === true) return [`SYSTEM NOTE: ${text}`];
    if (role === "user") return [`USER: ${text}`];
    return [];
  });
  // Same rule as the renderer builder: the summary is the oldest line, so
  // newest-first trimming alone would drop a forwarded session's background.
  const summaries = events.flatMap((event): string[] => {
    if (event.type !== "context_transfer") return [];
    const summary = typeof event.data.summary === "string" ? event.data.summary.trim() : "";
    return summary ? [`${SUMMARY_PREFIX}${summary}`.slice(0, MAX_HANDOFF_CHARS / 2)] : [];
  });
  const selected: string[] = [];
  let used = summaries.reduce((total, summary) => total + summary.length, 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.slice(0, MAX_LINE_CHARS);
    if (used + line.length > MAX_HANDOFF_CHARS) break;
    selected.unshift(line);
    used += line.length;
  }
  return [...summaries, ...selected];
}

/**
 * Build the same bounded continuity handoff as the renderer path, but from the
 * canonical on-disk transcript. Panel App submissions originate in main and do
 * not have access to the renderer's folded message state.
 */
export function buildExternalRuntimeHandoffFromEvents(
  events: readonly RawTranscriptEvent[],
): string | undefined {
  const lines = conversationLines(events);
  if (lines.length === 0) return undefined;
  return [
    "<codeshell_conversation_handoff>",
    "Continue the existing CodeShell task using this recent conversation. Do not ask the user to repeat context already present here.",
    ...lines,
    "</codeshell_conversation_handoff>",
  ].join("\n\n");
}
