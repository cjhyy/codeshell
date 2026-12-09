/**
 * Variables a Claude Code CLI that CodeShell starts must not inherit:
 *
 * - The markers of a surrounding Claude Code session, present when CodeShell was
 *   started from a Claude Code terminal. With them the CLI refuses to start
 *   nested, or labels its session with the parent's entrypoint instead of its own
 *   `sdk-*` one, and CodeShell's own runs would read as the owner's sessions.
 * - That session's bare mode.
 * - CodeShell's own bridge, Host MCP and trace plumbing, meant for another
 *   process. A runtime that needs a bridge token sets its own after these are
 *   dropped.
 */
export const CLAUDE_CHILD_DROPPED_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SIMPLE",
  "CODESHELL_CODEX_MCP_TOKEN",
  "CODE_SHELL_HOST_MCP_SERVERS",
  "CODESHELL_MODEL_TRACE_FD",
] as const;

/** A copy of `env` without {@link CLAUDE_CHILD_DROPPED_ENV}. */
export function withoutInheritedClaudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of CLAUDE_CHILD_DROPPED_ENV) delete copy[name];
  return copy;
}
