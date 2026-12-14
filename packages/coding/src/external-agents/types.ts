import type { SettingsManager } from "@cjhyy/code-shell-core/extension";

/** Permission profile for an external coding agent. */
export type ExternalAgentMode = "safe" | "dangerous";

export type ExternalAgentsSettings = NonNullable<
  ReturnType<SettingsManager["get"]>["externalAgents"]
>;

export type ClaudeCodeSettings = ExternalAgentsSettings[string];
export type CodexSettings = Pick<ClaudeCodeSettings, "command" | "args">;

export interface ResolvedClaudeCodeSettings {
  command: string;
  defaultMode: ExternalAgentMode;
  dangerousArgs: string[];
  trustedWorkspaces: string[];
  autoStartInTrustedWorkspaces: boolean;
}

export interface ResolvedCodexSettings {
  command: string;
  args: string[];
}

export interface ResolvedExternalAgentsConfig extends ExternalAgentsSettings {
  "claude-code": ResolvedClaudeCodeSettings;
  codex: ResolvedCodexSettings;
}
