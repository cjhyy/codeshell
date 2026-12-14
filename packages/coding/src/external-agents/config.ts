import { isCanonicalRuntimeId } from "../external-runtimes/registry/descriptor.js";
import type { ExternalAgentsSettings, ResolvedExternalAgentsConfig } from "./types.js";

/** Resolve built-in CLI defaults and retain the other configured runtime IDs. */
export function resolveExternalAgentConfig(
  settings: ExternalAgentsSettings | undefined,
): ResolvedExternalAgentsConfig {
  const configured = Object.fromEntries(
    Object.entries(settings ?? {}).filter(([id]) => isCanonicalRuntimeId(id)),
  );
  const claude = configured["claude-code"];
  return {
    ...configured,
    "claude-code": {
      command: claude?.command ?? "claude",
      defaultMode: claude?.defaultMode ?? "safe",
      dangerousArgs: claude?.dangerousArgs ?? [],
      trustedWorkspaces: claude?.trustedWorkspaces ?? [],
      autoStartInTrustedWorkspaces: claude?.autoStartInTrustedWorkspaces ?? false,
    },
    codex: {
      command: configured.codex?.command ?? "codex",
      args: configured.codex?.args ?? [],
    },
  };
}
