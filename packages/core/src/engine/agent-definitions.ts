import { AgentDefinitionRegistry } from "../agent/agent-definition-registry.js";
import { pluginAgentDirs } from "../plugins/installer/loadPluginAgents.js";
import { userHome } from "../utils/paths.js";

/**
 * Load reusable sub-agent role definitions, merging:
 *   1. project-level  <cwd>/.code-shell/agents/*.md   (ships built-ins)
 *   2. user-level     ~/.code-shell/agents/*.md        (user wins on name)
 * Names in `disabledAgents` are filtered out so the LLM never sees them.
 */
export function loadAgentDefinitionsForCwd(
  cwd: string,
  disabledAgents: string[] = [],
  disabledPlugins: string[] = [],
): AgentDefinitionRegistry {
  // userHome() (not raw homedir(), which bun caches at process start and never
  // re-reads) so the user-agents dir honors a test's process.env.HOME override
  // and stays consistent with the rest of the codebase's home resolution.
  const home = userHome();
  // Increasing priority; loadFromDirs is last-dir-wins. ORDER ENCODES POLICY:
  // user (cross-project personal default, lowest) → plugins (reusable baseline)
  // → project (highest). A repo's in-tree agent therefore overrides a same-named
  // user agent. This REVERSES the previous user>project behavior (spec §7.2);
  // the descriptor's shadowedSources surfaces the override so the UI can warn.
  return AgentDefinitionRegistry.loadFromDirs(
    [
      { dir: `${home}/.code-shell/agents`, source: "user" },
      ...pluginAgentDirs(disabledPlugins),
      // No project context (no-project bucket): cwd is "". Skip the project
      // source rather than synthesizing "/.code-shell/agents" at the FS root,
      // which silently resolves to nothing and drops every project-level
      // (built-in) agent from the list.
      ...(cwd ? [{ dir: `${cwd}/.code-shell/agents`, source: "project" as const }] : []),
    ],
    disabledAgents,
  );
}
