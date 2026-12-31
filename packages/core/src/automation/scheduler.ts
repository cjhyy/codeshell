/**
 * Cron scheduler — schedule and manage recurring or one-shot agent tasks.
 *
 * Supports simple cron-like intervals. Each job runs the Engine
 * with a predefined prompt on schedule.
 */

import { randomUUID } from "node:crypto";
import { cronDefinitionKey, type CronStore } from "./store.js";
import { SharedCronClock, type SharedCronOptions } from "./shared-clock.js";
import type { CronTrigger } from "./trigger-journal.js";
import { CronOwnerUnverifiedError, type CronStoreOwner } from "./store-owner.js";
import { logger } from "../logging/logger.js";
import { isCronExpression, parseCronExpression, nextCronTime } from "./cron-expr.js";
import { applyJobPatch, creationDefinition, validateJobFields } from "./job-definition.js";

/**
 * How late a cron-expression timer may fire and still be considered "on time".
 * A setTimeout that fires within this window of its scheduled instant runs
 * normally; one that fires later (the host slept through the scheduled time
 * and the timer fired on wake) is treated as a misfire — skipped and re-armed
 * to the next occurrence. 90s comfortably clears cron's 60s granularity plus
 * normal timer jitter, while still catching a multi-minute/hour sleep drift.
 */
const CRON_MISFIRE_GRACE_MS = 90_000;

/**
 * Largest delay a Node/Electron timer accepts (2^31 - 1 ms, ~24.8 days).
 *
 * Above this, `setTimeout` does not wait longer — it warns
 * (`TimeoutOverflowWarning`) and clamps the delay to **1ms**, so a long
 * schedule fired instantly instead of far in the future. `armAt()` sleeps in
 * chunks no larger than this.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Hard ceiling on a schedule interval: ~10 years. Anything beyond this is far
 * more likely a unit mistake (passing microseconds, or a raw epoch timestamp as
 * "milliseconds from now") than a real intent, and `nextRun` bookkeeping should
 * not silently carry a nonsense value.
 */
const MAX_SCHEDULE_INTERVAL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/**
 * True when a cron timer fired too far past its scheduled instant to be a
 * legitimate on-time run — i.e. the host slept through the scheduled time and
 * the timer fired on wake. Exported for unit testing the sleep/wake guard.
 */
export function isCronMisfire(scheduledFor: number, now: number): boolean {
  return now - scheduledFor > CRON_MISFIRE_GRACE_MS;
}

/** Permission tier a scheduled job runs under (Phase 5 enforces write tiers). */
export type CronPermissionLevel = "read-only" | "workspace-write" | "full";

/** Recovery policy for a missed absolute one-shot occurrence. */
export type CronMissedPolicy = "skip" | "fire-once";

/** Non-executable provenance for a job explicitly created from a plugin template. */
export interface CronTemplateSource {
  installKey: string;
  templateId: string;
  revision: string;
  pluginVersion?: string;
}

export interface CronJob {
  id: string;
  name: string;
  schedule: string; // cron expression, interval, or "once" when runAt is supplied
  /** Absolute epoch milliseconds. Requires once:true and schedule:"once". */
  runAt?: number;
  /** Missed absolute occurrences default to skip; recurring schedules are unaffected. */
  missedPolicy?: CronMissedPolicy;
  /** Inclusive epoch-ms cutoff required by fire-once; never earlier than runAt. */
  catchUpUntil?: number;
  prompt: string; // task prompt to run
  enabled: boolean;
  lastRun?: number;
  nextRun?: number;
  runCount: number;
  createdAt: number;
  /** Working directory the job runs in (the project it monitors/edits). */
  cwd?: string;
  /** Stable desktop project binding. Legacy jobs may omit both identifiers. */
  projectId?: string;
  /** Stable root within projectId. */
  rootId?: string;
  /** IANA timezone for cron-expression schedules (e.g. "Asia/Shanghai"). Default "UTC". */
  timezone?: string;
  /** Permission tier; defaults to read-only when unset. */
  permissionLevel?: CronPermissionLevel;
  /** True = a standalone run gets its own isolated browser tools. Unset = no browser. */
  browser?: boolean;
  /** Latest execution identity: RunStore run id, or the composing Host's receipt id. */
  lastRunId?: string;
  /** Host-owned durable checkpoint for the latest execution, not a replay instruction. */
  lastExecution?: {
    id: string;
    status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
    startedAt: number;
    finishedAt?: number;
    detail?: string;
  };
  /** True = one-shot (e.g. "in 10 minutes, do X once"): deleted once a run
   *  completes. After any other outcome it stays, disabled with the reason, and
   *  only runs again if its user enables it or runs it now. */
  once?: boolean;
  /** When set, the fired job RESUMES this codeshell chat session instead of
   *  starting a fresh one: the prompt is appended as a new user turn to that
   *  session (restored from disk if not in memory), carrying its transcript /
   *  goal / context. Unset = the default standalone behaviour (new session per
   *  fire). The host's executor honours this. */
  resumeSessionId?: string;
  /** Why the job was auto-disabled (set by `disableWithReason`), e.g. a resume
   *  target whose session no longer exists. Surfaced in the UI so a silently
   *  stopped job is explainable; cleared when the job is re-enabled. */
  disabledReason?: string;
  /**
   * Immutable provenance copied when a user instantiates a plugin template.
   * The job remains standalone if the plugin is later updated or uninstalled.
   */
  templateSource?: CronTemplateSource;
  /** Host-namespaced creation identity, unique among retained jobs. Immutable on update. */
  creationKey?: string;
  /** Immutable Panel package identity chosen by a project Host at creation. */
  panelSource?: { appId: string; revision: string };
  /** Saved digital human this task runs as. Unset = the project's default behaviour. */
  workspaceProfile?: string;
  /** Explicit model key override for each run. Unset = profile preference / default. */
  modelKey?: string;
}

/**
 * Job execution lifecycle event (see CronScheduler.setJobEventListener).
 * job_error carries the message `fire()` would otherwise swallow.
 */
export interface CronJobLifecycleEvent {
  type: "job_start" | "job_end" | "job_stopped" | "job_cancelled" | "job_error" | "job_missed";
  job: CronJob;
  durationMs?: number;
  reason?: string;
  error?: string;
  /** Stable identity reserved on disk before the executor starts. */
  triggerId?: string;
  /** Planned wall-clock instant that was skipped: the host woke too late, or see `reason`. */
  scheduledFor?: number;
  /** Time the scheduler observed the skipped occurrence. */
  observedAt?: number;
}

/** Optional semantic outcome returned by an executor after a non-throwing run. */
export interface CronExecutionOutcome {
  /** A host reports cancellation initiated outside the scheduler-owned signal. */
  cancelled?: boolean;
  /** The run ended before its work was done: it disabled the job, or it waits for a person. */
  stoppedReason?: string;
}

