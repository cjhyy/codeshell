import type { PetRuleAccess } from "./mimi-rules-contract.js";
import { rm, stat } from "node:fs/promises";
import type { CronJob, CronScheduler } from "@cjhyy/code-shell-core/extension/host";
import type { PetNoticePowerEvents } from "./pet-notice-decision-hooks.js";
import { isScheduleRule, type ScheduleNoticeRule } from "./pet-rule-store.js";
import {
  dueAt,
  occurrenceDeadline,
  WAKE_DETAIL_MAX,
  type RuleWakeOutcome,
} from "./pet-schedule-rule.js";

/**
 * Executor of time-triggered rules (design §4.1 `schedule`, §10.1). The rule
 * table is the only record of WHEN; each rule's current occurrence is
 * projected into the core scheduler as one absolute one-shot job, which is a
 * rebuildable trigger and nothing more.
 *
 * - Job identity `mimi-follow-up:rule:<ruleId>:<version>:<occurrence>`: an
 *   edit (new version) or a repeating rule moving on (new occurrence) retires
 *   the old job, and a stale timer callback fails the durable claim. The
 *   `mimi-follow-up:` namespace is one older builds already keep away from
 *   automations: after a downgrade they neither list nor run these jobs as
 *   headless turns (they reject and delete them; this build rebuilds them).
 * - The claim is written before any effect; an effect that throws is
 *   recorded `unknown` and never retried; a claim that outlived its process
 *   is recovered as `unknown` at startup.
 * - Past-due occurrences are never handed to the core scheduler (it treats a
 *   cold start as a miss and its timers can sleep through a laptop's sleep):
 *   every reconcile — at start, on any rule change, on resume / unlock —
 *   handles them here. `fire-once` fires one catch-up inside the deadline,
 *   `skip` only within the scheduler's 90 s grace; a repeating rule replays
 *   at most its latest missed occurrence.
 */

/** Every Mimi schedule job, old and new, lives under this namespace. */
const NAMESPACE = "mimi-follow-up:";
const PREFIX = `${NAMESPACE}rule:`;
/** Keys an unreleased pre-review build of this scheduler used; retired like the old store's. */
const PRE_REVIEW_PREFIX = "mimi-rule:";
const KEY_PATTERN =
  /^mimi-follow-up:rule:(rule-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|system-(?:brief-morning|brief-evening|heartbeat|heartbeat-recheck|focus-organize)):(\d+):(\d+)$/u;
const JOB_PROMPT = "Mimi scheduled rule";
const JOB_NAME_MAX = 512;
/** The core scheduler's misfire grace: later than this, a `skip` occurrence is missed. */
export const MISFIRE_GRACE_MS = 90_000;
const MISSED_ONCE = "已错过约定时间或补发期限，未自动执行。请重新改期。";
const MISSED_REPEAT = "错过了一次（电脑睡眠或未运行），未补发；之后按时提醒。";
/** The daily Focus organize reminds no one: it organizes, next time at its time. */
const MISSED_ORGANIZE = "错过了一次（电脑睡眠或没在运行），之后按时整理。";

/** Mimi's own rules have no owner-written title; their jobs are named after what they do. */
const SYSTEM_TITLES: Readonly<Record<string, string>> = {
  "compose:morning": "Mimi 早报",
  "compose:evening": "Mimi 收工小结",
  "judge:heartbeat": "Mimi 心跳",
  organize: "Mimi 整理 Focus",
};

/** The core job's name for a rule's occurrence. */
export function scheduleRuleTitle(rule: Pick<ScheduleNoticeRule, "then">): string {
  const then = rule.then;
  if ("title" in then) return then.title.slice(0, JOB_NAME_MAX);
  if (then.mode === "organize") return SYSTEM_TITLES.organize!;
  return SYSTEM_TITLES[`${then.mode}:${then.mode === "compose" ? then.brief : then.kind}`]!;
}

