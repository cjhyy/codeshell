/**
 * automation/ — zero-environment-dependency scheduling module.
 *
 * Hosts (Electron main, future CLI server) load this module and inject their
 * own store + runner. The module imports nothing from Electron/Ink and makes
 * no GUI/TTY assumptions, so the same code runs in any host
 * (docs/automation-plan-2026-05-31.md, D1).
 */

import { CronScheduler, type CronJobLifecycleEvent } from "./scheduler.js";
import { bindCronToEngine, type CronRunner } from "./runner.js";
import type { SharedCronOptions } from "./shared-clock.js";
import type { CronStore } from "./store.js";
export { parsePluginAutomationInput } from "./plugin-input.js";

export interface StartAutomationDeps {
  /** Persistence backend (injected; module never picks a path itself). */
  store: CronStore;
  clock?: SharedCronOptions;
  runner: CronRunner;
  /** Installed before persisted jobs are restored and their timers are armed. */
  onJobEvent?: (event: CronJobLifecycleEvent) => void;
}

export interface AutomationHandle {
  scheduler: CronScheduler;
  /** Halt all timers and release the scheduler. Idempotent. */
  stop(): void;
}

/**
 * Wire a scheduler to a host-provided store + execution backend and restore
 * persisted jobs. Returns a handle the host keeps for its lifetime.
 */
export function startAutomation(deps: StartAutomationDeps): AutomationHandle {
  const scheduler = new CronScheduler(deps.store);
  bindCronToEngine(scheduler, deps.runner);
  scheduler.setJobEventListener(deps.onJobEvent);
  scheduler.startShared(deps.clock);
  return {
    scheduler,
    stop: () => scheduler.stopAll(),
  };
}

// Re-export the building blocks so hosts import everything from one place.
export {
  CronScheduler,
  cronScheduler,
  type CronExecutionOutcome,
  type CronJob,
  type CronJobLifecycleEvent,
} from "./scheduler.js";
export { CronStore, defaultCronStorePath } from "./store.js";
export {
  bindCronToEngine,
  cronRunOutcome,
  type CronRunner,
  type CronRunRequest,
  type CronRunResult,
} from "./runner.js";
export {
  isCronExpression,
  parseCronExpression,
  nextCronTime,
  type ParsedCron,
} from "./cron-expr.js";
export { validateSchedule, validateJobTiming } from "./scheduler.js";
export type {
  CronPermissionLevel,
  CronMissedPolicy,
  CronTemplateSource,
  CreateJobOptions,
  UpdateJobPatch,
} from "./scheduler.js";
export { resolveWritePolicy, wrapUntrustedInput, type WritePolicy } from "./write-policy.js";
export {
  runWriteJobInWorktree,
  type WriteJobGitOps,
  type RunWriteJobInput,
  type RunWriteJobResult,
} from "./write-run.js";
