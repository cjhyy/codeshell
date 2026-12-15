/**
 * CronStore — persistence for cron jobs.
 *
 * Writes a single-file JSON snapshot of all jobs to `~/.code-shell/cron.json`
 * (global by default), so scheduled tasks survive a process restart. Uses the
 * same atomic tmp+rename write as FileRunStore so a crash mid-write can't
 * truncate the file and lose every job.
 *
 * Cross-process writes are serialized with a directory lock. Hosts that need
 * read-modify-write behavior should use mutate() so load + save happen under
 * the same lock and one process cannot overwrite another process's new job
 * with a stale in-memory snapshot.
 */

import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  mkdirSync,
  existsSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { validateJobTiming, type CronJob } from "./scheduler.js";
import { executionTargetKey, validateJobFields } from "./job-definition.js";
import { logger } from "../logging/logger.js";
import { CronStoreOwner } from "./store-owner.js";
import { CronTriggerJournal, type CronTrigger } from "./trigger-journal.js";
import { readBoundedDescriptor } from "../utils/bounded-file.js";
import { writeFileAtomic } from "../utils/file-mutex.js";
import { lockSync } from "../utils/lockfile.js";

interface CronSnapshot {
  version: 1;
  jobs: CronJob[];
}

const MAX_CRON_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CRON_JOBS = 4_096;
const SAFE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

