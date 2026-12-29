import { loadSection } from "@cjhyy/code-shell-core/extension/host";
import type { ExternalRuntimeDescriptor } from "../index.js";

/** External runtimes get the bridge's browser tools but not the native browser section. */
const browserTools =
  "Use browser_navigate, browser_observe and browser_act for CodeShell's built-in browser. " +
  "Find a tab in the user's panel with list_tabs and select its tabId. " +
  "For a manual step use browser_act request_takeover. While the handoff is waiting, make no built-in browser calls, even list_tabs or resume_control. The user returns or cancels it above the conversation input. Wait for that event before using the tab. ";

/** Stable Host guidance shared by every external runtime session. */
export const EXTERNAL_MEDIA_INSTRUCTIONS =
  "CodeShell Desktop can play local audio and video inline in chat. " +
  "Save media artifacts inside this session's workspace and include a Markdown " +
  "embed such as ![Audio description](/absolute/path/audio.mp3) or " +
  "![Video description](/absolute/path/video.mp4); ordinary Markdown file links " +
  "also show a player. Use angle brackets around paths containing spaces. " +
  "Link only files that exist. Playback requires a browser-supported codec; " +
  "remote media links open normally and are not inline players.";

function hostToolInstructions(
  runtime: ExternalRuntimeDescriptor,
  tools: ReadonlySet<string>,
  fullAccess: boolean,
) {
  if (!tools.size) return undefined;
  const delegation =
    runtime.delegationCli && tools.has("DriveAgent")
      ? [
          `For bounded independent work, use DriveAgent with cli="${runtime.delegationCli}" unless the user asks for another CLI. `,
          "Give each call a short title and a self-contained prompt. Omit permissionMode to inherit ",
          "the session policy and show approval requests here. Use one worker by default and request ",
          "bypassPermissions only if explicitly granted. Do not claim delegation succeeded without ",
          "a successful tool result. For tasks longer than a few minutes, use background=true to avoid the tool timeout. When DriveAgent returns ",
          "a background jobId, finish the current turn and let CodeShell deliver its result. ",
          "Use DriveAgent for other agent CLIs instead of launching them in a shell so CodeShell can track, stop and account for them.",
        ].join("")
      : undefined;
  return [
    "You are running as an Agent Runtime inside CodeShell. Prefer the mcp__codeshell_tools__* host tools for the capabilities they expose.",
    delegation,
    tools.has("Bash") &&
      "For host Bash with run_in_background=true and background_behavior=wait_for_exit, finish the turn and let CodeShell deliver the result.",
    tools.has("browser_navigate") &&
      runtime.browserAlternative &&
      `Use the CodeShell browser tools for this session. Do not use ${runtime.browserAlternative}.`,
    tools.has("browser_navigate") &&
      browserTools + loadSection("control-surfaces", undefined, { fullAccess }),
    tools.has("LinkAction") &&
      "Use LinkAction to discover connected services under the Host's authorization and approval rules. A missing native connector does not imply the service is unsupported.",
    tools.has("ListSources") &&
      tools.has("ReadSource") &&
      "Use ListSources and ReadSource to discover and read authorized workspace data.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function composeExternalRuntimeInstructions(input: {
  runtime: ExternalRuntimeDescriptor;
  tools: ReadonlySet<string>;
  fullAccess: boolean;
  mimiInstructions?: string;
  nativeInstructions?: string;
  profileInstructions?: string;
  memoryIndex?: string | null;
  developerInstructions?: string;
  taskInstructions?: string;
}): string {
  return [
    hostToolInstructions(input.runtime, input.tools, input.fullAccess),
    input.tools.size > 0 && EXTERNAL_MEDIA_INSTRUCTIONS,
    input.mimiInstructions,
    input.nativeInstructions,
    input.profileInstructions,
    input.memoryIndex,
    input.developerInstructions,
    input.taskInstructions,
  ]
    .filter(Boolean)
    .join("\n\n");
}
