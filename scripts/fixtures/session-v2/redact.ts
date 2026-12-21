/** Raw values stop here. Only temporary, bounded equality keys survive between events. */
import type {
  ContentBlock,
  StreamEvent,
  ToolCall,
  ToolResult,
} from "../../../packages/core/src/types.js";
import { redactEventForJournal } from "../../../packages/core/src/session/item-fold/presentation.js";
import type { ToolPresentation } from "../../../packages/core/src/session/item-fold/limits.js";
import type { Gap } from "./validate.js";

export interface Row {
  event: StreamEvent;
  gaps: Gap[];
  large?: boolean;
}

const tools = new Map<string, ToolPresentation>([
  ["Bash", "commandExecution"],
  ["commandExecution", "commandExecution"],
  ["Read", "fileRead"],
  ["Write", "fileChange"],
  ["Edit", "fileChange"],
  ["MultiEdit", "fileChange"],
  ["NotebookEdit", "fileChange"],
  ["fileChange", "fileChange"],
  ["Grep", "search"],
  ["Glob", "search"],
  ["WebSearch", "webSearch"],
  ["WebFetch", "webSearch"],
  ["webSearch", "webSearch"],
  ["AskUserQuestion", "question"],
  ["AskUserQuestionAsync", "question"],
  ["Agent", "subAgent"],
  ["Task", "subAgent"],
  ["collabAgentToolCall", "subAgent"],
  ["TodoWrite", "todoList"],
  ["plan", "todoList"],
  ["mcpToolCall", "mcpToolCall"],
  ["DriveAgent", "toolCall"],
  ["DriveAgentJobs", "toolCall"],
  ["WaitBackground", "toolCall"],
]);
const nameOf = (name: string) => (tools.has(name) ? name : "OtherTool");

// Journal integrity authenticates bytes, not the producer's TypeScript types.
function exact<T extends string>(value: T, ...allowed: T[]): T {
  if (!allowed.includes(value)) throw new Error("invalid enum");
  return value;
}

export const scopeKey = (agent?: string, run?: string) =>
  agent ? "agent:" + agent : "run:" + (run ?? "");

function argumentsFor(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (name === "DriveAgent") {
    if (input.cli === "codex" || input.cli === "claude") args.cli = input.cli;
    if (
      input.isolation === "none" ||
      input.isolation === "current" ||
      input.isolation === "worktree"
    )
      args.isolation = input.isolation;
    if (typeof input.background === "boolean") args.background = input.background;
  }
  if (name === "DriveAgentJobs" && input.action === "cancel") args.action = "cancel";
  if (name === "Bash" || name === "commandExecution") {
    if (typeof input.command === "string") args.command = "echo sample";
    if (typeof input.run_in_background === "boolean")
      args.run_in_background = input.run_in_background;
  }
  if (name === "Bash" || name === "DriveAgent") {
    const behavior = input.background_behavior;
    if (behavior === "observe_only" || behavior === "continue" || behavior === "wait_for_exit")
      args.background_behavior = behavior;
  }
  if (tools.get(name) === "question" && typeof input.question === "string")
    args.question = "Example?";
  return args;
}

