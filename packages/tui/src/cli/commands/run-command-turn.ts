import type { CommandContext, PreparedCommand } from "./registry.js";

/** Submit collected command input without reacquiring its existing query slot. */
export async function runCommandTurn(
  ctx: CommandContext,
  prompt: string,
  displayText: string,
  prepared: PreparedCommand,
) {
  if (prepared.controller.signal.aborted) return;
  if (ctx.runPreparedCommand) return ctx.runPreparedCommand(prompt, displayText, prepared);
  const result = await ctx.client.run(prompt, ctx.sessionId);
  if (prepared.controller.signal.aborted) return;
  await ctx.setSessionId(result.sessionId);
  return result;
}
