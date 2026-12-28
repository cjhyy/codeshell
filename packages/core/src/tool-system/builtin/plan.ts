/**
 * Plan mode — restricts the agent to read-only exploration and text output.
 *
 * In plan mode the agent:
 *   - Can only use read-only tools (Read, Glob, Grep, Bash read-only, WebSearch, etc.)
 *   - CANNOT write, edit, or create files
 *   - Outputs its plan as text directly in the conversation
 *   - Can end a temporary planning step but cannot change a Host permission
 */

import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";

export const enterPlanModeToolDef: ToolDefinition = {
  name: "EnterPlanMode",
  description:
    "Enter plan mode for complex, high-risk, or ambiguous tasks. " +
    "ONLY use this when: (1) the user explicitly asks for a plan before implementation, " +
    "(2) the task involves large-scale refactoring across many files, or " +
    "(3) the task is ambiguous and you need to propose an approach for user approval. " +
    "Do NOT enter plan mode for straightforward tasks like fixing a bug, adding a small feature, " +
    "or answering a question. In plan mode, output your plan as text, then call ExitPlanMode.",
  inputSchema: {
    type: "object",
    properties: {},
  },
};

export const exitPlanModeToolDef: ToolDefinition = {
  name: "ExitPlanMode",
  description:
    "End temporary planning after presenting your plan. Only the user can lift a read-only session restriction.",
  inputSchema: {
    type: "object",
    properties: {},
  },
};

// ─── Tool implementations ─────────────────────────────────────

export async function enterPlanModeTool(
  _args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  if (ctx?.planMode ?? ctx?.engine?.planMode) {
    return "Already in plan mode. Output your plan as text.";
  }
  if (ctx?.setRunPlanning) {
    if (!ctx.setRunPlanning(true)) return "The session is already read-only.";
  } else {
    return "Temporary planning is unavailable. Present your plan as text.";
  }

  return [
    "Entered plan mode.",
    "",
    "Rules:",
    "- You can ONLY use read-only tools: Read, Glob, Grep, WebSearch, WebFetch, and read-only Bash commands",
    "- You CANNOT write, edit, or create any files",
    "- Output your plan as text directly in the conversation",
    "- Use markdown formatting with clear steps, file paths, and rationale",
    "- Call ExitPlanMode when your plan is complete and ready for review",
  ].join("\n");
}

export async function exitPlanModeTool(
  _args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  if (!(ctx?.planMode ?? ctx?.engine?.planMode)) return "Not currently in plan mode.";
  if (!ctx?.setRunPlanning?.(false)) {
    return "This run is read-only. Present the plan as text and wait for the user to change permissions.";
  }
  return "Exited plan mode. The original session permissions still apply.";
}
