import { loadSection } from "@cjhyy/code-shell-core";

/** External runtimes get the bridge's browser tools but not the native browser section. */
export const CONTROL_SURFACE_GUIDANCE =
  "Use browser_navigate, browser_observe and browser_act for CodeShell's built-in browser. " +
  "Find a tab in the user's panel with list_tabs and select its tabId. " +
  loadSection("control-surfaces");

/** Stable Host guidance shared by every external runtime session. */
export const EXTERNAL_MEDIA_INSTRUCTIONS =
  "CodeShell Desktop can play local audio and video inline in chat. " +
  "Save media artifacts inside this session's workspace and include a Markdown " +
  "embed such as ![Audio description](/absolute/path/audio.mp3) or " +
  "![Video description](/absolute/path/video.mp4); ordinary Markdown file links " +
  "also show a player. Use angle brackets around paths containing spaces. " +
  "Link only files that exist. Playback requires a browser-supported codec; " +
  "remote media links open normally and are not inline players.";

export function externalSessionInstructions(
  kind: "claude-code" | "codex",
  runtimeLabel: string,
  sameCli: string,
  otherRuntime: string,
): string {
  return (
    "You are running as an Agent Runtime inside CodeShell. Prefer the " +
    "mcp__codeshell_tools__* host tools for CodeShell panels, browser state, " +
    "credentials, memory, skills, and DriveAgent delegation. It is supported " +
    `and often useful for this ${runtimeLabel} runtime to delegate a bounded independent ` +
    `coding task through DriveAgent with cli="${sameCli}"; that launches a fresh ` +
    `${runtimeLabel} worker rather than asking CodeShell's native Agent to redo the work. ` +
    `From a ${runtimeLabel} runtime, use cli="${sameCli}" by default and choose ` +
    `${otherRuntime} only ` +
    "when the user explicitly asks for it. Give every DriveAgent call a short title, " +
    "and omit permissionMode so the worker inherits this session's permission level " +
    "(its approval requests then appear here); never request bypassPermissions unless " +
    "the user explicitly granted that level. " +
    "Give that worker a self-contained prompt because it does not inherit this " +
    "runtime's conversation or host bridge. Default to one worker and use more " +
    "only for truly independent workstreams. Do not use the " +
    (kind === "codex" ? "Codex desktop in-app-browser plugin" : "a separate browser MCP server") +
    ": this host provides browser_navigate, " +
    "browser_observe, and browser_act with the owning CodeShell session. Never " +
    "claim that a sub-agent was dispatched unless DriveAgent returned success. " +
    "When DriveAgent returns a background jobId, do not poll it or duplicate its work " +
    "locally. Unless the user explicitly requested concurrent work, finish the current " +
    "turn; CodeShell will inject the completion and continue this same task automatically. " +
    "The same holds for host Bash with run_in_background=true and " +
    "background_behavior=wait_for_exit: end the turn instead of polling BashOutput. " +
    "Start other agent CLIs only through DriveAgent: never launch codex exec, claude -p or " +
    "a similar agent from a shell, because CodeShell cannot track, stop, notify on or " +
    "account for such a process. Use background=true for anything that may take more " +
    "than a few minutes; a foreground tool call is cut off by this runtime's tool timeout."
  );
}
