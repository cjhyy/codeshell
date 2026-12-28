import type { LLMResponse } from "./types.js";

/** Normalize provider finish reasons before deciding whether another model step is appropriate. */
export function classifyStop(
  reason: string | undefined,
): "truncated" | "refused" | "filtered" | "normal" {
  switch (reason) {
    case "length":
    case "max_tokens":
    case "model_context_window_exceeded":
      return "truncated";
    case "refusal":
      return "refused";
    case "content_filter":
      return "filtered";
    default:
      return "normal";
  }
}

export function isTruncatedStop(stopReason: string | undefined): boolean {
  return classifyStop(stopReason) === "truncated";
}

/** One decision for transcript commits and dispatch. A tool batch is atomic
 * until every call has a complete identity and a JSON object for arguments. */
export function modelStepStatus(response: LLMResponse) {
  const stop = classifyStop(response.stopReason);
  const calls = response.toolCalls;
  if (stop === "filtered" || stop === "refused") return stop;
  if (stop === "truncated") return calls.length ? "retry_tools" : stop;
  switch (response.stopReason) {
    case "stop":
    case "end_turn":
    case "stop_sequence":
      return calls.length ? "incomplete" : "complete";
    case "tool_calls":
    case "tool_use":
      break;
    default:
      return "incomplete";
  }
  if (!calls.length) return "incomplete";
  const ids = new Set<string>();
  for (const call of calls) {
    if (
      typeof call.id !== "string" ||
      !call.id.trim() ||
      typeof call.toolName !== "string" ||
      !call.toolName.trim() ||
      ids.has(call.id) ||
      call.invalidArguments ||
      !call.args ||
      typeof call.args !== "object" ||
      Array.isArray(call.args)
    )
      return "retry_tools";
    ids.add(call.id);
  }
  return "complete";
}