/** Optional metadata accepted by create(). */
export interface CreateJobOptions {
  runAt?: number;
  missedPolicy?: CronMissedPolicy;
  catchUpUntil?: number;
  cwd?: string;
  projectId?: string;
  rootId?: string;
  timezone?: string;
  permissionLevel?: CronPermissionLevel;
  browser?: boolean;
  once?: boolean;
  resumeSessionId?: string;
  templateSource?: CronTemplateSource;
  /** Host-namespaced creation identity, unique among retained jobs. Immutable on update. */
  creationKey?: string;
  panelSource?: CronJob["panelSource"];
  workspaceProfile?: string;
  modelKey?: string;
}

/** Fields editable via update(). Any omitted field is left unchanged. */
export interface UpdateJobPatch {
  runAt?: number;
  missedPolicy?: CronMissedPolicy;
  catchUpUntil?: number;
  name?: string;
  prompt?: string;
  schedule?: string;
  timezone?: string;
  cwd?: string;
  projectId?: string | null;
  rootId?: string | null;
  permissionLevel?: CronPermissionLevel;
  browser?: boolean;
  /** Existing Session to resume; null returns the job to standalone execution. */
  resumeSessionId?: string | null;
  /** Omitted keeps the saved digital human / model; null clears it. */
  workspaceProfile?: string | null;
  modelKey?: string | null;
}

export class CronScheduler {
  private jobs = new Map<string, CronJob>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Job ids with an execution currently in flight — prevents a tick from
   *  starting a second run of a job whose previous run hasn't finished. */
  private running = new Set<string>();
  /** In-flight runs keyed by job id: the AbortController that cancels the run,
   *  plus `done` — a promise that resolves when the run has FULLY settled
   *  (executor returned, including any post-abort bookkeeping like Engine's
   *  final saveState). The re-entrancy guard (`running`) ensures at most one
   *  run per job, so one entry per job id is sufficient. `abort(jobId)` trips
   *  the controller and returns `done` so callers can wait for the run to
   *  actually stop before acting (e.g. deleting its session dir without racing
   *  a final write that would recreate it). */
  private runningControllers = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  /** Jobs whose earlier run may still go on in another process, and nobody can tell. */
  private readonly unverified = new Map<string, { reason: string; reported: boolean }>();
  private onExecute?: (
    job: CronJob,
    signal: AbortSignal,
    triggerId?: string,
  ) => Promise<void | CronExecutionOutcome>;
  private definitionListener?: (id: string) => void;
  setDefinitionListener(listener?: (id: string) => void): void {
    this.definitionListener = listener;
  }
  private definitionChanged(id: string) {
    try {
      this.definitionListener?.(id);
    } catch {
      /* Projection observers cannot roll back a committed definition. */
    }
  }
  private onJobEvent?: (event: CronJobLifecycleEvent) => void;
  /** Optional persistence backend. When set, every create/delete/pause/resume
   *  writes the full job set to disk so jobs survive a restart. */
  private store?: CronStore;
  /** When false, the scheduler persists + tracks jobs but NEVER arms timers
   *  (so it can't execute). Used by the desktop agent worker, a separate
   *  process from the main process that owns execution. Default true. */
  private executionEnabled = true;
  private sharedClock?: SharedCronClock;
  private sharedConfigured = false;
  private sharedOptions?: SharedCronOptions;
  /** Reported once: a due one-shot asks every second, and a file can stay unreadable for hours. */
  private claimFailure?: string;

  /** Attach timers to the elected owner. Passive agent workers only read/write
   * definitions and never call this method. */
  startShared(options: SharedCronOptions = {}): void {
    if (!this.store || !this.onExecute)
      throw Error("Persisted automation requires a store and executor");
    if (this.sharedClock) return;
    this.sharedConfigured = true;
    this.sharedOptions = options;
    this.clearTimers();
    this.executionEnabled = true;
    const clock = new SharedCronClock(
      this.store,
      (first) => {
        if (first) options.onElected?.();
        this.loadJobs();
      },
      (lost) => {
        this.clearTimers();
        if (lost) for (const { controller } of this.runningControllers.values()) controller.abort();
      },
      options.host,
      options.tuiCwd,
    );
    this.sharedClock = clock;
    clock.start();
    if (clock.active) return;
    try {
      this.loadJobs({ arm: false });
    } catch {
      // The host starts without tasks. The clock keeps trying, and refreshShared()
      // and every list or change report why.
    }
  }

  /** Bring the shared clock up to date now. Throws while its tasks cannot be loaded. */
  refreshShared(): void {
    this.sharedClock?.refresh();
  }

  private get canArm(): boolean {
    return this.executionEnabled && (!this.sharedClock || this.sharedClock.active);
  }

  private accepts(job: CronJob): boolean {
    const options = this.sharedOptions;
    if (options?.host === "tui" && job.workspaceProfile) return false;
    if (
      (options?.host === "tui" || options?.host === "serve") &&
      (job.resumeSessionId || job.projectId || job.rootId || job.panelSource || job.creationKey)
    )
      return false;
    return options?.accepts?.(job) ?? true;
  }

  isTimerOwner(): boolean {
    return this.canArm && (!this.sharedClock || this.sharedClock.owner.current());
  }

  constructor(store?: CronStore) {
    this.store = store;
  }

  /**
   * Disable (or re-enable) timer arming / execution. A host that only needs to
   * persist + read jobs — never run them — calls setExecutionEnabled(false).
   * Stops any timers already armed when turning off.
   */
  setExecutionEnabled(enabled: boolean): void {
    this.executionEnabled = enabled;
    if (!enabled) this.stopAll();
    else if (this.sharedConfigured && !this.sharedClock) this.startShared(this.sharedOptions);
  }

  /** Attach (or replace) the persistence backend. Used to give the shared
   *  singleton a store at runtime startup without changing its identity. */
  setStore(store: CronStore): void {
    if (this.sharedClock) this.stopAll();
    this.sharedConfigured = false;
    this.sharedOptions = undefined;
    this.store = store;
  }

  setExecutor(
    fn: (
      job: CronJob,
      signal: AbortSignal,
      triggerId?: string,
    ) => Promise<void | CronExecutionOutcome>,
  ): void {
    this.onExecute = fn;
  }

  /**
   * Observe job execution lifecycle. A real execution emits job_start followed
   * by one terminal event; a sleep/wake skip emits job_missed without pretending
   * the job started. Hosts wire this to their notification surface so failures
   * and intentionally skipped occurrences are no longer silent.
   * Listener errors are swallowed; observation never affects scheduling.
   */
  setJobEventListener(listener: ((event: CronJobLifecycleEvent) => void) | undefined): void {
    this.onJobEvent = listener;
  }

