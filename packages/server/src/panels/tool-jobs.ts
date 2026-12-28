import { PanelAuthorityUnreadableError } from "./bridge-contract.js";
import { panelExecutionGate, type PanelExecutionScope } from "./execution-gate.js";
import { createHash, randomUUID } from "node:crypto";
import { opendir } from "node:fs/promises";
import { uptime } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { killProcessGroup } from "@cjhyy/code-shell-core/extension";
import {
  parseProcessMark,
  processGroupMembers,
  processMarkStatus,
  type ProcessMark,
} from "@cjhyy/code-shell-core/internal";
import { groupStatus } from "./background-service-store.js";
import { ToolJobStorage, toolJobJson } from "./tool-jobs-storage.js";

export const toolJobLimits = Object.freeze({
  maxJobs: 2000,
  maxQueuedPerScope: 128,
  maxQueues: 512,
  maxQueueCatalogBytes: 4 * 1024 * 1024,
  maxConcurrent: 2,
  maxInputBytes: 2 * 1024 * 1024 + 8 * 1024,
  maxResultBytes: 2 * 1024 * 1024,
  maxRecordBytes: 4 * 1024 * 1024 + 32 * 1024,
  maxProgressBytes: 4 * 1024,
  maxExaminedEntries: 4096,
});
export interface ToolJobScope {
  appId: string;
  projectPath: string;
  revision: string;
}
/** Scope-owned scheduling; pausing stops admission to execution, not active processes. */
export interface ToolQueueState {
  revision: number;
  paused: boolean;
  maxConcurrent: number;
}
export interface ToolQueueWriteResult {
  saved: boolean;
  queue: ToolQueueState;
}
export interface ToolQueueUpdate {
  expectedRevision: number;
  paused: boolean;
  maxConcurrent: number;
}
interface StoredQueue extends ToolQueueState {
  scope: ToolJobScope;
}
const queueKey = (scope: ToolJobScope) => JSON.stringify(scopeValue(scope));
function queueState(value: ToolQueueState): ToolQueueState {
  if (
    !value ||
    typeof value.paused !== "boolean" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !Number.isSafeInteger(value.maxConcurrent) ||
    value.maxConcurrent < 1 ||
    value.maxConcurrent > toolJobLimits.maxConcurrent
  )
    throw new Error("Invalid tool queue state");
  return { revision: value.revision, paused: value.paused, maxConcurrent: value.maxConcurrent };
}
export interface ToolJobEntry {
  name: string;
  sha256: string;
}
/** Host-selected package identity, never supplied by the task request. */
export interface ToolJobPackage {
  version: string;
  packageDigest: string;
}
export interface ToolJobProgress {
  fraction?: number;
  stage?: string;
  message?: string;
}
export type ToolJobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";
export interface ToolJob {
  id: string;
  /** Caller-owned idempotency identity, returned with its authorized receipt. */
  requestKey?: string;
  scope: ToolJobScope;
  entry: ToolJobEntry;
  package?: ToolJobPackage;
  input: unknown;
  recovery: "manual" | "retry";
  status: ToolJobStatus;
  attempt: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  sequence: number;
  progress?: ToolJobProgress;
  error?: { code: string; message: string; retryable: boolean };
  result?: unknown;
}
export type ToolJobEvent = Omit<ToolJob, "input" | "result">;

export interface ToolJobRequest {
  entry: ToolJobEntry;
  input: unknown;
  recovery: "manual" | "retry";
  requestKey?: string;
}
export interface ToolJobContext {
  workDir: string;
  signal: AbortSignal;
  reportProgress(progress: ToolJobProgress): Promise<void>;
  /** Save which native process runs this job before letting it start work. */
  recordProcess(process: ProcessMark): Promise<void>;
}
export interface PanelToolJobServiceOptions {
  rootDir: string;
  /** Must settle only after the actual native process exits, including on abort. */
  execute(job: ToolJob, context: ToolJobContext): Promise<unknown>;
  /** Freeze authorized inputs into workDir; persist only relative names and safe JSON. */
  prepareInput?(
    scope: ToolJobScope,
    input: unknown,
    workDir: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  isAuthorized?(scope: ToolJobScope): boolean | Promise<boolean>;
  /** Resolve and inspect the authorized project package, including its full content digest. */
  describePackage?(scope: ToolJobScope): Promise<ToolJobPackage>;
  onEvent?(job: ToolJob): void;
  now?: () => number;
}
interface StoredJob extends ToolJob {
  version: 1;
  requestKey?: string;
  requestDigest: string;
  /** The native process of the current attempt, until its exit is confirmed. */
  process?: ProcessMark;
}
type PreparationOutcome = { job: ToolJob } | { error: unknown };

async function waitPreparation(result: Promise<PreparationOutcome>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    const outcome = signal
      ? await Promise.race([
          result,
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason ?? new Error("Tool request cancelled"));
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          }),
        ])
      : await result;
    signal?.throwIfAborted();
    if ("error" in outcome) throw outcome.error;
    return outcome.job;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

interface ActiveJob {
  controller: AbortController;
  done: Promise<void>;
}
const TERMINAL = new Set<ToolJobStatus>(["succeeded", "failed", "cancelled", "interrupted"]);
const STATUSES = new Set<ToolJobStatus>([...TERMINAL, "queued", "running", "cancelling"]);