function normalizeJob(value: unknown, strict: boolean): CronJob | undefined {
  const invalid = (field: string): undefined => {
    if (strict) throw new Error(`invalid cron job ${field}`);
    return undefined;
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("object");
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !SAFE_ID.test(raw.id) || raw.id.includes("..")) {
    return invalid("id");
  }
  if (
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    raw.name.length > 512 ||
    raw.name.includes("\0")
  ) {
    return invalid("name");
  }
  if (
    typeof raw.schedule !== "string" ||
    !raw.schedule.trim() ||
    raw.schedule.length > 512 ||
    raw.schedule.includes("\0")
  ) {
    return invalid("schedule");
  }
  if (
    typeof raw.prompt !== "string" ||
    !raw.prompt.trim() ||
    raw.prompt.length > 1024 * 1024 ||
    raw.prompt.includes("\0")
  ) {
    return invalid("prompt");
  }
  if (typeof raw.enabled !== "boolean") return invalid("enabled");
  if (!Number.isSafeInteger(raw.runCount) || (raw.runCount as number) < 0) {
    return invalid("runCount");
  }
  if (!Number.isSafeInteger(raw.createdAt) || (raw.createdAt as number) < 0) {
    return invalid("createdAt");
  }
  if (
    raw.cwd !== undefined &&
    (typeof raw.cwd !== "string" || raw.cwd.length > 32_768 || raw.cwd.includes("\0"))
  ) {
    return invalid("cwd");
  }
  for (const field of ["projectId", "rootId"] as const) {
    if (
      raw[field] !== undefined &&
      (typeof raw[field] !== "string" ||
        !(raw[field] as string) ||
        (raw[field] as string).length > 512 ||
        (raw[field] as string).includes("\0"))
    ) {
      return invalid(field);
    }
  }
  if (
    raw.timezone !== undefined &&
    (typeof raw.timezone !== "string" || raw.timezone.length > 128 || raw.timezone.includes("\0"))
  ) {
    return invalid("timezone");
  }
  if (
    raw.permissionLevel !== undefined &&
    raw.permissionLevel !== "read-only" &&
    raw.permissionLevel !== "workspace-write" &&
    raw.permissionLevel !== "full"
  ) {
    return invalid("permissionLevel");
  }
  if (raw.browser !== undefined && typeof raw.browser !== "boolean") return invalid("browser");
  for (const field of ["lastRun", "nextRun"] as const) {
    if (
      raw[field] !== undefined &&
      (!Number.isSafeInteger(raw[field]) || (raw[field] as number) < 0)
    ) {
      return invalid(field);
    }
  }
  for (const field of ["lastRunId", "resumeSessionId"] as const) {
    if (
      raw[field] !== undefined &&
      (typeof raw[field] !== "string" ||
        !(raw[field] as string) ||
        (raw[field] as string).length > 128 ||
        (raw[field] as string).includes("\0"))
    ) {
      return invalid(field);
    }
  }
  if (raw.once !== undefined && typeof raw.once !== "boolean") return invalid("once");
  for (const field of ["workspaceProfile", "modelKey"] as const) {
    if (raw[field] === undefined) continue;
    try {
      if (raw[field] === null) throw new Error("null");
      validateJobFields({ [field]: raw[field] });
    } catch {
      return invalid(field);
    }
  }
  let lastExecution: CronJob["lastExecution"];
  if (raw.lastExecution !== undefined) {
    const value = raw.lastExecution as NonNullable<CronJob["lastExecution"]>;
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof value.id !== "string" ||
      !SAFE_ID.test(value.id) ||
      value.id.includes("..") ||
      !["running", "completed", "failed", "cancelled", "interrupted"].includes(value.status) ||
      !Number.isSafeInteger(value.startedAt) ||
      value.startedAt < 0 ||
      (value.status === "running"
        ? value.finishedAt !== undefined
        : !Number.isSafeInteger(value.finishedAt) || value.finishedAt! < value.startedAt) ||
      (value.detail !== undefined &&
        (typeof value.detail !== "string" ||
          value.detail.length > 2000 ||
          value.detail.includes("\0")))
    )
      return invalid("lastExecution");
    lastExecution = {
      id: value.id,
      status: value.status,
      startedAt: value.startedAt,
      ...(value.finishedAt !== undefined ? { finishedAt: value.finishedAt } : {}),
      ...(value.detail !== undefined ? { detail: value.detail } : {}),
    };
  }
  let panelSource: CronJob["panelSource"];
  if (raw.panelSource !== undefined) {
    const value = raw.panelSource as CronJob["panelSource"];
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof value.appId !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,127}$/.test(value.appId) ||
      typeof value.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.revision)
    )
      return invalid("panelSource");
    panelSource = { appId: value.appId, revision: value.revision };
  }
  if (
    raw.creationKey !== undefined &&
    (typeof raw.creationKey !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(raw.creationKey))
  )
    return invalid("creationKey");
  if (
    raw.disabledReason !== undefined &&
    (typeof raw.disabledReason !== "string" || raw.disabledReason.length > 4_096)
  ) {
    return invalid("disabledReason");
  }

  let templateSource: CronJob["templateSource"];
  if (raw.templateSource !== undefined) {
    if (
      !raw.templateSource ||
      typeof raw.templateSource !== "object" ||
      Array.isArray(raw.templateSource)
    ) {
      return invalid("templateSource");
    }
    const source = raw.templateSource as Record<string, unknown>;
    if (
      typeof source.installKey !== "string" ||
      !source.installKey ||
      source.installKey.length > 512 ||
      typeof source.templateId !== "string" ||
      !source.templateId ||
      source.templateId.length > 512 ||
      typeof source.revision !== "string" ||
      !source.revision ||
      source.revision.length > 512 ||
      (source.pluginVersion !== undefined &&
        (typeof source.pluginVersion !== "string" || source.pluginVersion.length > 128))
    ) {
      return invalid("templateSource");
    }
    templateSource = {
      installKey: source.installKey,
      templateId: source.templateId,
      revision: source.revision,
      ...(typeof source.pluginVersion === "string" ? { pluginVersion: source.pluginVersion } : {}),
    };
  }

  try {
    validateJobTiming({
      schedule: raw.schedule,
      timezone: typeof raw.timezone === "string" ? raw.timezone : undefined,
      once: raw.once,
      runAt: raw.runAt,
      missedPolicy: raw.missedPolicy,
      catchUpUntil: raw.catchUpUntil,
    });
  } catch {
    return invalid("schedule");
  }

  return {
    id: raw.id,
    name: raw.name,
    schedule: raw.schedule,
    ...(typeof raw.runAt === "number" ? { runAt: raw.runAt } : {}),
    ...(raw.missedPolicy === "skip" || raw.missedPolicy === "fire-once"
      ? { missedPolicy: raw.missedPolicy }
      : {}),
    ...(typeof raw.catchUpUntil === "number" ? { catchUpUntil: raw.catchUpUntil } : {}),
    prompt: raw.prompt,
    enabled: raw.enabled,
    runCount: raw.runCount as number,
    createdAt: raw.createdAt as number,
    ...(typeof raw.lastRun === "number" ? { lastRun: raw.lastRun } : {}),
    ...(typeof raw.nextRun === "number" ? { nextRun: raw.nextRun } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.projectId === "string" ? { projectId: raw.projectId } : {}),
    ...(typeof raw.rootId === "string" ? { rootId: raw.rootId } : {}),
    ...(typeof raw.timezone === "string" ? { timezone: raw.timezone } : {}),
    ...(raw.permissionLevel === "read-only" ||
    raw.permissionLevel === "workspace-write" ||
    raw.permissionLevel === "full"
      ? { permissionLevel: raw.permissionLevel }
      : {}),
    ...(raw.browser === true ? { browser: true } : {}),
    ...(typeof raw.lastRunId === "string" ? { lastRunId: raw.lastRunId } : {}),
    ...(raw.once === true ? { once: true } : {}),
    ...(typeof raw.resumeSessionId === "string" ? { resumeSessionId: raw.resumeSessionId } : {}),
    ...(typeof raw.disabledReason === "string" ? { disabledReason: raw.disabledReason } : {}),
    ...(templateSource ? { templateSource } : {}),
    ...(panelSource ? { panelSource } : {}),
    ...(lastExecution ? { lastExecution } : {}),
    ...(typeof raw.creationKey === "string" ? { creationKey: raw.creationKey } : {}),
    ...(typeof raw.workspaceProfile === "string" ? { workspaceProfile: raw.workspaceProfile } : {}),
    ...(typeof raw.modelKey === "string" ? { modelKey: raw.modelKey } : {}),
  };
}

