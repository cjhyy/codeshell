import { parseExternalRuntimeDescriptor, type ExternalRuntimeDescriptor } from "./descriptor.js";

/**
 * The runtimes CodeShell ships with. Plain data, validated like a user's own
 * descriptor, so the built-in path and the added-by-JSON path cannot drift.
 */
export const BUILTIN_EXTERNAL_RUNTIME_DESCRIPTORS: readonly ExternalRuntimeDescriptor[] =
  Object.freeze(
    [
      {
        id: "codex",
        aliases: [],
        displayName: "Codex",
        protocol: "codex-app-server",
        launch: { command: "codex", args: ["app-server"] },
        // Codex forwards MCP image content to its vision-capable models.
        capabilities: { toolResultImages: true },
      },
      {
        id: "claude-code",
        // DriveAgent jobs, Pet external sessions and quota store the CLI's own name.
        aliases: ["claude"],
        displayName: "Claude Code",
        protocol: "claude-stream-json",
        launch: { command: "claude", args: [] },
        capabilities: { toolResultImages: true },
      },
    ].map(parseExternalRuntimeDescriptor),
  );