  private emitJobEvent(event: CronJobLifecycleEvent): void {
    try {
      this.onJobEvent?.(event);
    } catch {
      /* observers must not affect the tick loop */
    }
  }

  /**
   * Abort the in-flight run of `jobId`, if any. Aborts the AbortSignal handed
   * to the executor (which Engine.run cooperates with — it resolves with
   * reason "aborted_streaming" rather than throwing). Returns false when the
   * job has no run currently in flight (already settled, never started, or
   * unknown id). The run's own finally block clears the controller, so a
   * settled run is a no-op here.
   */
  async abort(jobId: string): Promise<boolean> {
    const entry = this.runningControllers.get(jobId);
    if (!entry) return false;
    entry.controller.abort();
    // Wait for the run to fully settle (the executor's promise, incl. any
    // post-abort write) so callers don't race its teardown.
    await entry.done;
    return true;
  }

  /**
   * Restore persisted jobs and rebuild their timers. Call once at startup
   * after `setStore`. Recurring nextRun is recomputed forward from now.
   * Absolute one-shots retain runAt and apply their explicit missed policy.
   * Disabled jobs are restored without a timer.
   */
  /**
   * Reconcile in-memory jobs against the on-disk store (the store is the source
   * of truth). Safe to call repeatedly — used both at startup and as a periodic
   * re-sync when another process (e.g. the desktop agent worker) may have
   * created/deleted/changed jobs through the same store. Reconciliation:
   *   - jobs on disk but not in memory  → added (and armed if enabled)
   *   - jobs in memory but not on disk  → removed + timer cleared
   *   - jobs whose schedule/enabled/timezone differ → re-armed to match disk
   *   - unchanged enabled jobs with live timers → kept as-is, preserving nextRun
   *
   * Pass `{ arm: false }` in a host that must NOT execute jobs (the worker —
   * separate process from the one that owns execution); it still tracks +
   * persists but starts no timers, so jobs never run twice across processes.
   */
  loadJobs(opts?: { arm?: boolean }): void {
    if (!this.store) return;
    this.reconcileJobs(this.store.load(), opts);
  }

  private reconcileJobs(persisted: CronJob[], opts?: { arm?: boolean }): void {
    const mayArm = (opts?.arm ?? true) && this.canArm;
    const onDisk = new Map(persisted.map((j) => [j.id, j]));

    // 1. Drop in-memory jobs that no longer exist on disk (deleted elsewhere).
    for (const id of [...this.jobs.keys()]) {
      if (!onDisk.has(id)) {
        this.clearTimer(id);
        this.jobs.delete(id);
      }
    }

    // 2. Add or update jobs from disk.
    for (const job of persisted) {
      const prev = this.jobs.get(job.id);
      const arm = mayArm && this.accepts(job);

      if (!prev) {
        const observedAt = Date.now();
        const missedWhileStopped =
          arm &&
          this.canArm &&
          job.enabled &&
          job.runAt === undefined &&
          typeof job.nextRun === "number" &&
          isCronMisfire(job.nextRun, observedAt)
            ? job.nextRun
            : undefined;
        this.jobs.set(job.id, job);
        if (arm && job.enabled) {
          this.arm(job, true);
        } else {
          this.refreshNextRunForDisplay(job);
        }
        if (missedWhileStopped !== undefined) {
          this.persistRunStats(job);
          this.emitJobEvent({
            type: "job_missed",
            job,
            scheduledFor: missedWhileStopped,
            observedAt,
          });
        }
        continue;
      }

      const definitionChanged = this.jobDefinitionChanged(prev, job);
      const hasTimer = this.timers.has(job.id);

      if (!arm || !job.enabled) {
        // Disabled (or arm suppressed): ensure no stale timer survives a prior
        // enabled state. Keep the existing object identity so any in-flight
        // executor bookkeeping still points at the scheduler-visible job.
        this.mergeJobFromDisk(prev, job);
        if (hasTimer) this.clearTimer(job.id);
        this.refreshNextRunForDisplay(prev);
      } else if (definitionChanged || !hasTimer) {
        // New scheduling definition, or this process has no live timer (e.g.
        // after stopAll or when taking over from an arm:false worker): reset the
        // absolute phase from now and arm.
        this.mergeJobFromDisk(prev, job);
        this.arm(prev, !definitionChanged);
      } else {
        // Unchanged enabled job with a live timer: preserve the timer and the
        // absolute nextRun. Merge user-editable fields into the same object so
        // the existing timeout closure and scheduler.get(id) never diverge.
        this.mergeJobFromDisk(prev, job, { preserveNextRun: true });
      }
    }
  }

  private jobDefinitionChanged(prev: CronJob, next: CronJob): boolean {
    return (
      prev.schedule !== next.schedule ||
      prev.enabled !== next.enabled ||
      prev.timezone !== next.timezone ||
      prev.runAt !== next.runAt ||
      prev.missedPolicy !== next.missedPolicy ||
      prev.catchUpUntil !== next.catchUpUntil
    );
  }

  private mergeJobFromDisk(
    target: CronJob,
    source: CronJob,
    opts?: { preserveNextRun?: boolean },
  ): void {
    const preservedNextRun = target.nextRun;
    for (const key of Object.keys(target)) {
      if (!(key in source)) delete (target as any)[key];
    }
    Object.assign(target, source);
    if (opts?.preserveNextRun) {
      if (preservedNextRun === undefined) {
        delete target.nextRun;
      } else {
        target.nextRun = preservedNextRun;
      }
    }
  }

  /** Recompute nextRun without arming a timer (for display in disabled/no-arm hosts). */
  private refreshNextRunForDisplay(job: CronJob): void {
    if (job.runAt !== undefined) {
      job.nextRun = job.enabled ? job.runAt : undefined;
      return;
    }
    if (isCronExpression(job.schedule)) {
      const next = nextCronTime(
        parseCronExpression(job.schedule),
        job.timezone ?? "UTC",
        Date.now(),
      );
      job.nextRun = next ?? undefined;
    } else {
      try {
        job.nextRun = Date.now() + parseSchedule(job.schedule);
      } catch {
        job.nextRun = undefined;
      }
    }
  }

  private persist(): void {
    if (!this.store) return;
    try {
      this.store.save([...this.jobs.values()]);
    } catch {
      // Persistence is best-effort: an unwritable disk should not break the
      // in-memory scheduler. The store logs the failure.
    }
  }