function scopeValue(scope: ToolJobScope): ToolJobScope {
  if (
    !scope ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(scope.appId) ||
    typeof scope.projectPath !== "string" ||
    !isAbsolute(scope.projectPath) ||
    scope.projectPath.length > 4096 ||
    scope.projectPath.includes("\0") ||
    typeof scope.revision !== "string" ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(scope.revision)
  )
    throw new Error("tool jobs require a Host-bound app, workspace and revision");
  return { appId: scope.appId, projectPath: resolve(scope.projectPath), revision: scope.revision };
}
function sameScope(a: ToolJobScope, b: ToolJobScope, revision = true): boolean {
  return (
    a.appId === b.appId &&
    a.projectPath === b.projectPath &&
    (!revision || a.revision === b.revision)
  );
}
function entryValue(entry: ToolJobEntry): ToolJobEntry {
  if (
    !entry ||
    typeof entry.name !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(entry.name) ||
    typeof entry.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(entry.sha256)
  )
    throw new Error("invalid reviewed tool job entry");
  return { name: entry.name, sha256: entry.sha256 };
}
function progressValue(progress: ToolJobProgress): ToolJobProgress {
  if (!progress || typeof progress !== "object" || Array.isArray(progress))
    throw new Error("invalid tool job progress");
  if (
    progress.fraction !== undefined &&
    (!Number.isFinite(progress.fraction) || progress.fraction < 0 || progress.fraction > 1)
  )
    throw new Error("invalid tool job progress fraction");
  for (const [name, limit] of [
    ["stage", 100],
    ["message", 1000],
  ] as const)
    if (
      progress[name] !== undefined &&
      (typeof progress[name] !== "string" || progress[name]!.length > limit)
    )
      throw new Error("invalid tool job progress text");
  return toolJobJson(
    {
      ...(progress.fraction === undefined ? {} : { fraction: progress.fraction }),
      ...(progress.stage === undefined ? {} : { stage: progress.stage }),
      ...(progress.message === undefined ? {} : { message: progress.message }),
    },
    toolJobLimits.maxProgressBytes,
  );
}
function publicJob(job: StoredJob): ToolJob {
  const { version: _version, requestDigest: _requestDigest, process: _process, ...value } = job;
  return toolJobJson(value, toolJobLimits.maxRecordBytes);
}
function packageValue(value: ToolJobPackage): ToolJobPackage {
  if (
    !value ||
    typeof value.version !== "string" ||
    !value.version ||
    value.version.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(value.version) ||
    typeof value.packageDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.packageDigest)
  )
    throw new Error("Invalid tool job package identity");
  return { version: value.version, packageDigest: value.packageDigest };
}
function packageError(code: string, message: string, retryable = true): Error {
  return Object.assign(new Error(message), { code, retryable });
}
function storedValue(raw: unknown): StoredJob {
  const job = toolJobJson(raw, toolJobLimits.maxRecordBytes) as StoredJob;
  if (
    !job ||
    job.version !== 1 ||
    !/^[a-f0-9-]{36}$/.test(job.id) ||
    !STATUSES.has(job.status) ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 0 ||
    !Number.isSafeInteger(job.sequence) ||
    job.sequence < 0 ||
    !["manual", "retry"].includes(job.recovery) ||
    !/^[a-f0-9]{64}$/.test(job.requestDigest) ||
    !Number.isFinite(job.createdAt) ||
    !Number.isFinite(job.updatedAt)
  )
    throw new Error("invalid tool job record");
  job.scope = scopeValue(job.scope);
  job.entry = entryValue(job.entry);
  if (job.package !== undefined) job.package = packageValue(job.package);
  job.input = toolJobJson(job.input, toolJobLimits.maxInputBytes);
  if (job.result !== undefined) job.result = toolJobJson(job.result, toolJobLimits.maxResultBytes);
  if (job.progress) job.progress = progressValue(job.progress);
  if (job.process !== undefined) {
    job.process = parseProcessMark(job.process);
    if (!job.process) throw new Error("invalid tool job process");
  }
  if (
    job.error &&
    (typeof job.error.code !== "string" ||
      job.error.code.length > 100 ||
      typeof job.error.message !== "string" ||
      job.error.message.length > 2000 ||
      typeof job.error.retryable !== "boolean")
  )
    throw new Error("invalid tool job error");
  return job;
}

/** Allowance for clocks. The number of a process that ended does not return this soon either. */
const PROCESS_SLACK_MS = 5_000;

/**
 * What may still run of a tool and of the programs it had started. Windows has no groups to
 * look at; it ends a tool, and what the tool started through Node, along with their Host.
 */
async function leftInGroup(group: number): Promise<Array<{ pid: number; startedAt?: number }>> {
  if (groupStatus(group) === "dead") return [];
  const members = await processGroupMembers(group);
  return members.length ? members : [{ pid: group }];
}
/**
 * End a program that outlived the Host which started it, with everything it had started.
 * Returns the processes that may still be running; none means that all of them ended.
 */
