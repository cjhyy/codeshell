import { visible } from "../../utils/terminal-text.js";
import chalk from "chalk";
import { resolveLLMConfigForTag, type LLMConfig } from "@cjhyy/code-shell-core";
import type { CronRunResult, CronScheduler } from "@cjhyy/code-shell-core/internal";

/** Run the tasks of this directory, and say at startup when they cannot be loaded. */
export function startScheduledTasks(scheduler: CronScheduler, cwd: string): void {
  scheduler.startShared({
    host: "tui",
    tuiCwd: cwd,
    accepts: (job) => !job.cwd || job.cwd === cwd,
  });
  try {
    scheduler.refreshShared();
  } catch (error) {
    // Only scheduled tasks wait: the scheduler keeps trying and starts them once it can.
    console.error(chalk.yellow(`Scheduled tasks are unavailable: ${visible((error as Error).message)}`));
  }
}

/** An explicitly scheduled connection must never fall back to the interactive one. */
export function scheduledConnection(
  live: Parameters<typeof resolveLLMConfigForTag>[0],
  target: string | undefined,
  pool: { has(key: string): boolean },
  interactive: () => LLMConfig,
): { llm: LLMConfig } | { failure: CronRunResult } {
  if (!target) return { llm: interactive() };
  const llm = resolveLLMConfigForTag(live, "text", target);
  if (!llm || llm.modelKey !== target || !pool.has(target)) {
    return {
      failure: {
        text: "",
        reason: "error",
        stop: { reason: `Scheduled model unavailable: ${target}` },
      },
    };
  }
  return { llm };
}
