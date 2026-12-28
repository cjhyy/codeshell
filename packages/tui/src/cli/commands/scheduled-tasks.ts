import { visible } from "../../utils/terminal-text.js";
import chalk from "chalk";
import type { CronScheduler } from "@cjhyy/code-shell-core/internal";

/** Run the tasks of this directory, and say at startup when they cannot be loaded. */
export function startScheduledTasks(scheduler: CronScheduler, cwd: string): void {
  scheduler.startShared({ host: "tui", accepts: (job) => !job.cwd || job.cwd === cwd });
  try {
    scheduler.refreshShared();
  } catch (error) {
    // Only scheduled tasks wait: the scheduler keeps trying and starts them once it can.
    console.error(chalk.yellow(`Scheduled tasks are unavailable: ${visible((error as Error).message)}`));
  }
}