async function endLeftoverProcess(mark: ProcessMark): Promise<number[]> {
  const status = processMarkStatus(mark);
  if (status === "unknown" || (status === "alive" && !mark.start)) return [mark.pid];
  if (status === "dead") {
    // Nothing outlives a restart of the computer.
    if (mark.at + PROCESS_SLACK_MS < Date.now() - uptime() * 1_000) return [];
    // Someone else has the pid now. It is only reused once the whole old group is gone.
    if (processMarkStatus({ pid: mark.pid, at: Date.now() }) !== "dead") return [];
    // The program itself is gone, but not always what it had started. A process that already
    // ran when the program was last seen shows that the group is still the same.
    const left = await leftInGroup(mark.pid);
    if (!left.some(({ startedAt = Infinity }) => startedAt <= mark.at + PROCESS_SLACK_MS))
      return left.map(({ pid }) => pid);
  }
  await killProcessGroup(mark.pid);
  return (await leftInGroup(mark.pid)).map(({ pid }) => pid);
}
function unconfirmedProcess(job: StoredJob, left: number[]): NonNullable<ToolJob["error"]> {
  const pids = left.slice(0, 5).join("、") + (left.length > 5 ? ` 等 ${left.length} 个` : "");
  return {
    code: "PROCESS_UNCONFIRMED",
    message: `上次启动的程序（进程 ${pids}）可能还在运行。请在程序结束或重启电脑后，再重试此任务。`,
    retryable: job.recovery === "retry",
  };
}

/** Durable generic orchestration. Native entry verification and execution are Host-injected. */
export class PanelToolJobService {
  private readonly storage: ToolJobStorage;
  private readonly jobs = new Map<string, StoredJob>();
  private readonly queues = new Map<string, StoredQueue>();
  private readonly active = new Map<string, ActiveJob>();
  private readonly preparing = new Map<
    string,
    {
      scope: ToolJobScope;
      controller: AbortController;
      done: Promise<void>;
      requestKey?: string;
      requestDigest: string;
      result: Promise<PreparationOutcome>;
    }
  >();
  private ready?: Promise<void>;
  private serial: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private pumping = false;
  /** Queued tasks whose settings cannot be read. They keep their place until the next look. */
  private readonly putOff = new Set<string>();
  private recheck?: ReturnType<typeof setTimeout>;
  private shutdownPromise?: Promise<void>;
  /** Jobs whose latest state is only in memory because storage refused it. */
  private readonly unsaved = new Set<string>();
  /** Queued jobs whose start storage refused; they wait for the next retry. */
  private readonly deferred = new Set<string>();
  private retryDelay = 0;
  private retryTimer?: NodeJS.Timeout;

  private readonly unregisterExecution: () => void;

  constructor(private readonly options: PanelToolJobServiceOptions) {
    this.storage = new ToolJobStorage(options.rootDir);
    this.unregisterExecution = panelExecutionGate.register(() => this.executionScopes());
  }
  private readonly listeners = new Set<{
    scope: ToolJobScope;
    send: (job: ToolJobEvent) => void;
  }>();

