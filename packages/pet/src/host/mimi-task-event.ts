import type { PetLongTaskArtifact } from "../index.js";
import { topLevelEvent } from "./session-outcome.js";
const MAX_PET_LONG_TASK_SUMMARY_LENGTH = 8000;
function extractText(value: unknown): string | undefined {
  const collect = (input: unknown): string[] => {
    if (typeof input === "string") return [input];
    if (!Array.isArray(input)) return [];
    return input.flatMap((block) => {
      if (typeof block === "string") return [block];
      if (!block || typeof block !== "object") return [];
      const record = block as Record<string, unknown>;
      return typeof record.text === "string" ? [record.text] : [];
    });
  };
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const text = collect(record.content ?? record.text)
    .join("\n")
    .replace(/\s+/gu, " ")
    .trim();
  return text ? text.slice(0, MAX_PET_LONG_TASK_SUMMARY_LENGTH) : undefined;
}

/** The image path after "saved to". Reads each line once, however long the output is. */
function savedImagePath(output: string): string | undefined {
  const marker = /\bsaved to\s+/giu;
  while (marker.exec(output)) {
    const start = marker.lastIndex;
    const length = output.slice(start).search(/[\r\n]/u);
    const line = length < 0 ? output.slice(start) : output.slice(start, start + length);
    const extension = /\.(?:png|jpe?g|gif|webp)(?=$|\s)/iu.exec(line.slice(1));
    if (extension) return line.slice(0, 1 + extension.index + extension[0].length).trim();
    // A later marker on this line has the same tail and cannot match either,
    // except one that ends the line: its path is on the next line.
    marker.lastIndex = start + Math.max(0, line.trimEnd().length - "saved to".length);
  }
  return undefined;
}

function generatedImageArtifacts(value: unknown): PetLongTaskArtifact[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const event = value as Record<string, unknown>;
  const result = event.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const record = result as Record<string, unknown>;
  if (record.toolName !== "GenerateImage" || record.isError === true || record.error) return [];
  const output = [record.transcriptResult, record.displayResult, record.result].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  if (!output) return [];
  const reference = savedImagePath(output)?.replace(/^`|`$/gu, "");
  return reference
    ? [{ kind: "file", label: "Generated image", reference: reference.slice(0, 2_048) }]
    : [];
}

function safeToolName(event: Record<string, unknown>): string {
  const toolCall = event.toolCall;
  if (!toolCall || typeof toolCall !== "object") return "tool";
  const name = (toolCall as Record<string, unknown>).toolName;
  return typeof name === "string"
    ? name.replace(/[^\p{L}\p{N}_.:@/-]+/gu, " ").slice(0, 80)
    : "tool";
}
export interface MimiTaskEvent {
  type: string;
  runId?: string;
  previousRunId?: string;
  goalId?: string;
  /** Why a `session_started` run began (core `SessionRunTrigger`), when the host says. */
  trigger?: "user" | "host_message" | "background_wake";
  clientMessageId?: string;
  summary?: string;
  status?: string;
  waiting?: boolean;
  provider?: "claude-code";
  gaps?: string;
  toolName?: string;
  artifacts?: PetLongTaskArtifact[];
}
/** Send the fields the task journal consumes. Tool payloads and unrelated streams stay with the worker. */
export function projectMimiTaskEvent(value: unknown): MimiTaskEvent | undefined {
  const event = topLevelEvent(value);
  if (!event || typeof event.type !== "string") return;
  const input: MimiTaskEvent = { type: event.type };
  if (typeof event.runId === "string") input.runId = event.runId;
  if (typeof event.clientMessageId === "string") input.clientMessageId = event.clientMessageId;
  switch (event.type) {
    case "session_started":
      if (typeof event.previousRunId === "string") input.previousRunId = event.previousRunId;
      if (
        event.trigger === "user" ||
        event.trigger === "host_message" ||
        event.trigger === "background_wake"
      )
        input.trigger = event.trigger;
      break;
    case "tool_use_start":
      input.toolName = safeToolName(event);
      break;
    case "tool_result":
      input.artifacts = generatedImageArtifacts(event);
      if (!input.artifacts.length) return;
      break;
    case "assistant_message":
      input.summary = extractText(event.message);
      break;
    case "turn_complete":
      if (typeof event.text === "string") input.summary = extractText(event);
      break;
    case "runtime_background_tasks":
      if (typeof event.waiting !== "boolean") return;
      input.waiting = event.waiting;
      break;
    case "runtime_thread_status":
      if (event.provider === "claude-code") input.provider = event.provider;
      if (
        event.status !== "waiting_approval" &&
        event.status !== "waiting_input" &&
        event.status !== "active" &&
        event.status !== "system_error"
      )
        return;
      input.status = event.status;
      break;
    case "goal_set":
      if (typeof event.goalId !== "string" || !event.goalId) return;
      input.goalId = event.goalId;
      break;
    case "goal_progress":
      if (typeof event.goalId === "string") input.goalId = event.goalId;
      if (typeof event.status === "string") input.status = event.status;
      if (typeof event.gaps === "string") input.gaps = event.gaps;
      break;
    case "stream_request_start":
    case "context_compact":
    case "goal_cleared":
    case "error":
      break;
    default:
      return;
  }
  return input;
}