/**
 * Default global location. Mirrors FileRunStore's `~/.code-shell/...` layout.
 * An explicit `root` (a `~/.code-shell`-equivalent data root) overrides the
 * default; absent → today's behavior byte-for-byte.
 */
export function defaultCronStorePath(root?: string): string {
  return join(root ?? join(homedir(), ".code-shell"), "cron.json");
}

/** Only definition fields authorize a fire. Timing counters and Host receipts can
 * change while the same definition stays eligible. */
export function cronDefinitionKey(job: CronJob): string {
  return JSON.stringify([
    job.id,
    job.createdAt,
    job.name,
    job.prompt,
    job.schedule,
    job.timezone,
    job.runAt,
    job.once,
    job.missedPolicy,
    job.catchUpUntil,
    job.resumeSessionId,
    job.cwd,
    job.projectId,
    job.rootId,
    job.permissionLevel,
    job.creationKey,
    job.panelSource?.appId,
    job.panelSource?.revision,
    job.templateSource?.installKey,
    job.templateSource?.templateId,
    job.templateSource?.revision,
    job.templateSource?.pluginVersion,
    // Appended only when set so existing definitions keep their keys.
    ...(job.browser ? [job.browser] : []),
    ...executionTargetKey(job),
  ]);
}

export class CronStore {
  private readonly file: string;

  constructor(
    file?: string,
    private readonly options: { strictRead?: boolean; beforeCommit?: () => void } = {},
  ) {
    this.file = file ?? defaultCronStorePath();
  }

  schedulerOwner(lost: () => void, preference?: "desktop" | "serve"): CronStoreOwner {
    // Use the same parent and path checks as definition writes.
    this.prepareDirectory();
    return new CronStoreOwner(preference ? this.file + "." + preference : this.file, lost);
  }