export function ruleScheduleKey(id: string, version: number, occurrence: number): string {
  return `${PREFIX}${id}:${version}:${occurrence}`;
}

/** Jobs owned by Mimi's schedule rules (and the retired follow-up store's): not automations. */
export function isPetRuleScheduleJob(job: Pick<CronJob, "creationKey">): boolean {
  const key = job.creationKey ?? "";
  return key.startsWith(NAMESPACE) || key.startsWith(PRE_REVIEW_PREFIX);
}

/** A job of the follow-up store this replaced (or of a pre-review build), retired at startup. */
function isLegacyJob(job: Pick<CronJob, "creationKey">): boolean {
  return isPetRuleScheduleJob(job) && !job.creationKey!.startsWith(PREFIX);
}

export interface RuleScheduleDue {
  occurrence: number;
  /** Last instant the occurrence may still be delivered. */
  deadline: number;
  /** Stable identity of this occurrence (Notice dedupe key). */
  key: string;
}

export type PetCronAccess = {
  [K in "list" | "create" | "delete"]: (
    ...args: Parameters<CronScheduler[K]>
  ) => ReturnType<CronScheduler[K]> | Promise<ReturnType<CronScheduler[K]>>;
};
export interface PetRuleSchedulerDeps {
  rules: Pick<
    PetRuleAccess,
    "load" | "list" | "onChange" | "claimOccurrence" | "settleOccurrence" | "recoverClaims"
  >;
  scheduler(): PetCronAccess;
  /** Carry out one claimed occurrence (`remind` / `run-mimi`). Throwing records `unknown`. */
  fire(rule: ScheduleNoticeRule, due: RuleScheduleDue): Promise<RuleWakeOutcome>;
  /** Electron `powerMonitor`: occurrences slept through are handled on wake / unlock. */
  powerEvents?: Pick<PetNoticePowerEvents, "on" | "removeListener">;
  /** The old `follow-ups.json`, deleted at startup (its data is not migrated). */
  legacyFollowUpsPath?: string;
  now?: () => number;
  onError?(error: unknown): void;
  log?(event: string, data: Record<string, unknown>): void;
}

export class PetRuleScheduler {
  private reconcileTail: Promise<void> = Promise.resolve();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribe?: () => void;
  private started = false;
  private lifecycle = 0;
  private preparation?: Promise<void>;
  private repairTimer?: ReturnType<typeof setTimeout>;
  private repairDelay = 1_000;
  private offReason?: string;
  private legacyRetired = false;
  private readonly onPower = () => {
    void this.reconcile().catch((error) => this.deps.onError?.(error));
  };

