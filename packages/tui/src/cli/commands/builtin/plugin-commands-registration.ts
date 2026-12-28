/**
 * Convert PluginCommand[] (from pluginCommandsLoader) to SlashCommand[]
 * registrable on the CommandRegistry. Each command's execute() reads
 * the body, expands CodeShell/CC/Codex placeholders, and stages the result via
 * ctx.setNextContext for the next non-empty chat message.
 */

import type { SlashCommand } from "../registry.js";
import {
  expandPluginCommandBody,
  scanPluginCommands,
  type PluginCommand,
} from "@cjhyy/code-shell-core";

function pluginCommandToSlash(pc: PluginCommand): SlashCommand {
  const usage = pc.argumentHint ? `/${pc.name} ${pc.argumentHint}` : `/${pc.name}`;
  return {
    name: `/${pc.name}`,
    description: pc.description || `Plugin command from ${pc.pluginName}`,
    usage,
    group: "advanced",
    execute: (arg, ctx) => {
      const expanded = expandPluginCommandBody(pc.body, arg ?? "");
      ctx.setNextContext(expanded);
      ctx.addStatus(
        `The prompt from ${pc.name} will accompany your next message in this session.`,
      );
    },
  };
}

/**
 * Returns the full list of SlashCommands derived from currently-installed
 * plugins. Caller registers them on the CommandRegistry.
 */
export function buildPluginSlashCommands(): SlashCommand[] {
  return scanPluginCommands().map(pluginCommandToSlash);
}