export function createRedactor() {
  const keys = new Map<string, string>();
  const calls = new Map<string, string>();
  let units = 0;
  function id(raw: string): string {
    if (typeof raw !== "string" || !raw || raw.length > 1024) throw new Error("invalid identity");
    let token = keys.get(raw);
    if (!token) {
      units += raw.length;
      if (keys.size >= 65536 || units > 4 * 1024 * 1024) throw new Error("capacity");
      token = "@" + (keys.size + 1);
      keys.set(raw, token);
    }
    return token;
  }
  const client = (raw: string) =>
    raw.startsWith("ask-user-") ? "ask-user-" + id(raw.slice(9)) : id(raw);
  const path = (raw: string) => "file-" + id(raw);
  function tool(raw: ToolCall | ToolResult) {
    const toolName = nameOf(raw.toolName);
    return {
      id: id(raw.id),
      toolName,
      presentation: tools.get(toolName) ?? ("toolCall" as const),
      uiVisibility: raw.uiVisibility === "hidden" ? ("hidden" as const) : undefined,
    };
  }

  return (raw: StreamEvent, owner?: string): Row | undefined => {
    const gaps: Gap[] = [];
    const runId = owner ?? raw.runId;
    if (owner && raw.runId && owner !== raw.runId) gaps.push("frame-run-conflict");
    const agentId = "agentId" in raw && raw.agentId !== undefined ? id(raw.agentId) : undefined;
    const scope = scopeKey(agentId, runId === undefined ? undefined : id(runId));
    let event: StreamEvent;
    let large = false;
    switch (raw.type) {
      case "session_started":
        event = {
          type: raw.type,
          sessionId: id(raw.sessionId),
          promptTokens: 0,
          trigger:
            raw.trigger === undefined
              ? undefined
              : exact(raw.trigger, "user", "host_message", "background_wake"),
          backgroundWorkIds: raw.backgroundWorkIds?.slice(0, 16).map(id),
        };
        if ((raw.backgroundWorkIds?.length ?? 0) > 16) gaps.push("trimmed");
        break;
      case "session_user_message":
      case "steer_injected":
        if (agentId) return;
        if (
          raw.type === "session_user_message" &&
          (raw.injected || (raw.authority !== undefined && raw.authority !== "user"))
        )
          return;
        event =
          raw.type === "session_user_message"
            ? {
                type: raw.type,
                text: "Input",
                withinRun: raw.withinRun === true ? true : undefined,
                authority: raw.authority,
              }
            : { type: raw.type, text: "Input", id: raw.id === undefined ? undefined : id(raw.id) };
        if (raw.sessionId !== undefined) event.sessionId = id(raw.sessionId);
        if (raw.asyncAnswer)
          event.asyncAnswer = { requestId: id(raw.asyncAnswer.requestId), answer: "Answer" };
        break;
      case "stream_request_start":
        event = {
          type: raw.type,
          turnNumber: 0,
          agentId,
          messageId: raw.messageId === undefined ? undefined : id(raw.messageId),
        };
        break;
      case "text_delta":
      case "thinking_delta":
        event = { type: raw.type, text: raw.type === "text_delta" ? "x" : "Thought", agentId };
        break;
      case "assistant_message": {
        const content = raw.message.content;
        let replacement: string | ContentBlock[] = "x";
        if (Array.isArray(content)) {
          replacement = [];
          for (const block of content) {
            if (replacement.length >= 16) {
              gaps.push("trimmed", "text-unverified");
              break;
            }
            if (block.type === "text" && block.text) replacement.push({ type: "text", text: "x" });
            else if (block.type === "tool_use" && block.id)
              replacement.push({
                type: "tool_use",
                id: id(block.id),
                name: nameOf(block.name ?? ""),
                input: {},
              });
            else if (!gaps.includes("filtered")) gaps.push("filtered");
          }
        } else if (!content) replacement = [];
        event = {
          type: raw.type,
          agentId,
          messageId: raw.messageId === undefined ? undefined : id(raw.messageId),
          message: { role: "assistant", content: replacement },
        };
        break;
      }
      case "tool_use_start": {
        const call = tool(raw.toolCall);
        const hidden = call.uiVisibility === "hidden";
        calls.set(scope + ":" + call.id, hidden ? "hidden" : call.toolName);
        if (calls.size > 65536) throw new Error("capacity");
        event = {
          type: raw.type,
          agentId,
          toolCall: { ...call, args: hidden ? {} : argumentsFor(call.toolName, raw.toolCall.args) },
        };
        break;
      }
      case "tool_use_args_delta": {
        const toolCallId = id(raw.toolCallId);
        const name = calls.get(scope + ":" + toolCallId);
        event = {
          type: raw.type,
          agentId,
          toolCallId,
          args: name ? argumentsFor(name, raw.args) : {},
        };
        break;
      }
      case "tool_result": {
        const source = raw.result;
        const result: ToolResult = tool(source);
        if (calls.get(scope + ":" + result.id) === "hidden") result.uiVisibility = "hidden";
        if (source.isError === true || source.error !== undefined) result.isError = true;
        if (source.sensitive) result.sensitive = true;
        if (source.withheld || source.sensitive || result.uiVisibility === "hidden")
          result.withheld = true;
        else {
          if (typeof source.result === "string") {
            result.result = "Result";
            large = Buffer.byteLength(source.result) > 64 * 1024;
          }
          if (source.error !== undefined) result.error = "Error";
          const q = source.question;
          if (q?.status === "asked")
            result.question = { status: "asked", requestId: id(q.requestId) };
          else if (q?.status === "answered")
            result.question = { status: "answered", answer: "Answer" };
          else if (
            q?.status === "cancelled" ||
            q?.status === "timed_out" ||
            q?.status === "skipped"
          )
            result.question = { status: q.status };
        }
        event = { type: raw.type, agentId, result };
        break;
      }
      case "tombstone":
        event = { type: raw.type, messageId: id(raw.messageId), agentId };
        break;
      case "context_compact":
        event = {
          type: raw.type,
          strategy: exact(
            raw.strategy,
            "micro",
            "summary",
            "window",
            "snip",
            "emergency",
            "compacted",
            "range",
            "notes",
          ),
          before: 0,
          after: 0,
          agentId,
        };
        break;
      case "error":
        event = { type: raw.type, error: "Error", agentId };
        break;
      case "agent_start":
        event = {
          type: raw.type,
          agentId: id(raw.agentId),
          description: "Task",
          toolCallId: raw.toolCallId === undefined ? undefined : id(raw.toolCallId),
          parentAgentId: raw.parentAgentId === undefined ? undefined : id(raw.parentAgentId),
        };
        break;
      case "agent_backgrounded":
        event = { type: raw.type, agentId: id(raw.agentId), description: "Task" };
        break;
      case "agent_end":
        event = {
          type: raw.type,
          agentId: id(raw.agentId),
          description: "Task",
          text: raw.text === undefined ? undefined : "Result",
          error: raw.error === undefined ? undefined : "Error",
        };
        break;
      case "background_agent_completed":
        event = {
          type: raw.type,
          agentId: id(raw.agentId),
          description: "Task",
          enqueuedAt: 0,
          status: exact(raw.status, "completed", "failed", "cancelled"),
          workKind:
            raw.workKind === undefined
              ? undefined
              : exact(raw.workKind, "agent", "cc", "shell", "video"),
          originClientMessageId:
            raw.originClientMessageId === undefined ? undefined : client(raw.originClientMessageId),
          ccSessionId: raw.ccSessionId === undefined ? undefined : id(raw.ccSessionId),
          finalText: raw.finalText === undefined ? undefined : "Result",
          error: raw.error === undefined ? undefined : "Error",
          changedFiles: raw.changedFiles?.slice(0, 4).map(path),
        };
        if ((raw.changedFiles?.length ?? 0) > 4) gaps.push("trimmed");
        break;
      case "turn_diff":
        if (typeof raw.complete !== "boolean") throw new Error("invalid diff");
        if (
          raw.toolCallIds.length > 32 ||
          raw.files.length > 4 ||
          raw.trackedPaths.length > 4 ||
          raw.omissions.length
        )
          gaps.push("trimmed");
        event = {
          type: raw.type,
          agentId,
          turnId: id(raw.turnId),
          cwd: "sample",
          complete: raw.complete,
          files: raw.files.slice(0, 4).map((f) => ({
            path: path(f.path),
            status: exact(f.status, "added", "modified", "deleted"),
            diff: "Example diff",
            added: 0,
            removed: 0,
          })),
          trackedPaths: raw.trackedPaths.slice(0, 4).map(path),
          omissions: [],
          toolCallIds: raw.toolCallIds.slice(0, 32).map(id),
        };
        break;
      case "turn_complete":
        event = {
          type: raw.type,
          agentId,
          reason: exact(
            raw.reason,
            "completed",
            "stop_hook_prevented",
            "hook_stopped",
            "prompt_too_long",
            "model_error",
            "replay_incomplete",
            "unverified_write",
            "batch_incomplete",
            "aborted_streaming",
            "aborted_tools",
            "max_turns",
            "goal_budget_exhausted",
            "image_error",
          ),
          completionKind:
            raw.completionKind === undefined
              ? undefined
              : exact(raw.completionKind, "background_wait", "goal_control_stop", "limit_stop"),
          text: raw.text ? "x" : undefined,
        };
        break;
      default:
        return;
    }
    if (runId !== undefined) event.runId = id(runId);
    if (raw.clientMessageId !== undefined) event.clientMessageId = client(raw.clientMessageId);
    const source = raw.itemSource;
    if (source) {
      event.itemSource = {
        channel: exact(source.channel, "native", "externalRuntime", "roomAgent", "fileTracker"),
      };
      if (source.itemId !== undefined) {
        event.itemSource.itemId = id(source.itemId);
        if (source.blockIndex !== undefined) {
          // Encode equality of original blocks without exporting their numeric positions.
          if (!Number.isSafeInteger(source.blockIndex) || source.blockIndex < 0)
            throw new Error("block");
          event.itemSource.itemId += ":" + source.blockIndex;
          gaps.push("block-alias");
        }
      }
    }
    return { event: redactEventForJournal(event), gaps, large };
  };
}