  constructor(private readonly deps: PetRuleSchedulerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Load the rules and record surviving claims as `unknown`, before anything fires. */
  prepare(): Promise<void> {
    return (this.preparation ??= this.deps.rules
      .load()
      .then(async () => {
        await this.deps.rules.recoverClaims();
      })
      .catch((error) => {
        this.preparation = undefined;
        throw error;
      }));
  }

  /**
   * Start firing. Never throws for a store that cannot load: follow-ups then
   * stay off (logged) until it can, and the rest of the app starts normally.
   */
  async start(): Promise<void> {
    if (this.started) return;
    const lifecycle = this.lifecycle;
    try {
      await this.prepare();
    } catch (error) {
      // The same reason again and again is told once.
      if (this.offReason !== String(error)) {
        this.offReason = String(error);
        this.deps.log?.("pet.followUp.scheduler_off", { error: this.offReason });
        this.deps.onError?.(error);
      }
      if (lifecycle === this.lifecycle) this.retryLater(() => this.start());
      return;
    }
    if (lifecycle !== this.lifecycle || this.started) return;
    this.started = true;
    this.offReason = undefined;
    this.unsubscribe = this.deps.rules.onChange(() => {
      void this.reconcile().catch((error) => this.deps.onError?.(error));
    });
    this.deps.powerEvents?.on("resume", this.onPower);
    this.deps.powerEvents?.on("unlock-screen", this.onPower);
    await this.retireLegacy();
    await this.reconcile();
  }

  stop(): void {
    this.lifecycle++;
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.deps.powerEvents?.removeListener("resume", this.onPower);
    this.deps.powerEvents?.removeListener("unlock-screen", this.onPower);
    if (this.repairTimer) clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    // Callers of prepare/reconcile already own and report their failures.
    await Promise.allSettled([this.preparation, this.reconcileTail]);
    await this.idle();
  }

  /** Occurrences being carried out right now (tests and shutdown wait on them). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Retry a failed projection with backoff; claimed or settled occurrences never re-fire. */
  repairSoon(): void {
    if (this.started) this.retryLater(() => this.reconcile());
  }

  private retryLater(work: () => Promise<void>): void {
    if (this.repairTimer) return;
    this.repairTimer = setTimeout(() => {
      this.repairTimer = undefined;
      this.repairDelay = Math.min(30_000, this.repairDelay * 2);
      void work().catch((error) => this.deps.onError?.(error));
    }, this.repairDelay);
    this.repairTimer.unref?.();
  }

  /** Project future occurrences into jobs; handle past-due ones here. */
  reconcile(): Promise<void> {
    const next = this.reconcileTail
      .catch(() => undefined)
      .then(async () => {
        if (!this.started) return;
        const lifecycle = this.lifecycle;
        const scheduler = this.deps.scheduler();
        const now = this.now();
        const desired = new Map<string, ScheduleNoticeRule>();
        const rules = await this.deps.rules.list();
        if (lifecycle !== this.lifecycle) return;
        for (const rule of rules) {
          if (!isScheduleRule(rule) || rule.state !== "active" || rule.wake.status !== "scheduled")
            continue;
          if (dueAt(rule.wake) <= now) {
            this.track(this.handleDue(rule.id, rule.version, rule.wake.occurrence));
            continue;
          }
          desired.set(ruleScheduleKey(rule.id, rule.version, rule.wake.occurrence), rule);
        }
        const kept = new Set<string>();
        for (const job of await scheduler.list()) {
          if (lifecycle !== this.lifecycle) return;
          if (!job.creationKey?.startsWith(PREFIX)) continue;
          const rule = desired.get(job.creationKey);
          if (rule && !kept.has(job.creationKey) && this.matches(job, rule)) {
            kept.add(job.creationKey);
            continue;
          }
          await scheduler.delete(job.id);
        }
        for (const [key, rule] of desired) {
          if (lifecycle !== this.lifecycle) return;
          if (kept.has(key)) continue;
          await scheduler.create(scheduleRuleTitle(rule), "once", JOB_PROMPT, {
            once: true,
            ...this.timing(rule),
            creationKey: key,
          });
        }
      });
    const repaired = next
      .then(() => {
        this.repairDelay = 1_000;
      })
      .catch((error) => {
        this.repairSoon();
        throw error;
      });
    this.reconcileTail = repaired;
    return repaired;
  }

  /** A job came due (the runner routed it here). */
  async wake(job: Pick<CronJob, "creationKey">): Promise<void> {
    const parsed = KEY_PATTERN.exec(job.creationKey ?? "");
    if (!parsed) {
      if (isLegacyJob(job)) return;
      throw new Error("invalid schedule rule wake identity");
    }
    // Host cron can deliver before the first start. After stop, leave the
    // occurrence unclaimed until the next start reconciles the durable rules.
    if (this.lifecycle > 0 && !this.started) return;
    const lifecycle = this.lifecycle;
    await this.prepare();
    if (lifecycle !== this.lifecycle) return;
    const handling = this.handleDue(parsed[1]!, Number(parsed[2]), Number(parsed[3]));
    this.track(handling);
    await handling;
  }

  /** The scheduler skipped a job (slept through it): the same deadline rules decide. */
  missed(job: Pick<CronJob, "creationKey">): Promise<void> {
    return KEY_PATTERN.test(job.creationKey ?? "") ? this.wake(job) : Promise.resolve();
  }

  private timing(rule: ScheduleNoticeRule) {
    const runAt = dueAt(rule.wake);
    return {
      runAt,
      timezone: rule.when.timezone,
      missedPolicy: rule.when.missedPolicy,
      ...(rule.when.missedPolicy === "fire-once"
        ? { catchUpUntil: Math.max(runAt, occurrenceDeadline(rule.when, rule.wake.occurrence)) }
        : {}),
    };
  }

  private matches(job: CronJob, rule: ScheduleNoticeRule): boolean {
    const timing = this.timing(rule);
    return (
      job.enabled &&
      job.name === scheduleRuleTitle(rule) &&
      job.prompt === JOB_PROMPT &&
      job.schedule === "once" &&
      job.once === true &&
      job.runAt === timing.runAt &&
      job.timezone === timing.timezone &&
      job.missedPolicy === timing.missedPolicy &&
      job.catchUpUntil === timing.catchUpUntil &&
      job.resumeSessionId === undefined
    );
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((error) => this.deps.onError?.(error));
    this.inFlight.add(tracked);
    void tracked.finally(() => this.inFlight.delete(tracked));
  }

  /** Claim, then fire or record the miss. A stale or duplicate trigger claims nothing. */
  private async handleDue(id: string, version: number, occurrence: number): Promise<void> {
    const rule = await this.deps.rules.claimOccurrence(id, version, occurrence);
    if (!rule) return;
    const now = this.now();
    const due = dueAt(rule.wake);
    const deadline = Math.max(due, occurrenceDeadline(rule.when, occurrence));
    const skipped = rule.when.missedPolicy === "skip" && now - due > MISFIRE_GRACE_MS;
    if (now > deadline || skipped) {
      const repeating = rule.when.cron !== undefined;
      const missed = !repeating
        ? MISSED_ONCE
        : rule.then.mode === "organize"
          ? MISSED_ORGANIZE
          : MISSED_REPEAT;
      await this.deps.rules.settleOccurrence(
        id,
        occurrence,
        { status: "failed", detail: missed },
        // The latest occurrence still inside its own window gets the one catch-up.
        repeating && rule.when.missedPolicy === "fire-once"
          ? { nextAfter: now - (occurrenceDeadline(rule.when, occurrence) - occurrence) }
          : {},
      );
      return;
    }
    const key = ruleScheduleKey(id, version, occurrence);
    let outcome: RuleWakeOutcome;
    try {
      outcome = await this.deps.fire(rule, { occurrence, deadline, key });
    } catch (error) {
      // An exception after launch/send cannot prove that the effect did not occur.
      outcome = {
        status: "unknown",
        detail: `处理结果待核实，未自动重试：${String(error)}`.slice(0, WAKE_DETAIL_MAX),
      };
      this.deps.onError?.(error);
    }
    await this.deps.rules.settleOccurrence(id, occurrence, outcome);
  }

  /** Owner decision: old follow-up data is dropped, not migrated. Best effort, once. */
  private async retireLegacy(): Promise<void> {
    if (this.legacyRetired) return;
    this.legacyRetired = true;
    let jobs = 0;
    let file = false;
    try {
      const scheduler = this.deps.scheduler();
      for (const job of await scheduler.list()) {
        if (isLegacyJob(job) && (await scheduler.delete(job.id))) jobs += 1;
      }
      const path = this.deps.legacyFollowUpsPath;
      if (path) {
        const exists = await stat(path).then(
          () => true,
          () => false,
        );
        if (exists) {
          await rm(path, { force: true });
          file = true;
        }
      }
    } catch (error) {
      this.deps.log?.("pet.followUp.legacy_drop_failed", { error: String(error) });
    }
    if (jobs > 0 || file) this.deps.log?.("pet.followUp.legacy_dropped", { jobs, file });
  }
}