  private persistRunStats(job: CronJob, superseded?: string): void {
    // No store → nothing to persist. (persist() would also no-op here.)
    if (!this.store) return;
    try {
      this.store.mutate((jobs) => {
        const idx = jobs.findIndex((j) => j.id === job.id && j.createdAt === job.createdAt);
        if (idx === -1) return { jobs, result: null };
        const next = [...jobs];
        next[idx] = {
          ...next[idx],
          lastRun: job.lastRun,
          ...(this.jobDefinitionChanged(next[idx], job) ? {} : { nextRun: job.nextRun }),
          runCount: job.runCount,
          ...(job.lastRunId !== undefined ? { lastRunId: job.lastRunId } : {}),
        };
        if (superseded && next[idx].lastExecution?.id === superseded)
          delete next[idx].lastExecution;
        return { jobs: next, result: null };
      });
    } catch {
      // Persistence is best-effort; missed UI metadata must not stop scheduling.
    }
  }

  create(name: string, schedule: string, prompt: string, opts?: CreateJobOptions): CronJob {
    validateJobFields({ name, schedule, prompt, ...opts });
    // Validate the schedule up front (interval or cron expr) so a bad string
    // surfaces at create time, not silently at the first missed tick.
    validateJobTiming({ ...opts, schedule });
    if (
      opts?.panelSource !== undefined &&
      (!opts.panelSource ||
        typeof opts.panelSource !== "object" ||
        Array.isArray(opts.panelSource) ||
        typeof opts.panelSource.appId !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,127}$/.test(opts.panelSource.appId) ||
        typeof opts.panelSource.revision !== "string" ||
        !/^[a-f0-9]{64}$/.test(opts.panelSource.revision))
    )
      throw new Error("automation panelSource must identify a reviewed Panel revision");
    if (
      opts?.creationKey !== undefined &&
      (typeof opts.creationKey !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(opts.creationKey))
    )
      throw new Error("automation creationKey must be a bounded opaque identity");
    const existingForKey = (jobs: CronJob[]): CronJob | undefined => {
      if (opts?.creationKey === undefined) return undefined;
      const matches = jobs.filter((job) => job.creationKey === opts.creationKey);
      if (matches.length > 1)
        throw new Error("automation creationKey has duplicate persisted jobs");
      const existing = matches[0];
      if (!existing) return undefined;
      if (creationDefinition(existing) !== creationDefinition({ ...opts, name, schedule, prompt }))
        throw new Error(
          "automation creationKey already belongs to a different definition; reload before updating",
        );
      // Replays never reset enabled state, counters, scheduling or provenance.
      return existing;
    };

    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        const existing = existingForKey(jobs);
        if (existing) return { jobs, result: existing };
        const id = randomUUID();
        const job: CronJob = {
          id,
          name,
          schedule,
          ...(opts?.runAt !== undefined ? { runAt: opts.runAt } : {}),
          ...(opts?.missedPolicy !== undefined ? { missedPolicy: opts.missedPolicy } : {}),
          ...(opts?.catchUpUntil !== undefined ? { catchUpUntil: opts.catchUpUntil } : {}),
          prompt,
          enabled: true,
          runCount: 0,
          createdAt: Date.now(),
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
          ...(opts?.rootId !== undefined ? { rootId: opts.rootId } : {}),
          ...(opts?.timezone !== undefined ? { timezone: opts.timezone } : {}),
          ...(opts?.permissionLevel !== undefined ? { permissionLevel: opts.permissionLevel } : {}),
          ...(opts?.browser === true ? { browser: true } : {}),
          ...(opts?.once === true ? { once: true } : {}),
          ...(opts?.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
          ...(opts?.workspaceProfile !== undefined
            ? { workspaceProfile: opts.workspaceProfile }
            : {}),
          ...(opts?.modelKey !== undefined ? { modelKey: opts.modelKey } : {}),
          ...(opts?.workspaceProfile !== undefined
            ? { workspaceProfile: opts.workspaceProfile }
            : {}),
          ...(opts?.modelKey !== undefined ? { modelKey: opts.modelKey } : {}),
          ...(opts?.templateSource !== undefined ? { templateSource: opts.templateSource } : {}),
          ...(opts?.creationKey !== undefined ? { creationKey: opts.creationKey } : {}),
          ...(opts?.panelSource !== undefined ? { panelSource: { ...opts.panelSource } } : {}),
        };
        this.refreshNextRunForDisplay(job);
        return { jobs: [...jobs, job], result: job };
      });
      this.reconcileJobs(tx.jobs);
      this.definitionChanged(tx.result.id);
      return this.jobs.get(tx.result.id) ?? tx.result;
    }

    const existing = existingForKey([...this.jobs.values()]);
    if (existing) return existing;
    const id = randomUUID();
    const job: CronJob = {
      id,
      name,
      schedule,
      ...(opts?.runAt !== undefined ? { runAt: opts.runAt } : {}),
      ...(opts?.missedPolicy !== undefined ? { missedPolicy: opts.missedPolicy } : {}),
      ...(opts?.catchUpUntil !== undefined ? { catchUpUntil: opts.catchUpUntil } : {}),
      prompt,
      enabled: true,
      runCount: 0,
      createdAt: Date.now(),
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts?.rootId !== undefined ? { rootId: opts.rootId } : {}),
      ...(opts?.timezone !== undefined ? { timezone: opts.timezone } : {}),
      ...(opts?.permissionLevel !== undefined ? { permissionLevel: opts.permissionLevel } : {}),
      ...(opts?.browser === true ? { browser: true } : {}),
      ...(opts?.once === true ? { once: true } : {}),
      ...(opts?.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts?.workspaceProfile !== undefined ? { workspaceProfile: opts.workspaceProfile } : {}),
      ...(opts?.modelKey !== undefined ? { modelKey: opts.modelKey } : {}),
      ...(opts?.templateSource !== undefined ? { templateSource: opts.templateSource } : {}),
      ...(opts?.creationKey !== undefined ? { creationKey: opts.creationKey } : {}),
      ...(opts?.panelSource !== undefined ? { panelSource: { ...opts.panelSource } } : {}),
    };

    this.jobs.set(id, job);
    this.arm(job);
    this.persist();
    this.definitionChanged(id);
    return job;
  }

  /** Optional synchronous guard runs on the current record while holding the store lock.
   * It must not perform store I/O or re-enter the scheduler. Throw to reject a stale owner.
   * The same contract applies to pause/resume/update guards below.
   */
  delete(id: string, assertCurrent?: (job: Readonly<CronJob>) => void): boolean {
    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        const job = jobs.find((j) => j.id === id);
        if (job) assertCurrent?.(job);
        const next = jobs.filter((j) => j.id !== id);
        return { jobs: next, result: next.length !== jobs.length };
      });
      this.reconcileJobs(tx.jobs);
      if (tx.result) this.definitionChanged(id);
      return tx.result;
    }

    const job = this.jobs.get(id);
    if (job) assertCurrent?.(job);
    this.clearTimer(id);
    const deleted = this.jobs.delete(id);
    if (deleted) {
      this.persist();
      this.definitionChanged(id);
    }
    return deleted;
  }

  list(): CronJob[] {
    return [...this.jobs.values()];
  }

  get(id: string): CronJob | undefined {
    return this.jobs.get(id);
  }

  pause(id: string, assertCurrent?: (job: Readonly<CronJob>) => void): boolean {
    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        let changed = false;
        const next = jobs.map((j) => {
          if (j.id !== id) return j;
          assertCurrent?.(j);
          changed = true;
          return { ...j, enabled: false };
        });
        return { jobs: next, result: changed };
      });
      this.reconcileJobs(tx.jobs);
      if (tx.result) this.definitionChanged(id);
      return tx.result;
    }

    const job = this.jobs.get(id);
    if (!job) return false;
    assertCurrent?.(job);
    job.enabled = false;
    this.clearTimer(id);
    this.persist();
    this.definitionChanged(id);
    return true;
  }

  /**
   * Auto-disable a job and record WHY (e.g. its resume target session was
   * deleted). Unlike `delete`, the job is retained (enabled=false) so the user
   * can see it stopped and its reason in the UI, then delete or re-point it.
   * Mirrors `pause` but also stamps `disabledReason`. Idempotent-safe: a
   * subsequent `resume()` clears the reason.
   */
  /**
   * Capture the definition a run starts from (call before awaiting the run;
   * the live job object is updated in place). The returned stop permanently
   * disables the job only while that definition is still current: a stop that
   * arrives after the job was rebound, retargeted or narrowed belongs to the
   * old definition and must not disable the new one.
   */
  definitionStop(job: Readonly<CronJob>): (reason: string) => boolean {
    const id = job.id;
    const definition = cronDefinitionKey(job as CronJob);
    return (reason) =>
      this.disableWithReason(
        id,
        reason,
        (current) => cronDefinitionKey(current as CronJob) === definition,
      );
  }

  disableWithReason(
    id: string,
    reason: string,
    matches?: (job: Readonly<CronJob>) => boolean,
  ): boolean {
    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        let changed = false;
        const next = jobs.map((j) => {
          if (j.id !== id || (matches && !matches(j))) return j;
          changed = true;
          return { ...j, enabled: false, disabledReason: reason };
        });
        return { jobs: next, result: changed };
      });
      this.reconcileJobs(tx.jobs);
      if (tx.result) this.definitionChanged(id);
      return tx.result;
    }

    const job = this.jobs.get(id);
    if (!job || (matches && !matches(job))) return false;
    job.enabled = false;
    job.disabledReason = reason;
    this.clearTimer(id);
    this.persist();
    this.definitionChanged(id);
    return true;
  }

  resume(id: string, assertCurrent?: (job: Readonly<CronJob>) => void): boolean {
    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        let changed = false;
        const next = jobs.map((j) => {
          if (j.id !== id) return j;
          assertCurrent?.(j);
          changed = true;
          const job = { ...j, enabled: true, disabledReason: undefined };
          this.refreshNextRunForDisplay(job);
          return job;
        });
        return { jobs: next, result: changed };
      });
      this.reconcileJobs(tx.jobs);
      if (tx.result) this.definitionChanged(id);
      return tx.result;
    }

    const job = this.jobs.get(id);
    if (!job) return false;
    assertCurrent?.(job);
    job.enabled = true;
    job.disabledReason = undefined;
    this.arm(job);
    this.persist();
    this.definitionChanged(id);
    return true;
  }

  /**
   * Edit an existing job's fields (name/prompt/schedule/timezone/cwd/
   * permissionLevel) without recreating it. A changed schedule is validated up
   * front (throws on invalid, leaving the job untouched), then the timer is
   * re-armed so the new schedule takes effect immediately. Enabled state is
   * preserved — a paused job stays paused (no timer). Returns the updated job,
   * or null if the id is unknown.
   */
  update(
    id: string,
    patch: UpdateJobPatch,
    assertCurrent?: (job: Readonly<CronJob>) => void,
  ): CronJob | null {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("automation update patch must be an object");
    }
    validateJobFields(patch);
    // Optional fields explicitly set to undefined have the same meaning as
    // omitted fields, including when validating the resulting definition.
    patch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    if (this.store) {
      const tx = this.store.mutate((jobs) => {
        let updated: CronJob | null = null;
        const next = jobs.map((j) => {
          if (j.id !== id) return j;
          assertCurrent?.(j);
          const job = { ...j };
          this.assertBindingEditable(job, patch);

          validateJobTiming({ ...job, ...patch });
          const scheduleChanged = this.jobDefinitionChanged(job, { ...job, ...patch } as CronJob);

          applyJobPatch(job, patch);
          if (scheduleChanged) this.refreshNextRunForDisplay(job);
          updated = job;
          return job;
        });
        return { jobs: next, result: updated };
      });
      this.reconcileJobs(tx.jobs);
      if (tx.result) this.definitionChanged(id);
      return tx.result ? (this.jobs.get(id) ?? tx.result) : null;
    }

    const job = this.jobs.get(id);
    if (!job) return null;
    assertCurrent?.(job);
    this.assertBindingEditable(job, patch);

    // Validate a new schedule/timezone BEFORE mutating anything.
    validateJobTiming({ ...job, ...patch });
    const scheduleChanged = this.jobDefinitionChanged(job, { ...job, ...patch } as CronJob);

    applyJobPatch(job, patch);

    // Re-arm only when the schedule definition changed, or when an enabled job
    // has no live timer to preserve. Ordinary field edits keep the absolute
    // nextRun so they do not push an interval job back.
    if (job.enabled) {
      if (scheduleChanged || !this.timers.has(id)) this.arm(job);
    } else {
      this.clearTimer(id);
      this.refreshNextRunForDisplay(job);
    }
    this.persist();
    this.definitionChanged(id);
    return job;
  }

  private assertBindingEditable(job: CronJob, patch: UpdateJobPatch): void {
    const bindingChanged =
      (patch.resumeSessionId !== undefined &&
        (patch.resumeSessionId ?? null) !== (job.resumeSessionId ?? null)) ||
      (patch.cwd !== undefined && patch.cwd !== job.cwd) ||
      (patch.projectId !== undefined && (patch.projectId ?? null) !== (job.projectId ?? null)) ||
      (patch.rootId !== undefined && (patch.rootId ?? null) !== (job.rootId ?? null)) ||
      (patch.workspaceProfile !== undefined &&
        (patch.workspaceProfile ?? null) !== (job.workspaceProfile ?? null)) ||
      (patch.modelKey !== undefined && (patch.modelKey ?? null) !== (job.modelKey ?? null));
    if (bindingChanged && this.running.has(job.id)) {
      throw new Error(
        "automation is running; wait for it to finish before changing its Session or workspace binding",
      );
    }
  }

  stopAll(): void {
    this.clearTimers();
    if (this.sharedClock) {
      this.executionEnabled = false;
      const runs = [...this.runningControllers.values()].map(({ done }) => done);
      this.sharedClock.close(runs.length ? Promise.all(runs).then(() => {}) : undefined);
      this.sharedClock = undefined;
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  /**
   * Fire a job immediately, out of band of its schedule (the "Run now" button).
   * Respects the re-entrancy guard (no-op if a run is already in flight) and
   * does not disturb the existing timer. Returns false if the id is unknown.
   * Throws when nobody can tell whether another process still runs the job.
   */
  runNow(id: string, assertCurrent?: (job: Readonly<CronJob>) => void): boolean {
    if (assertCurrent && this.store) this.loadJobs();
    const job = this.jobs.get(id);
    if (!job) return false;
    assertCurrent?.(job);
    if (!this.executionEnabled || (this.sharedConfigured && !this.sharedClock)) return false;
    // Run-stat bookkeeping is shared with scheduled fires; nextRun is left as-is
    // (a manual run shouldn't shift the next scheduled occurrence). force=true
    // so a paused job can still be run on demand.
    const run = this.fire(job, () => {}, true);
    return this.sharedConfigured ? run !== false : true;
  }

  /**
   * Arm a job's timer from its current definition. This intentionally resets
   * the absolute phase (interval: now+interval; cron: next matching wall-clock
   * instant), so reconcileJobs preserves unchanged live timers instead of
   * calling arm() repeatedly.
   */
  private arm(job: CronJob, restorePhase = false): void {
    this.clearTimer(job.id);
    if (!this.accepts(job)) return;
    if (job.runAt !== undefined) {
      this.armAbsoluteOnce(job);
      return;
    }
    if (isCronExpression(job.schedule)) {
      // Compute nextRun for display even when execution is disabled.
      const cron = parseCronExpression(job.schedule);
      const next = nextCronTime(cron, job.timezone ?? "UTC", Date.now());
      job.nextRun = next ?? undefined;
      if (!this.canArm) return;
      this.armCron(job);
    } else {
      const intervalMs = parseSchedule(job.schedule);
      const now = Date.now();
      const nextRun =
        restorePhase && this.sharedClock && typeof job.nextRun === "number" && job.nextRun > now
          ? job.nextRun
          : now + intervalMs;
      job.nextRun = nextRun;
      if (!this.canArm) return;
      this.armInterval(job, intervalMs, nextRun);
    }
  }

  /** Absolute one-shots never derive their target from startup or resume time. */
  private armAbsoluteOnce(job: CronJob): void {
    const scheduledFor = job.runAt!;
    job.nextRun = scheduledFor;
    this.unverified.delete(job.id);
    if (!this.canArm || this.running.has(job.id)) return;
    // A cold restore/resume is a missed occurrence even inside the timer jitter
    // grace window. A live timer retains the normal on-time grace below.
    const now = Date.now();
    const missedOnArm = scheduledFor < now;
    const onDue = () => {
      if (!this.canArm || !job.enabled || !this.jobs.has(job.id)) return;
      if (!this.isTimerOwner()) return;
      const observedAt = Date.now();
      if (observedAt < scheduledFor) {
        this.armAbsoluteOnce(job);
        return;
      }
      const missed = missedOnArm || isCronMisfire(scheduledFor, observedAt);
      const expired = job.catchUpUntil !== undefined && observedAt > job.catchUpUntil;
      const reason = this.unverified.get(job.id)?.reason;
      if (expired || (missed && (reason || job.missedPolicy !== "fire-once"))) {
        job.nextRun = undefined;
        try {
          this.disableWithReason(
            job.id,
            reason ?? (expired ? "absolute occurrence expired" : "absolute occurrence missed"),
          );
        } catch (error) {
          // A timer has no caller to report to. The occurrence stays due until it is saved.
          logger.warn("cron_scheduler.missed_not_saved", { jobId: job.id, error: String(error) });
          this.armAt(job.id, observedAt + 60_000, onDue);
          return;
        }
        this.emitJobEvent({
          type: "job_missed",
          job,
          scheduledFor,
          observedAt,
          ...(reason && { reason }),
        });
        return;
      }
      // Reuse the existing once lifecycle: persist stats, execute, then delete.
      // A manual execution may still hold the per-job lease during handover.
      const run = this.fire(
        job,
        () => {
          job.nextRun = undefined;
        },
        false,
        scheduledFor,
      );
      if (run === false && this.sharedClock && this.isTimerOwner() && job.enabled)
        this.armAt(job.id, Date.now() + 1000, onDue);
    };
    if (scheduledFor <= now) {
      // Defer recovery until reconciliation/create has finished installing all
      // records, so callbacks cannot recursively change its source snapshot.
      this.timers.set(
        job.id,
        setTimeout(() => {
          this.timers.delete(job.id);
          onDue();
        }, 0),
      );
    } else {
      this.armAt(job.id, scheduledFor, onDue);
    }
  }

  /**
   * Wait until an ABSOLUTE instant, in `setTimeout`-safe chunks.
   *
   * Node/Electron timers take a 32-bit signed delay: anything above
   * 2,147,483,647ms (~24.8 days) does NOT wait longer — it emits
   * `TimeoutOverflowWarning` and is coerced to **1ms**. A `30d` interval or a
   * monthly cron therefore fired almost immediately and then kept re-firing,
   * because the next absolute target was still out of range.
   *
   * So never hand a raw long delay to setTimeout. Sleep at most
   * MAX_TIMER_DELAY_MS at a time and re-check the clock; only run `onDue` once
   * the real instant has arrived. Chunked waiting also self-corrects for clock
   * drift and sleep/wake, since each hop recomputes from `Date.now()`.
   */
  private armAt(jobId: string, scheduledFor: number, onDue: () => void): void {
    const step = (): void => {
      const remaining = scheduledFor - Date.now();
      if (remaining <= 0) {
        this.timers.delete(jobId);
        if (this.isTimerOwner()) onDue();
        return;
      }
      const timer = setTimeout(step, Math.min(remaining, MAX_TIMER_DELAY_MS));
      this.timers.set(jobId, timer);
    };
    step();
  }

  private armInterval(job: CronJob, intervalMs: number, scheduledFor: number): void {
    job.nextRun = scheduledFor;
    this.armAt(job.id, scheduledFor, () => {
      const rearm = () => {
        if (!this.canArm || !job.enabled || !this.jobs.has(job.id)) return;
        this.armInterval(
          job,
          intervalMs,
          this.nextIntervalRunAfter(scheduledFor, intervalMs, Date.now()),
        );
      };
      // Interval jobs get the same misfire semantics cron already had: if we
      // wake far PAST the target (host slept through it), skip this occurrence
      // and re-arm on the next absolute slot instead of firing late.
      const observedAt = Date.now();
      if (isCronMisfire(scheduledFor, observedAt)) {
        rearm();
        this.persistRunStats(job);
        this.emitJobEvent({ type: "job_missed", job, scheduledFor, observedAt });
        return;
      }
      if (!this.fire(job, rearm, false, scheduledFor)) {
        rearm();
        this.reportUnverified(job, scheduledFor);
      }
    });
  }

  /** Skipping an occurrence is normal while the last run goes on. Say so, once, if nobody can tell. */
  private reportUnverified(job: CronJob, scheduledFor: number): void {
    const blocked = this.unverified.get(job.id);
    if (!blocked || blocked.reported) return;
    blocked.reported = true;
    this.emitJobEvent({
      type: "job_missed",
      job,
      scheduledFor,
      observedAt: Date.now(),
      reason: blocked.reason,
    });
  }

  private nextIntervalRunAfter(scheduledFor: number, intervalMs: number, now: number): number {
    let next = scheduledFor + intervalMs;
    if (next <= now) {
      next += (Math.floor((now - next) / intervalMs) + 1) * intervalMs;
    }
    return next;
  }

  private armCron(job: CronJob): void {
    const cron = parseCronExpression(job.schedule);
    const tz = job.timezone ?? "UTC";
    const next = nextCronTime(cron, tz, Date.now());
    if (next === null) {
      // Unsatisfiable within the search window — leave unscheduled.
      job.nextRun = undefined;
      return;
    }
    job.nextRun = next;
    const scheduledFor = next;
    this.armAt(job.id, scheduledFor, () => {
      // Misfire guard for sleep/wake drift. A setTimeout pauses while the host
      // sleeps, then fires the instant the machine wakes — which can be hours
      // off the scheduled wall-clock (observed: a `0 9 * * *` job running at
      // 06:56 because the Mac did a maintenance wake and the timer fired on
      // resume). If we wake too far PAST the scheduled instant, this is a
      // misfire: skip running and re-arm to the next correct occurrence rather
      // than running at the wrong time.
      const observedAt = Date.now();
      if (isCronMisfire(scheduledFor, observedAt)) {
        if (job.enabled) this.armCron(job);
        this.persistRunStats(job);
        this.emitJobEvent({ type: "job_missed", job, scheduledFor, observedAt });
        return;
      }
      const rearm = () => {
        // Re-arm for the following occurrence — but only if the job still
        // exists. A one-shot (once) job deletes itself in fire()'s finally,
        // so this closure must not resurrect it via a stale reference.
        if (this.canArm && job.enabled && this.jobs.has(job.id)) this.armCron(job);
      };
      if (!this.fire(job, rearm, false, scheduledFor)) {
        rearm();
        this.reportUnverified(job, scheduledFor);
      }
    });
  }

  private clearTimer(id: string): void {
    const t = this.timers.get(id);
    if (t) {
      clearTimeout(t);
      this.timers.delete(id);
    }
  }

  /**
   * Shared fire path for both schedule kinds. Re-entrancy guard, run-stat
   * bookkeeping, persistence, then the executor. `afterStats` updates nextRun
   * for the next occurrence. Returns false when the run was skipped by enabled
   * state or the re-entrancy guard, so one-shot timers can still schedule the
   * next absolute slot without starting overlapping executions.
   */
  private fire(
    job: CronJob,
    afterStats: () => void,
    force = false,
    scheduledFor: number | null = null,
  ): Promise<void> | false {
    if ((!job.enabled && !force) || !this.accepts(job)) return false;
    // Re-entrancy guard: if this job's previous run is still in flight
    // (onExecute slower than the interval), skip rather than stacking
    // overlapping executions that double-count runCount.
    if (this.running.has(job.id)) return false;
    const store = this.store;
    const clock = this.sharedClock;
    const controller = new AbortController();
    let claim: { trigger: CronTrigger; execution: CronStoreOwner } | undefined;
    if (clock && store) {
      try {
        claim = store.claimTrigger(force ? undefined : clock.owner, job, scheduledFor, () =>
          controller.abort(),
        );
        this.claimFailure = undefined;
      } catch (error) {
        const failure = String(error);
        if (failure !== this.claimFailure)
          logger.warn("cron_scheduler.claim_failed", { jobId: job.id, error: failure });
        this.claimFailure = failure;
        if (error instanceof CronOwnerUnverifiedError) {
          if (force) throw error;
          if (this.unverified.get(job.id)?.reason !== error.message)
            this.unverified.set(job.id, { reason: error.message, reported: false });
        }
      }
      if (!claim) return false;
      this.unverified.delete(job.id);
    }
    return this.executeFire(job, afterStats, scheduledFor, controller, store, claim);
  }

  private async executeFire(
    job: CronJob,
    afterStats: () => void,
    scheduledFor: number | null,
    controller: AbortController,
    store?: CronStore,
    claim?: { trigger: CronTrigger; execution: CronStoreOwner },
  ): Promise<void> {
    const trigger = claim?.trigger;
    this.running.add(job.id);
    // One in-flight entry per job. abort(jobId) trips `controller` (Engine.run
    // cooperates and resolves early) and awaits `done`, which we resolve in the
    // finally below once the run — including any post-abort write — has settled.
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    this.runningControllers.set(job.id, { controller, done });
    const definition = cronDefinitionKey(job);
    // A shared clock has a trigger journal. An unshared scheduler must keep
    // the original one-shot stopped locally if it could not save the outcome.
    const stopUnsavedOnce = () => {
      const current = this.jobs.get(job.id);
      if (claim || !job.once || !current || cronDefinitionKey(current) !== definition) return;
      current.enabled = false;
      this.clearTimer(job.id);
    };
    const startedAt = Date.now();
    const identity = trigger
      ? { triggerId: trigger.id, ...(scheduledFor !== null && { scheduledFor }) }
      : {};
    let terminal: CronJobLifecycleEvent;
    let status: "completed" | "failed" | "cancelled" | "stopped";
    try {
      const interrupted =
        job.lastExecution?.status === "interrupted" ? job.lastExecution.id : undefined;
      if (interrupted) delete job.lastExecution;
      job.lastRun = startedAt;
      job.runCount++;
      afterStats();
      this.persistRunStats(job, interrupted);
      this.emitJobEvent({ type: "job_start", job, ...identity });
      const outcome = await this.onExecute?.(job, controller.signal, trigger?.id);
      status =
        controller.signal.aborted || outcome?.cancelled
          ? "cancelled"
          : outcome?.stoppedReason
            ? "stopped"
            : "completed";
      terminal = {
        ...identity,
        type:
          controller.signal.aborted || outcome?.cancelled
            ? "job_cancelled"
            : outcome?.stoppedReason
              ? "job_stopped"
              : "job_end",
        job,
        durationMs: Date.now() - startedAt,
        ...(outcome?.stoppedReason ? { reason: outcome.stoppedReason } : {}),
      };
    } catch (err) {
      // Cancellation is an owner decision, not a job failure. A transport may
      // reject on AbortSignal instead of resolving, so classify from the
      // scheduler-owned signal on both terminal paths.
      status = controller.signal.aborted ? "cancelled" : "failed";
      terminal = {
        ...identity,
        type: controller.signal.aborted ? "job_cancelled" : "job_error",
        job,
        durationMs: Date.now() - startedAt,
        ...(controller.signal.aborted
          ? {}
          : { error: err instanceof Error ? err.message : String(err) }),
      };
    }
    try {
      if (claim && !claim.execution.current()) return;
      try {
        // Stopped before its outcome is on record: a one-shot that is enabled although it has one
        // was enabled again by its user, and only then may the next claim run it.
        if (job.once && status !== "completed" && this.store === store) {
          const cause = terminal.error ?? terminal.reason ?? "it was cancelled";
          this.disableWithReason(
            job.id,
            `This one-time task did not complete: ${cause.slice(0, 2_000)}`,
            (current) =>
              cronDefinitionKey(current as CronJob) === definition && !current.disabledReason,
          );
        }
        if (trigger) store!.finishTrigger(trigger, status);
      } catch (error) {
        // The next claim closes this trigger as unknown. The outcome is still known here.
        stopUnsavedOnce();
        logger.warn("cron_scheduler.outcome_not_saved", { jobId: job.id, error: String(error) });
      }
      this.emitJobEvent(terminal);
      if (this.store === store) {
        this.persistRunStats(job);
        if (job.once && status === "completed")
          this.delete(job.id, (current) => {
            if (cronDefinitionKey(current) !== definition)
              throw Error("One-shot definition changed during execution");
          });
      }
    } catch (error) {
      logger.warn("cron_scheduler.settlement_failed", { jobId: job.id, error: String(error) });
      stopUnsavedOnce();
    } finally {
      try {
        claim?.execution.close();
      } finally {
        this.running.delete(job.id);
        this.runningControllers.delete(job.id);
        resolveDone();
      }
    }
  }
}

/** Validate the complete persisted scheduling definition before accepting it. */
export function validateJobTiming(input: {
  schedule: string;
  timezone?: string;
  once?: unknown;
  runAt?: unknown;
  missedPolicy?: unknown;
  catchUpUntil?: unknown;
}): void {
  if (input.runAt === undefined) {
    if (input.missedPolicy !== undefined || input.catchUpUntil !== undefined) {
      throw new Error("automation missedPolicy and catchUpUntil require runAt");
    }
    validateSchedule(input.schedule, input.timezone);
    return;
  }
  const validInstant = (value: unknown): value is number =>
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000;
  if (!validInstant(input.runAt)) throw new Error("automation runAt must be epoch milliseconds");
  if (input.once !== true || input.schedule !== "once") {
    throw new Error('automation runAt requires once:true and schedule:"once"');
  }
  if (input.timezone !== undefined) new Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
  if (
    input.missedPolicy !== undefined &&
    input.missedPolicy !== "skip" &&
    input.missedPolicy !== "fire-once"
  ) {
    throw new Error("invalid automation missedPolicy");
  }
  if (
    input.catchUpUntil !== undefined &&
    (!validInstant(input.catchUpUntil) || input.catchUpUntil < input.runAt)
  ) {
    throw new Error("automation catchUpUntil must be epoch milliseconds at or after runAt");
  }
  if (input.missedPolicy === "fire-once" && input.catchUpUntil === undefined) {
    throw new Error("automation fire-once requires catchUpUntil");
  }
}

/** Validate a schedule string (interval or cron expr) without scheduling. Throws on invalid. */
export function validateSchedule(schedule: string, timezone?: string): void {
  // A supplied timezone must always be a real IANA zone, even for interval
  // schedules where it is currently display-only. Persisting inert garbage
  // would later become executable if the schedule is edited to cron.
  if (timezone !== undefined) {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  }
  if (isCronExpression(schedule)) {
    parseCronExpression(schedule); // throws on bad fields
    return;
  }
  parseSchedule(schedule); // throws on bad interval
}

/**
 * Parse a schedule string into milliseconds.
 * Supports: "30s", "5m", "1h", "1d", or raw (all-digit) milliseconds.
 *
 * Throws on anything else rather than silently falling back to a default —
 * a typo like "5mn" should surface as an error, not quietly schedule every
 * 10 minutes (review-2026-05-30).
 */
export function parseSchedule(schedule: string): number {
  // Reject anything that is not a finite, safe, in-range interval. Long values
  // are no longer an overflow hazard (armAt sleeps in chunks), but a value that
  // cannot survive arithmetic — beyond Number.MAX_SAFE_INTEGER, or an absurd
  // "10 years from now" — is a caller mistake, not a schedule. Failing here
  // keeps `nextRun` and the re-arm math meaningful.
  const accept = (ms: number): number => {
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_SCHEDULE_INTERVAL_MS) {
      throw new Error(
        `Invalid schedule: ${JSON.stringify(schedule)}. Interval must be between 1ms and ${MAX_SCHEDULE_INTERVAL_MS}ms (~10 years).`,
      );
    }
    return ms;
  };

  const match = schedule.match(/^(\d+)(s|m|h|d)$/);
  if (match) {
    const value = parseInt(match[1], 10);
    // A zero interval ("0s"/"0m"/…) → 0ms → setInterval(fn, 0) spins
    // continuously. Reject it (fall through to throw), matching the raw-ms
    // path's `> 0` guard and the "throw on bad input" contract.
    if (value > 0) {
      switch (match[2]) {
        case "s":
          return accept(value * 1000);
        case "m":
          return accept(value * 60 * 1000);
        case "h":
          return accept(value * 60 * 60 * 1000);
        case "d":
          return accept(value * 24 * 60 * 60 * 1000);
      }
    }
  }
  // Raw milliseconds — must be all digits and > 0 (parseInt would otherwise
  // accept "1500abc").
  if (/^\d+$/.test(schedule)) {
    const ms = parseInt(schedule, 10);
    if (ms > 0) return accept(ms);
  }

  throw new Error(
    `Invalid schedule: ${JSON.stringify(schedule)}. Use "30s"/"5m"/"1h"/"1d" or a positive number of milliseconds.`,
  );
}

export const cronScheduler = new CronScheduler();
