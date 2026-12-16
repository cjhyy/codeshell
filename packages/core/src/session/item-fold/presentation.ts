/**
 * Producer-side rules decided once for all four event sources: how a tool is
 * presented, which id an item gets, and what must be removed from an event
 * before it is written to the Session output journal.
 *
 * Nothing here reads tool output or prose. Classification is a declaration on
 * the tool or a fixed name table; everything else is a generic `toolCall`.
 */
import type { SessionItemEventMetadata } from "./events.js";
import type { FoldEvent } from "./events.js";
import type { ToolPresentation } from "./limits.js";

const CLAUDE_CODE_TOOLS: ReadonlyMap<string, ToolPresentation> = new Map([
  ["Bash", "commandExecution"],
  ["Edit", "fileChange"],
  ["Write", "fileChange"],
  ["MultiEdit", "fileChange"],
  ["NotebookEdit", "fileChange"],
  ["Read", "fileRead"],
  ["Grep", "search"],
  ["Glob", "search"],
  ["WebSearch", "webSearch"],
  ["WebFetch", "webSearch"],
  ["TodoWrite", "todoList"],
  ["Task", "subAgent"],
  ["Agent", "subAgent"],
]);

const CODEX_ITEMS: ReadonlyMap<string, ToolPresentation> = new Map([
  ["commandExecution", "commandExecution"],
  ["fileChange", "fileChange"],
  ["webSearch", "webSearch"],
  ["mcpToolCall", "mcpToolCall"],
  ["plan", "todoList"],
  ["collabAgentToolCall", "subAgent"],
]);

const MCP_PREFIX = "mcp__";

/** A native tool: its own declaration, else MCP by registration, else generic. */
export function nativeToolPresentation(tool: {
  name: string;
  presentation?: ToolPresentation;
  source?: "builtin" | "mcp";
}): ToolPresentation {
  if (tool.presentation) return tool.presentation;
  return tool.source === "mcp" || tool.name.startsWith(MCP_PREFIX) ? "mcpToolCall" : "toolCall";
}

/** Claude Code reports tool names only; map the exact names it ships. */
export function claudeCodeToolPresentation(toolName: string): ToolPresentation {
  return (
    CLAUDE_CODE_TOOLS.get(toolName) ??
    (toolName.startsWith(MCP_PREFIX) ? "mcpToolCall" : "toolCall")
  );
}

/** The Codex app-server already types its items. */
export function codexItemPresentation(itemType: string): ToolPresentation {
  return CODEX_ITEMS.get(itemType) ?? "toolCall";
}

/** What the fold uses when an event carries no declared presentation. */
export function fallbackPresentation(toolName: string, serverName?: string): ToolPresentation {
  return serverName !== undefined || toolName.startsWith(MCP_PREFIX) ? "mcpToolCall" : "toolCall";
}

/**
 * The id of an item that has no id of its own in the event (assistant text,
 * reasoning). The native engine has none, so the fold derives one from the
 * run and a segment counter. An external CLI — driven as a runtime, driven by
 * a room agent, or only observed through its transcript file — has its own
 * stable id, and using it is what makes the same message arriving from two of
 * those sources one item.
 */
export function selectItemId(
  source: SessionItemEventMetadata["itemSource"],
  derivedId: string,
): string {
  if (!source?.itemId || source.channel === "native") return derivedId;
  return source.blockIndex === undefined
    ? source.itemId
    : `${source.itemId}:block:${source.blockIndex}`;
}

/**
 * Call on every event before it is appended to the Session output journal.
 *
 * A result marked `withheld` (a room hides it) or `sensitive` (model-facing
 * for one round only) loses its body here, so neither the journal nor
 * `items/read` can return it. The safe display forms stay. Other events are
 * returned as the same object.
 */
export function redactEventForJournal<E extends FoldEvent>(event: E): E {
  if (event.type === "tool_use_start" && event.toolCall.uiVisibility === "hidden")
    return { ...event, toolCall: { ...event.toolCall, args: {} } };
  if (event.type !== "tool_result") return event;
  const { result } = event;
  const hidden = result.uiVisibility === "hidden";
  if (!result.withheld && !result.sensitive && !hidden) return event;
  // Only explicitly displayable fields may cross the journal boundary. In
  // particular, never spread an adapter's raw payload or question answer.
  const { id, toolName, presentation, uiVisibility, sensitive, isError, sandbox } = result;
  const approved = (value: string | undefined) =>
    !hidden && value !== undefined && value !== result.result && value !== result.error;
  return {
    ...event,
    result: {
      id,
      toolName,
      withheld: true,
      ...(presentation ? { presentation } : {}),
      ...(uiVisibility ? { uiVisibility } : {}),
      ...(sensitive ? { sensitive } : {}),
      ...(isError ? { isError } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(approved(result.displayResult) ? { displayResult: result.displayResult } : {}),
      ...(approved(result.transcriptResult) ? { transcriptResult: result.transcriptResult } : {}),
    },
  };
}