  schedulerRevision(): string {
    try {
      const info = lstatSync(this.file, { bigint: true });
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  }

  claimTrigger(
    owner: CronStoreOwner | undefined,
    expected: CronJob,
    scheduledFor: number | null,
    lost: () => void,
  ) {
    const release = this.acquireStoreLock();
    try {
      if (owner && !owner.current()) return;
      const jobs = this.loadUnlocked();
      const job = jobs.find((row) => row.id === expected.id);
      if (!job || job.createdAt !== expected.createdAt || (scheduledFor !== null && !job.enabled))
        return;
      // A paused job can be run manually. A changed execution target, schedule
      // or permission tier must be readmitted using the new definition.
      if (cronDefinitionKey(job) !== cronDefinitionKey(expected)) return;
      this.options.beforeCommit?.();
      const journal = new CronTriggerJournal(this.file + ".triggers");
      // Manual runs stay on the initiating Host, and share this job lease with
      // the elected timer owner. An explicit Run Now cannot overlap a scheduled fire.
      const execution = journal.executionOwner(job.id, lost);
      if (!execution.acquire()) return;
      let trigger: CronTrigger | undefined;
      try {
        const admission = journal.claim(job, scheduledFor);
        if (!admission) return;
        if ("prior" in admission) {
          const prior = admission.prior;
          if (prior.status === "unknown") {
            job.enabled = false;
            job.disabledReason = "Previous one-shot execution outcome is unknown";
            job.lastExecution = {
              id: prior.id,
              status: "interrupted",
              startedAt: prior.startedAt,
              finishedAt: prior.updatedAt,
              detail: job.disabledReason,
            };
            this.saveUnlocked(jobs);
          } else this.saveUnlocked(jobs.filter((row) => row.id !== job.id));
          return;
        }
        expected.runCount = job.runCount;
        if (scheduledFor === null) expected.nextRun = job.nextRun;
        trigger = admission.start;
        return { trigger, execution };
      } finally {
        if (!trigger) execution.close();
      }
    } finally {
      release();
    }
  }

  recoverTrigger(jobId: string, id: string) {
    return new CronTriggerJournal(this.file + ".triggers").recover(jobId, id);
  }

  finishTrigger(record: CronTrigger, status: Parameters<CronTriggerJournal["finish"]>[1]) {
    const release = this.acquireStoreLock();
    try {
      this.options.beforeCommit?.();
      new CronTriggerJournal(this.file + ".triggers").finish(record, status);
    } finally {
      release();
    }
  }

  /** Load persisted jobs. Strict hosts reject corrupt snapshots; legacy callers tolerate them. */
  load(): CronJob[] {
    return this.loadUnlocked();
  }

  /**
   * Atomically load, mutate, and save jobs under the store lock. This is the
   * safe path for create/update/delete/pause/resume across the desktop main
   * process and the agent worker process.
   */
  mutate<T>(fn: (jobs: CronJob[]) => { jobs: CronJob[]; result: T }): {
    jobs: CronJob[];
    result: T;
  } {
    const release = this.acquireStoreLock();
    try {
      const current = this.loadUnlocked();
      const next = fn(current);
      this.options.beforeCommit?.();
      this.saveUnlocked(next.jobs);
      return next;
    } finally {
      release();
    }
  }

  /** Persist the full job set. Atomic: stage to .tmp, then rename. */
  save(jobs: CronJob[]): void {
    const release = this.acquireStoreLock();
    try {
      this.options.beforeCommit?.();
      this.saveUnlocked(jobs);
    } finally {
      release();
    }
  }

  private loadUnlocked(): CronJob[] {
    if (!this.options.strictRead && !existsSync(this.file)) return [];
    try {
      let raw: string;
      if (this.options.strictRead) {
        // Refuse links, directories and unbounded reads; validate the same open
        // descriptor that supplies the snapshot, not a previously stat'ed path.
        let fd: number;
        try {
          const info = lstatSync(this.file);
          if (!info.isFile() || info.isSymbolicLink()) throw new Error("unsafe cron store file");
          fd = openSync(
            this.file,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.size > MAX_CRON_FILE_BYTES)
            throw new Error("unsafe or oversized cron store file");
          const chunks: Buffer[] = [];
          let bytes = 0;
          while (bytes <= MAX_CRON_FILE_BYTES) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_CRON_FILE_BYTES + 1 - bytes));
            const count = readSync(fd, chunk, 0, chunk.length, null);
            if (count === 0) break;
            bytes += count;
            chunks.push(chunk.subarray(0, count));
          }
          if (bytes > MAX_CRON_FILE_BYTES) throw new Error("oversized cron store file");
          raw = Buffer.concat(chunks, bytes).toString("utf-8");
        } finally {
          closeSync(fd);
        }
      } else {
        // Legacy reads still follow links and tolerate damage, but never read
        // past the limit when the file grows after its size was checked.
        const fd = openSync(this.file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        try {
          const info = fstatSync(fd);
          if (!info.isFile()) throw new Error("cron store is not a regular file");
          if (info.size > MAX_CRON_FILE_BYTES)
            throw new Error("cron store exceeds the maximum file size");
          const bytes = readBoundedDescriptor(fd, MAX_CRON_FILE_BYTES, info.size + 1);
          if (!bytes) throw new Error("cron store exceeds the maximum file size");
          raw = bytes.toString("utf-8");
        } finally {
          closeSync(fd);
        }
      }
      const parsed = JSON.parse(raw) as CronSnapshot;
      if (!parsed || !Array.isArray(parsed.jobs)) {
        if (this.options.strictRead) throw new Error("invalid cron snapshot");
        return [];
      }
      if (this.options.strictRead && (parsed.version !== 1 || parsed.jobs.length > MAX_CRON_JOBS))
        throw new Error("unsupported or oversized cron snapshot");
      const jobs: CronJob[] = [];
      const ids = new Set<string>();
      const keys = new Set<string>();
      for (const value of parsed.jobs.slice(0, MAX_CRON_JOBS)) {
        const job = normalizeJob(value, !!this.options.strictRead);
        if (
          this.options.strictRead &&
          job &&
          (ids.has(job.id) || (job.creationKey !== undefined && keys.has(job.creationKey)))
        )
          throw new Error("duplicate cron job identity");
        if (!job || ids.has(job.id)) continue;
        ids.add(job.id);
        if (job.creationKey !== undefined) keys.add(job.creationKey);
        jobs.push(job);
      }
      return jobs;
    } catch (err) {
      if (this.options.strictRead) throw err;
      // Corrupt snapshot — log and start fresh rather than crashing startup.
      logger.warn("cron_store.load_failed", {
        cat: "cron",
        file: this.file,
        error: (err as Error).message,
      });
      return [];
    }
  }

  private saveUnlocked(jobs: CronJob[]): void {
    if (!Array.isArray(jobs) || jobs.length > MAX_CRON_JOBS) {
      throw new Error("cron store exceeds the maximum job count");
    }
    const normalized: CronJob[] = [];
    const ids = new Set<string>();
    const keys = new Set<string>();
    let estimatedBytes = 32;
    for (const value of jobs) {
      const job = normalizeJob(value, true)!;
      if (ids.has(job.id)) throw new Error(`duplicate cron job id: ${job.id}`);
      ids.add(job.id);
      if (this.options.strictRead && job.creationKey !== undefined && keys.has(job.creationKey))
        throw new Error("duplicate cron job creation key");
      if (job.creationKey !== undefined) keys.add(job.creationKey);
      estimatedBytes += Buffer.byteLength(JSON.stringify(job)) + 2;
      if (estimatedBytes > MAX_CRON_FILE_BYTES) {
        throw new Error("cron store exceeds the maximum file size");
      }
      normalized.push(job);
    }
    this.prepareDirectory();

    const snapshot: CronSnapshot = { version: 1, jobs: normalized };
    writeFileAtomic(this.file, JSON.stringify(snapshot, null, 2) + "\n", {
      mode: 0o600,
      createParent: false,
    });
  }

  private prepareDirectory(): string {
    const dir = dirname(this.file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.options.strictRead) {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("unsafe cron store directory");
    }
    if (process.platform !== "win32") chmodSync(dir, 0o700);
    return dir;
  }

  private acquireStoreLock(): () => void {
    const dir = this.prepareDirectory();
    const deadline = Date.now() + 1_000;
    let lastError: unknown;
    while (Date.now() <= deadline) {
      try {
        return lockSync(dir, {
          stale: 10_000,
          retries: 0,
        });
      } catch (err) {
        lastError = err;
        sleepSync(10);
      }
    }
    throw lastError;
  }
}

// Reused across calls — Atomics.wait only reads slot 0, which always stays 0,
// so a single shared buffer is safe and avoids per-call allocation in the
// lock-retry loop.
const SLEEP_SIGNAL = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_SIGNAL, 0, 0, ms);
}
