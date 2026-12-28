/**
 * Producer-side rules decided once for all four event sources: how a tool is
 * presented, which id an item gets, and what must be removed from an event
 * before it is written to the Session output journal.
 *
 * Nothing here reads tool output or prose. Classification is a declaration on
 * the tool or a fixed name table; everything else is a generic `toolCall`.
 */
import type { ContentBlock, ToolResult } from "../../types.js";
import { SENSITIVE_TOOL_RESULT_PLACEHOLDER } from "../../utils/sensitive-result.js";
import type { FoldEvent, SessionItemEventMetadata } from "./events.js";
import { repeatsImage } from "./tool-images.js";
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

/** A compaction that dropped earlier messages with nothing standing in for them. */
export function removesHistory(strategy: string | undefined): boolean {
  return strategy === "snip" || strategy === "window" || strategy === "emergency";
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

/** A tool_result content block can itself contain other blocks. */
function mirrorsContent(value: string, blocks: ContentBlock[] | undefined): boolean {
  if (!blocks) return false;
  const pending = new Set([blocks]);
  for (const group of pending) {
    if (!Array.isArray(group)) return true;
    for (const block of group) {
      if (
        !block ||
        value === block.text ||
        value === block.content ||
        value === block.source?.data ||
        repeatsImage(value, block) ||
        value === block.reasoningContent
      )
        return true;
      if (Array.isArray(block.content)) pending.add(block.content);
    }
  }
  return false;
}

/** Only explicit display fields that do not mirror private data can be kept. */
function displayFields(result: ToolResult): ToolResult {
  const { id, toolName, presentation, uiVisibility, sensitive, isError, sandbox } = result;
  const approved = (value: unknown): value is string =>
    !result.browser &&
    uiVisibility !== "hidden" &&
    typeof value === "string" &&
    value !== result.result &&
    value !== result.error &&
    !(result.question?.status === "answered" && result.question.answer === value) &&
    !mirrorsContent(value, result.contentBlocks);
  const { displayResult, transcriptResult } = result;
  return {
    id,
    toolName,
    withheld: true,
    ...(presentation ? { presentation } : {}),
    ...(uiVisibility ? { uiVisibility } : {}),
    ...(sensitive ? { sensitive: true } : {}),
    ...(isError ? { isError: true } : {}),
    ...(sandbox
      ? {
          sandbox: {
            backend: sandbox.backend,
            ...(sandbox.network ? { network: sandbox.network } : {}),
          },
        }
      : {}),
    ...(approved(displayResult) ? { displayResult } : {}),
    ...(approved(transcriptResult) ? { transcriptResult } : {}),
  };
}

// Only this projection creates a key. A copy, including a JSON round trip,
// loses the association. Never trust a mutable stream object's .result.
const projections = new WeakMap<ToolResult, Readonly<ToolResult>>();

export function projectSensitiveToolDisplay(result: ToolResult): ToolResult {
  const { displayResult, transcriptResult, withheld: _withheld, ...fields } = displayFields(result);
  const text = displayResult ?? transcriptResult ?? SENSITIVE_TOOL_RESULT_PLACEHOLDER;
  const stream = {
    ...fields,
    ...(result.withheld ? { withheld: true as const } : {}),
    result: text,
  };
  projections.set(
    stream,
    Object.freeze({
      ...fields,
      ...(fields.sandbox && { sandbox: Object.freeze({ ...fields.sandbox }) }),
      withheld: true as const,
      ...(fields.uiVisibility !== "hidden" && { displayResult: text }),
    }),
  );
  return stream;
}

/** Shared by the journal and live fold. No body or question answer crosses
 * this boundary on a hidden, withheld or sensitive result. */
export function redactEventForJournal<E extends FoldEvent>(event: E): E {
  if (event.type === "background_agent_completed" && event.browserWork) {
    const {
      description: _description,
      finalText: _text,
      error: _error,
      name: _name,
      ...fields
    } = event;
    return { ...fields, description: "" } as E;
  }
  if (event.type === "tool_use_start" && event.toolCall.uiVisibility === "hidden") {
    const { browser: _browser, ...call } = event.toolCall;
    return { ...event, toolCall: { ...call, args: {} } };
  }
  if (event.type === "tool_use_start" && event.toolCall.browser)
    return { ...event, toolCall: { ...event.toolCall, args: {} } };
  if (event.type !== "tool_result") return event;
  const { result } = event;
  const projected = projections.get(result);
  if (projected && result.uiVisibility !== "hidden") return { ...event, result: projected };
  if (!result.withheld && !result.sensitive && result.uiVisibility !== "hidden") return event;
  return { ...event, result: displayFields(result) };
}
