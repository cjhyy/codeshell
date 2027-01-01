import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";

/** The most conversation text a freshly started external runtime is handed. */
export const MAX_HANDOFF_CHARS = 48_000;
/** A session that starts from a summary has nothing else; never trim it away. */
const SUMMARY_PREFIX = "BACKGROUND SUMMARY OF THE PREVIOUS SESSION: ";

/** Bounded projection of the Session items when no durable runtime thread resumes. */
export function buildItemHandoff(items: readonly SessionItem[], inputId: string) {
  const lines: string[] = [],
    summaries: string[] = [];
  for (const item of items) {
    if (item.parentItemId) continue;
    if (item.type === "contextCompaction" && item.transferSummary?.text)
      summaries.push((SUMMARY_PREFIX + item.transferSummary.text).slice(0, MAX_HANDOFF_CHARS / 2));
    if (item.type === "userMessage" && item.clientMessageId !== inputId)
      lines.push("USER: " + item.text.text);
    if (item.type === "agentMessage") lines.push("ASSISTANT: " + item.text.text);
    if (item.type === "notice") lines.push("SYSTEM NOTE: " + item.text.text);
    if ("toolName" in item && item.toolName && "result" in item && item.result?.text)
      lines.push("TOOL " + item.toolName + ": " + item.result.text);
  }
  return formatHandoff(lines, summaries);
}

function formatHandoff(lines: string[], summaries: string[]) {
  if (lines.length === 0 && summaries.length === 0) return undefined;
  const selected: string[] = [];
  let used = summaries.reduce((total, summary) => total + summary.length, 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.slice(0, 12_000);
    if (used + line.length > MAX_HANDOFF_CHARS) break;
    selected.unshift(line);
    used += line.length;
  }
  return [
    "<codeshell_conversation_handoff>",
    "Continue the existing CodeShell task using this recent conversation. Do not ask the user to repeat context already present here.",
    ...summaries,
    ...selected,
    "</codeshell_conversation_handoff>",
  ].join("\n\n");
}