  /** Trusted Host subscription. Transports must recheck their viewer's authorization. */
  subscribe(rawScope: ToolJobScope, send: (job: ToolJobEvent) => void): () => void {
    const listener = { scope: scopeValue(rawScope), send };
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private executionScopes(): PanelExecutionScope[] {
    const held = (scope: ToolJobScope, label?: string): PanelExecutionScope => ({
      appId: scope.appId,
      projectPath: scope.projectPath,
      holder: { kind: "tool-job", ...(label ? { label } : {}) },
    });
    return [
      ...[...this.preparing.values()].map((item) => held(item.scope)),
      ...[...this.jobs.values()]
        .filter((job) => !TERMINAL.has(job.status) || this.active.has(job.id))
        .map((job) => held(job.scope, job.entry.name)),
    ];
  }
  activeCount(projectPath?: string): number {
    return this.executionScopes().filter(
      (scope) => !projectPath || scope.projectPath === resolve(projectPath),
    ).length;
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.serial.then(operation);
    this.serial = pending.catch(() => {});
    return pending;
  }
  private async authorize(scope: ToolJobScope): Promise<void> {
    if (this.options.isAuthorized && !(await this.options.isAuthorized(scope)))
      throw new Error("tool job owner is no longer authorized");
  }
  /** For a task that was already admitted: only a real refusal counts. */
  private stillAuthorized(scope: ToolJobScope): Promise<void> {
    return this.authorize(scope).catch((error) => {
      if (!(error instanceof PanelAuthorityUnreadableError)) throw error;
    });
  }
  private async describePackage(scope: ToolJobScope): Promise<ToolJobPackage | undefined> {
    if (!this.options.describePackage) return undefined;
    try {
      return packageValue(await this.options.describePackage(scope));
    } catch (error) {
      if (error instanceof PanelAuthorityUnreadableError) throw error;
      throw packageError("PACKAGE_UNAVAILABLE", "任务的项目安装包无法校验，请恢复原包后重试。");
    }
  }
  private async verifyPackage(job: ToolJob): Promise<void> {
    if (!job.package && !this.options.describePackage) return; // Legacy standalone embedders.
    if (!job.package)
      throw packageError(
        "PACKAGE_UNKNOWN",
        "旧任务未记录安装包版本，请检查输入并重新提交任务。",
        false,
      );
    const current = await this.describePackage(job.scope);
    if (!current) throw packageError("PACKAGE_UNAVAILABLE", "当前 Host 无法校验此任务的原安装包。");
    if (
      current.version !== job.package.version ||
      current.packageDigest !== job.package.packageDigest
    )
      throw packageError(
        "PACKAGE_CHANGED",
        "项目安装包与任务启动时不一致，请恢复原版本，或检查输入并创建新任务。",
      );
  }
  private readOnly(job: ToolJob, scope: ToolJobScope): boolean {
    return (
      job.scope.revision !== scope.revision || (!!this.options.describePackage && !job.package)
    );
  }
  /** A failed open is not remembered: the next use tries again. */
  initialize(): Promise<void> {
    if (!this.ready) {
      if (this.stopping) return Promise.reject(new Error("tool job service is shutting down"));
      this.ready = this.load().catch((error) => {
        this.ready = undefined;
        throw error;
      });
    }
    return this.ready;
  }
  private async load(): Promise<void> {
    await this.storage.initialize();
    try {
      const queues = await this.storage.readQueueCatalog(toolJobLimits.maxQueueCatalogBytes);
      if (!Array.isArray(queues) || queues.length > toolJobLimits.maxQueues)
        throw new Error("Invalid tool queue catalog");
      for (const raw of queues) {
        const scope = scopeValue(raw?.scope),
          key = queueKey(scope);
        if (this.queues.has(key)) throw new Error("Duplicate tool queue scope");
        this.queues.set(key, { scope, ...queueState(raw) });
      }
      const listing = await opendir(await this.storage.directory());
      let examined = 0;
      for await (const item of listing) {
        if (++examined > toolJobLimits.maxExaminedEntries)
          throw new Error("tool job storage entry limit exceeded");
        if (!item.isDirectory() || !/^[a-f0-9-]{36}$/.test(item.name)) continue;
        let job: StoredJob;
        try {
          const directory = await this.storage.directory(item.name);
          job = storedValue(
            await this.storage.read(join(directory, "job.json"), toolJobLimits.maxRecordBytes),
          );
          if (job.id !== item.name) continue;
        } catch {
          continue; /* One partial or invalid record cannot prevent other recovery. */
        }
        if (this.jobs.size >= toolJobLimits.maxJobs)
          throw new Error("tool job record limit exceeded");
        this.jobs.set(job.id, job);
      }
      await Promise.all([...this.jobs.values()].map((job) => this.recover(job)));
    } catch (error) {
      this.jobs.clear();
      this.queues.clear();
      await this.storage.close().catch(() => {});
      throw error;
    }
  }
  /** The Host that ran this job is gone; its program may not be. */
  private async recover(job: StoredJob): Promise<void> {
    if (TERMINAL.has(job.status) && !job.process) return;
    // That Host kept saving this record for as long as it saw the program run.
    if (job.process && !TERMINAL.has(job.status))
      job.process.at = Math.max(job.process.at, job.updatedAt);
    const left = job.process ? await endLeftoverProcess(job.process) : [];
    if (!left.length) delete job.process;
    if (!TERMINAL.has(job.status)) job.completedAt = this.now();
    job.status = "interrupted";
    job.updatedAt = this.now();
    job.sequence++;
    job.error = left.length
      ? unconfirmedProcess(job, left)
      : {
          code: "HOST_INTERRUPTED",
          message: "The previous Host stopped before this task completed.",
          retryable: job.recovery === "retry",
        };
    await this.save(job);
  }
  private async write(job: StoredJob): Promise<void> {
    await this.storage.write(job.id, job, toolJobLimits.maxRecordBytes);
    this.unsaved.delete(job.id);
  }
  /** Move to a state that must be on disk before anything acts on it. */
  private async commit(job: StoredJob): Promise<void> {
    job.updatedAt = this.now();
    job.sequence++;
    await this.write(job);
    this.publish(job);
  }
  /** Show a state that holds whether or not storage accepts it. Follow with save(). */
  private announce(job: StoredJob): void {
    job.updatedAt = this.now();
    job.sequence++;
    this.publish(job);
  }
  private async save(job: StoredJob): Promise<void> {
    try {
      await this.write(job);
    } catch {
      this.unsaved.add(job.id);
      this.retryLater();
    }
  }
  /** Storage refused a write. Try everything it held up again, less and less often. */
  private retryLater(): void {
    if (this.retryTimer || this.stopping) return;
    this.retryDelay = Math.min(Math.max(this.retryDelay * 2, 1_000), 30_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.deferred.clear();
      void this.exclusive(async () => {
        for (const id of [...this.unsaved]) {
          const job = this.jobs.get(id);
          if (job) await this.save(job);
          else this.unsaved.delete(id);
        }
      });
      this.schedule();
    }, this.retryDelay);
    this.retryTimer.unref();
  }
  /** Make a job state visible to readers and subscribers. */
  private publish(job: StoredJob): void {
    this.jobs.set(job.id, job);
    try {
      this.options.onEvent?.(publicJob(job));
    } catch {
      /* A caller may reconnect via list/get. */
    }
    for (const listener of this.listeners) {
      if (!sameScope(listener.scope, job.scope)) continue;
      try {
        const { input: _input, result: _result, ...event } = publicJob(job);
        listener.send(event);
      } catch {
        /* One viewer must not interrupt persistence. */
      }
    }
  }
  private lookup(scope: ToolJobScope, id: string, mutate = false): StoredJob {
    if (typeof id !== "string") throw new Error("tool job ID is required");
    const job = this.jobs.get(id);
    if (!job || !sameScope(job.scope, scope, false))
      throw new Error("tool job does not belong to this app and workspace");
    if (mutate && !sameScope(job.scope, scope))
      throw new Error("old-revision tool jobs are read-only; create a new compatible task");
    return job;
  }
  /** Scoped existence check for transports merging read-only legacy history. */
  async has(rawScope: ToolJobScope, id: string): Promise<boolean> {
    const scope = scopeValue(rawScope);
    await this.initialize();
    await this.stillAuthorized(scope);
    if (typeof id !== "string") throw new Error("tool job ID is required");
    const job = this.jobs.get(id);
    return !!job && sameScope(job.scope, scope, false);
  }
  async list(rawScope: ToolJobScope): Promise<Array<ToolJob & { readOnly: boolean }>> {
    const scope = scopeValue(rawScope);
    await this.initialize();
    await this.authorize(scope);
    return [...this.jobs.values()]
      .filter((job) => sameScope(job.scope, scope, false))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((job) => ({ ...publicJob(job), readOnly: this.readOnly(job, scope) }));
  }
  async get(rawScope: ToolJobScope, id: string): Promise<ToolJob & { readOnly: boolean }> {
    const scope = scopeValue(rawScope);
    await this.initialize();
    await this.authorize(scope);
    const job = this.lookup(scope, id);
    return { ...publicJob(job), readOnly: this.readOnly(job, scope) };
  }
  async find(rawScope: ToolJobScope, requestKey: string): Promise<ToolJob | null> {
    const scope = scopeValue(rawScope);
    if (typeof requestKey !== "string" || !requestKey || requestKey.length > 160)
      throw new Error("invalid tool job request key");
    await this.initialize();
    await this.authorize(scope);
    const job = [...this.jobs.values()].find(
      (item) => sameScope(item.scope, scope) && item.requestKey === requestKey,
    );
    return job ? publicJob(job) : null;
  }
  private queueFor(scope: ToolJobScope): ToolQueueState {
    return queueState(
      this.queues.get(queueKey(scope)) ?? {
        revision: 0,
        paused: false,
        maxConcurrent: toolJobLimits.maxConcurrent,
      },
    );
  }
  async getQueue(rawScope: ToolJobScope): Promise<ToolQueueState> {
    const scope = scopeValue(rawScope);
    await this.initialize();
    await this.authorize(scope);
    return this.queueFor(scope);
  }
  async setQueue(rawScope: ToolJobScope, update: ToolQueueUpdate): Promise<ToolQueueWriteResult> {
    const scope = scopeValue(rawScope);
    const desired = queueState({
      revision: update?.expectedRevision,
      paused: update?.paused,
      maxConcurrent: update?.maxConcurrent,
    });
    if (desired.revision >= Number.MAX_SAFE_INTEGER)
      throw new Error("Tool queue revision exhausted");
    await this.initialize();
    await this.authorize(scope);
    const result = await this.exclusive(async () => {
      if (this.stopping) throw new Error("tool job service is shutting down");
      await this.authorize(scope);
      const current = this.queueFor(scope);
      if (current.revision !== desired.revision) return { saved: false, queue: current };
      const key = queueKey(scope);
      if (!this.queues.has(key) && this.queues.size >= toolJobLimits.maxQueues)
        throw new Error("Tool queue catalog is full");
      const next = { scope, ...desired, revision: current.revision + 1 };
      const catalog = new Map(this.queues);
      catalog.set(key, next);
      await this.storage.writeQueueCatalog(
        [...catalog.values()],
        toolJobLimits.maxQueueCatalogBytes,
      );
      this.queues.set(key, next);
      return { saved: true, queue: queueState(next) };
    });
    this.schedule();
    return result;
  }
  private runnable(job: StoredJob): boolean {
    if (job.status !== "queued" || this.active.has(job.id) || this.putOff.has(job.id) || this.deferred.has(job.id)) return false;
    const queue = this.queueFor(job.scope);
    if (queue.paused) return false;
    let active = 0;
    for (const id of this.active.keys()) {
      const running = this.jobs.get(id);
      if (running && sameScope(running.scope, job.scope)) active++;
    }
    return active < queue.maxConcurrent;
  }
  private pendingCount(scope: ToolJobScope): number {
    return (
      [...this.jobs.values()].filter(
        (job) => sameScope(job.scope, scope) && !TERMINAL.has(job.status),
      ).length + [...this.preparing.values()].filter((job) => sameScope(job.scope, scope)).length
    );
  }
  async start(
    rawScope: ToolJobScope,
    request: ToolJobRequest,
    signal?: AbortSignal,
  ): Promise<ToolJob> {
    const scope = scopeValue(rawScope);
    return panelExecutionGate.run(scope, () => this.startAdmitted(scope, request, signal));
  }
  private async startAdmitted(
    scope: ToolJobScope,
    request: ToolJobRequest,
    signal?: AbortSignal,
  ): Promise<ToolJob> {
    signal?.throwIfAborted();
    const entry = entryValue(request?.entry);
    if (!["manual", "retry"].includes(request.recovery))
      throw new Error("tool job recovery must be manual or retry");
    if (
      request.requestKey !== undefined &&
      (typeof request.requestKey !== "string" ||
        !request.requestKey ||
        request.requestKey.length > 160)
    )
      throw new Error("invalid tool job request key");
    const input = toolJobJson(request.input, toolJobLimits.maxInputBytes);
    request = {
      entry,
      input,
      recovery: request.recovery,
      ...(request.requestKey === undefined ? {} : { requestKey: request.requestKey }),
    };
    const requestDigest = createHash("sha256")
      .update(JSON.stringify({ entry, input, recovery: request.recovery }))
      .digest("hex");
    await this.initialize();
    await this.authorize(scope);
    let done!: () => void;
    let settle!: (value: PreparationOutcome) => void;
    let outcome!: PreparationOutcome;
    const reservation = await this.exclusive(async () => {
      signal?.throwIfAborted();
      if (this.stopping) throw new Error("tool job service is shutting down");
      if (request.requestKey) {
        const existing = [...this.jobs.values()].find(
          (job) => sameScope(job.scope, scope) && job.requestKey === request.requestKey,
        );
        if (existing) {
          if (existing.requestDigest !== requestDigest)
            throw new Error("tool job request key was already used for different input");
          return { existing };
        }
        const pending = [...this.preparing.values()].find(
          (item) => sameScope(item.scope, scope) && item.requestKey === request.requestKey,
        );
        if (pending) {
          if (pending.requestDigest !== requestDigest)
            throw new Error("tool job request key was already used for different input");
          return { following: pending.result };
        }
      }
      while (this.jobs.size + this.preparing.size >= toolJobLimits.maxJobs) {
        const oldest = [...this.jobs.values()]
          .filter((job) => TERMINAL.has(job.status) && !this.active.has(job.id) && !job.process)
          .sort((a, b) => (a.completedAt ?? a.updatedAt) - (b.completedAt ?? b.updatedAt))[0];
        if (!oldest) throw new Error("tool job capacity reached with unfinished tasks");
        await this.storage.remove(oldest.id);
        this.jobs.delete(oldest.id);
      }
      if (this.pendingCount(scope) >= toolJobLimits.maxQueuedPerScope)
        throw new Error("too many queued tool jobs for this workspace");
      const id = randomUUID();
      const controller = new AbortController();
      this.preparing.set(id, {
        scope,
        controller,
        requestKey: request.requestKey,
        requestDigest,
        result: new Promise<PreparationOutcome>((resolveResult) => {
          settle = resolveResult;
        }),
        done: new Promise<void>((resolve) => {
          done = resolve;
        }),
      });
      return { id, controller };
    });
    if (reservation.existing) return publicJob(reservation.existing);
    if (reservation.following) {
      const job = await waitPreparation(reservation.following, signal);
      await this.authorize(scope);
      signal?.throwIfAborted();
      return toolJobJson(job, toolJobLimits.maxRecordBytes);
    }
    const { id, controller } = reservation;
    const abort = () => controller!.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      controller!.signal.throwIfAborted();
      const selectedPackage = await this.describePackage(scope);
      const workDir = await this.storage.directory(id!, true, true);
      controller!.signal.throwIfAborted();
      const prepared = this.options.prepareInput
        ? await this.options.prepareInput(scope, input, workDir, controller!.signal)
        : input;
      const job: StoredJob = {
        version: 1,
        id: id!,
        scope,
        entry,
        ...(selectedPackage ? { package: selectedPackage } : {}),
        input: toolJobJson(prepared, toolJobLimits.maxInputBytes),
        recovery: request.recovery,
        status: "queued",
        attempt: 0,
        createdAt: this.now(),
        updatedAt: this.now(),
        sequence: 0,
        ...(request.requestKey === undefined ? {} : { requestKey: request.requestKey }),
        requestDigest,
      };
      await this.authorize(scope);
      await this.verifyPackage(job);
      await this.exclusive(async () => {
        if (this.stopping || controller!.signal.aborted)
          throw new Error("tool job input preparation was interrupted");
        if (
          request.requestKey &&
          [...this.jobs.values()].some(
            (other) => sameScope(other.scope, scope) && other.requestKey === request.requestKey,
          )
        )
          throw new Error("tool job request key is already being prepared");
        await this.commit(job);
        // Cancellation can arrive during the durable write. The serial fence
        // prevents the scheduler from selecting this job before cancellation.
        if (controller!.signal.aborted) {
          job.status = "cancelled";
          job.completedAt = this.now();
          job.error = {
            code: "CANCELLED",
            message: "Task was cancelled before execution.",
            retryable: job.recovery === "retry",
          };
          this.announce(job);
          await this.save(job);
          controller!.signal.throwIfAborted();
        }
      });
      this.schedule();
      const result = publicJob(job);
      outcome = { job: publicJob(job) };
      return result;
    } catch (error) {
      outcome = { error };
      const path = await this.storage.directory(id!).catch(() => undefined);
      if (path && !this.jobs.has(id!)) await this.storage.remove(id!);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.preparing.delete(id!);
      settle(outcome);
      done();
    }
  }
  private schedule(): void {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    queueMicrotask(() => {
      void this.pump().then(
        () => {
          this.pumping = false;
          if (
            !this.stopping &&
            this.active.size < toolJobLimits.maxConcurrent &&
            [...this.jobs.values()].some((job) => this.runnable(job))
          )
            this.schedule();
        },
        () => {
          this.pumping = false;
        },
      );
    });
  }
  private waitForSettings(id: string): void {
    this.putOff.add(id);
    this.recheck ??= setTimeout(() => {
      this.recheck = undefined;
      this.putOff.clear();
      this.schedule();
    }, 1000);
    this.recheck.unref();
  }
  private async nextJob(): Promise<StoredJob | undefined> {
    for (const job of [...this.jobs.values()].filter((candidate) => this.runnable(candidate))) {
      try {
        await this.authorize(job.scope);
      } catch (error) {
        if (error instanceof PanelAuthorityUnreadableError) {
          this.waitForSettings(job.id);
          continue;
        }
        // Refused: running it puts the reason on record.
      }
      return job;
    }
  }
  private async pump(): Promise<void> {
    while (!this.stopping && this.active.size < toolJobLimits.maxConcurrent) {
      const selected = await this.exclusive(async () => {
        if (this.stopping) return;
        const current = await this.nextJob();
        if (!current) return;
        const job = structuredClone(current);
        job.status = "running";
        job.attempt++;
        job.startedAt = this.now();
        delete job.completedAt;
        delete job.error;
        delete job.result;
        delete job.progress;
        const controller = new AbortController();
        let finish!: () => void;
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        try {
          await this.commit(job);
        } catch {
          // It cannot start without a record, but the rest of the queue can go on.
          this.deferred.add(job.id);
          this.retryLater();
          return null;
        }
        this.active.set(job.id, { controller, done });
        return { job, controller, finish };
      });
      if (selected === undefined) {
        if (!this.unsaved.size && !this.deferred.size) this.retryDelay = 0;
        return;
      }
      if (!selected) continue;
      void this.run(selected.job, selected.controller)
        .finally(() => {
          this.active.delete(selected.job.id);
          selected.finish();
          this.schedule();
        })
        .catch(() => {});
    }
  }
  private async run(job: StoredJob, controller: AbortController): Promise<void> {
    let result: unknown;
    let failure: unknown;
    try {
      await this.authorize(job.scope);
      await this.verifyPackage(job);
      if (this.stopping) controller.abort();
      if (controller.signal.aborted) throw new Error("tool job cancelled before execution");
      result = toolJobJson(
        (await this.options.execute(publicJob(job), {
          workDir: await this.storage.directory(job.id, true),
          signal: controller.signal,
          reportProgress: async (progress) => {
            const value = progressValue(progress);
            if (controller.signal.aborted) return;
            await this.exclusive(async () => {
              const current = this.jobs.get(job.id)!;
              if (current.status !== "running" || controller.signal.aborted) return;
              const next = structuredClone(current);
              next.progress = { ...next.progress, ...value };
              this.announce(next);
              await this.save(next);
            });
          },
          recordProcess: (mark) =>
            this.exclusive(async () => {
              const next = structuredClone(this.jobs.get(job.id)!);
              next.process = mark;
              await this.write(next);
              this.jobs.set(next.id, next);
            }),
        })) ?? null,
        toolJobLimits.maxResultBytes,
      );
    } catch (error) {
      failure = error;
    }
    await this.exclusive(async () => {
      const next = structuredClone(this.jobs.get(job.id)!);
      next.completedAt = this.now();
      delete next.process;
      if (this.stopping || controller.signal.aborted) {
        next.status = this.stopping ? "interrupted" : "cancelled";
        if (next.error?.code !== "APP_REVOKED")
          next.error = {
            code: this.stopping ? "HOST_INTERRUPTED" : "CANCELLED",
            message: this.stopping ? "Host stopped this task." : "Task was cancelled.",
            retryable: next.recovery === "retry",
          };
      } else if (failure instanceof PanelAuthorityUnreadableError) {
        // Only the steps before the launch ask this, so nothing ran: wait in line again.
        this.waitForSettings(job.id);
        next.status = "queued";
        next.attempt--;
        delete next.startedAt;
        delete next.completedAt;
      } else if (failure !== undefined) {
        const details = failure as { code?: unknown; retryable?: unknown };
        next.status = "failed";
        next.error = {
          code: typeof details?.code === "string" ? details.code.slice(0, 100) : "TOOL_FAILED",
          message: String(failure instanceof Error ? failure.message : failure).slice(0, 2000),
          retryable: next.recovery === "retry" && details?.retryable !== false,
        };
      } else {
        next.status = "succeeded";
        next.result = result;
        next.progress = { ...next.progress, fraction: 1 };
      }
      try {
        await this.commit(next);
      } catch (error) {
        // The executor has exited; a job that stays "running" in memory would
        // count as active forever and hide the outcome. Publish an explicit
        // failure instead, keeping any result, and save that once storage works
        // again. A stopped task has no outcome to lose and stays stopped.
        if (next.status === "succeeded" || next.status === "failed") {
          const outcome = next.error ? `${next.status} (${next.error.message})` : next.status;
          next.status = "failed";
          next.error = {
            code: "TOOL_JOB_STORAGE_FAILED",
            message: `Task ${outcome} but its final state could not be saved: ${
              error instanceof Error ? error.message : String(error)
            }`.slice(0, 2000),
            retryable: next.recovery === "retry",
          };
        }
        this.publish(next);
        this.unsaved.add(next.id);
        this.retryLater();
      }
    });
  }
  async cancel(rawScope: ToolJobScope, id: string): Promise<ToolJob> {
    const scope = scopeValue(rawScope);
    await this.initialize();
    await this.stillAuthorized(scope);
    let active: ActiveJob | undefined;
    await this.exclusive(async () => {
      const current = this.lookup(scope, id, true);
      if (TERMINAL.has(current.status)) return;
      const next = structuredClone(current);
      active = this.active.get(id);
      next.status = active ? "cancelling" : "cancelled";
      if (!active) {
        next.completedAt = this.now();
        next.error = {
          code: "CANCELLED",
          message: "Task was cancelled before execution.",
          retryable: next.recovery === "retry",
        };
      }
      // Stop first. A full disk must not keep a program running.
      this.announce(next);
      active?.controller.abort();
      await this.save(next);
    });
    await active?.done;
    return publicJob(this.lookup(scope, id, true));
  }
  async retry(rawScope: ToolJobScope, id: string): Promise<ToolJob> {
    const scope = scopeValue(rawScope);
    return panelExecutionGate.run(scope, () => this.retryAdmitted(scope, id));
  }
  private async retryAdmitted(scope: ToolJobScope, id: string): Promise<ToolJob> {
    await this.initialize();
    await this.authorize(scope);
    const job = await this.exclusive(async () => {
      if (this.stopping) throw new Error("tool job service is shutting down");
      const current = this.lookup(scope, id, true);
      if (this.active.has(id) || !["failed", "cancelled", "interrupted"].includes(current.status))
        throw new Error("tool job must finish stopping before retry");
      if (current.recovery !== "retry" || !current.error?.retryable)
        throw new Error("tool job requires a new manually reviewed request");
      if (this.pendingCount(scope) >= toolJobLimits.maxQueuedPerScope)
        throw new Error("too many queued tool jobs for this workspace");
      await this.verifyPackage(current);
      const next = structuredClone(current);
      const left = next.process ? await endLeftoverProcess(next.process) : [];
      if (left.length) {
        const { message, ...details } = unconfirmedProcess(next, left);
        throw Object.assign(new Error(message), details);
      }
      delete next.process;
      next.status = "queued";
      delete next.error;
      delete next.completedAt;
      delete next.result;
      delete next.progress;
      await this.commit(next);
      return publicJob(next);
    });
    this.schedule();
    return job;
  }
  /** Nothing is running here from a store this Host cannot open. */
  private opened(): Promise<boolean> {
    return this.initialize().then(
      () => true,
      () => false,
    );
  }
  async cancelProject(projectPath: string, appId?: string): Promise<void> {
    if (!(await this.opened())) return;
    const project = resolve(projectPath);
    const ids = appId
      ? [appId]
      : [
          ...new Set([
            ...[...this.preparing.values()]
              .filter((item) => item.scope.projectPath === project)
              .map((item) => item.scope.appId),
            ...[...this.jobs.values()]
              .filter((job) => job.scope.projectPath === project)
              .map((job) => job.scope.appId),
          ]),
        ];
    await Promise.all(ids.map((id) => this.cancelApp(id, project)));
  }
  async cancelApp(appId: string, projectPath?: string): Promise<void> {
    if (!(await this.opened())) return;
    const matches = (scope: ToolJobScope) =>
      scope.appId === appId && (!projectPath || scope.projectPath === resolve(projectPath));
    for (const item of this.preparing.values()) if (matches(item.scope)) item.controller.abort();
    const matching = [...this.jobs.values()].filter(
      (job) => matches(job.scope) && !TERMINAL.has(job.status),
    );
    // Revocation bypasses the now-revoked caller grant but still waits for real exits.
    await this.exclusive(async () => {
      const revoked: StoredJob[] = [];
      for (const current of matching) {
        const job = structuredClone(this.jobs.get(current.id)!);
        if (TERMINAL.has(job.status)) continue;
        const active = this.active.get(job.id);
        job.status = active ? "cancelling" : "cancelled";
        job.error = {
          code: "APP_REVOKED",
          message: "The app authorization was revoked.",
          retryable: false,
        };
        if (!active) {
          job.completedAt = this.now();
        }
        this.announce(job);
        active?.controller.abort();
        revoked.push(job);
      }
      for (const job of revoked) await this.save(job);
    });
    await Promise.all(matching.flatMap((job) => this.active.get(job.id)?.done ?? []));
  }
  shutdown(): Promise<void> {
    return (this.shutdownPromise ??= this.stop());
  }
  private async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.recheck);
    clearTimeout(this.retryTimer);
    // A store that was never opened, or cannot be, has nothing to stop.
    await this.ready?.catch(() => {});
    // Flush admissions that were already persisting when shutdown began.
    await this.exclusive(async () => {});
    for (const item of this.preparing.values()) item.controller.abort();
    for (const item of this.active.values()) item.controller.abort();
    await Promise.all([...this.preparing.values()].map((item) => item.done));
    await Promise.all([...this.active.values()].map((item) => item.done));
    await this.exclusive(async () => {
      for (const current of this.jobs.values()) {
        if (TERMINAL.has(current.status)) {
          if (this.unsaved.has(current.id)) await this.save(current);
          continue;
        }
        const job = structuredClone(current);
        job.status = "interrupted";
        job.completedAt = this.now();
        job.error = {
          code: "HOST_INTERRUPTED",
          message: "Host stopped before this task completed.",
          retryable: job.recovery === "retry",
        };
        this.announce(job);
        await this.save(job);
      }
    });
    this.listeners.clear();
    try {
      await this.storage.close();
    } finally {
      this.unregisterExecution();
    }
  }
}
