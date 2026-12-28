/**
 * RunManager — the top-level coordinator for managed agent runs.
 *
 * It does NOT replace Engine. It wraps Engine.run() to provide:
 *   - Submit / queue / start / resume / cancel lifecycle
 *   - State machine validation
 *   - Event sourcing (append-only run events)
 *   - Checkpoint and approval coordination
 *   - Waiting states: waiting_input / waiting_approval with suspend/resume
 *   - Attach (live stream subscription)
 *   - Run locking, heartbeat, and crash recovery (Phase 4)
 */

import { nanoid } from "nanoid";
import { logger } from "../logging/logger.js";
import type { ApprovalRequest, StreamEvent } from "../types.js";
import type { RunStore } from "./RunStore.js";
import { RunQueue } from "./RunQueue.js";
import {
  EngineRunner,
  type EngineRunnerConfig,
  type RunExecutionHandle,
  type RunExecutor,
} from "./EngineRunner.js";
import { CheckpointWriter } from "./CheckpointWriter.js";
import { ArtifactTracker } from "./ArtifactTracker.js";
import { RunLock } from "./RunLock.js";
import { Heartbeat } from "./Heartbeat.js";
import { NoopEvaluator, type Evaluator, type EvaluatorContext } from "./Evaluator.js";
import type { RunLifecycleHooks } from "./RunApprovalBackend.js";
import { assertSafeRunFileId, assertSafeRunId } from "./ids.js";
import type {
  RunSnapshot,
  RunEvent,
  RunStatus,
  RunApproval,
  SubmitRunInput,
  ResumeRunInput,
  ListRunsQuery,
  RunStreamCallback,
  RunStreamEvent,
  RunCheckpoint,
  DetachFn,
  RunExecutionContext,
} from "./types.js";
import { VALID_TRANSITIONS } from "./types.js";
import { type CapabilityArtifactDetector } from "../capabilities/index.js";
import { compileComposition } from "../composition/compiler.js";
import type { AgentModule } from "../composition/types.js";

function hasOwnString<T extends object, K extends PropertyKey>(
  value: T | undefined,
  key: K,
): value is T & Record<K, string> {
  return (
    value !== undefined &&
    Object.prototype.hasOwnProperty.call(value, key) &&
    typeof (value as Record<K, unknown>)[key] === "string"
  );
}

export interface RunManagerConfig {
  store: RunStore;
  /**
   * Execution backend. Two ways to provide:
   *   - `EngineRunnerConfig` object → creates built-in EngineRunner (calls LLM Engine)
   *   - `RunExecutor` instance → custom executor (any backend: CI/CD, ETL, etc.)
   */
  executor: RunExecutor | EngineRunnerConfig;
  concurrency?: number;
  /** Base directory for runs (used by lock and heartbeat). */
  runsDir?: string;
  /** Heartbeat interval in ms. Default: 5000 */
  heartbeatIntervalMs?: number;
  /** Stale lock timeout in ms. Default: 60000 */
  staleLockMs?: number;
  /** Optional evaluator to run on completion. Default: NoopEvaluator */
  evaluator?: Evaluator;
  /** Tags applied to every submitted run unless already present. */
  defaultTags?: string[];
  /** Metadata merged into every submitted run. Submit input wins on conflicts. */
  defaultMetadata?: Record<string, unknown>;
  /** Working directory for submitted runs that do not set one. Default: process.cwd() */
  defaultCwd?: string;
  /** AgentModules installed into the built-in runner and artifact tracker. */
  modules?: readonly AgentModule[];
}

export class RunManager {
  private readonly store: RunStore;
  private readonly queue: RunQueue;
  private readonly runner: RunExecutor;
  private readonly lock: RunLock;
  private readonly heartbeat: Heartbeat;
  /**
   * Page size for crash-recovery scans (see listAllByStatus).
   *
   * Deliberately NOT a constructor option: hosts have no reason to tune it, and
   * exposing it would invite a caller to re-introduce the UI's 50-row default.
   * Tests override it to exercise the multi-page loop cheaply.
   */
  private recoverPageSize = 200;
  private readonly evaluator: Evaluator;
  private readonly defaultTags: string[];
  private readonly defaultMetadata: Record<string, unknown>;
  private readonly defaultCwd: string | undefined;
  private readonly defaultPreset: string;
  private readonly artifactDetectors: readonly CapabilityArtifactDetector[];
  private readonly subscribers = new Map<string, Set<RunStreamCallback>>();
  private readonly abortControllers = new Map<string, AbortController>();
  /** Active execution handles — used to resolve pending approvals/input while Engine is suspended */
  private readonly executionHandles = new Map<string, RunExecutionHandle>();
  /**
   * Runs with a resume()/cancel() decision currently being applied. Guards the
   * approval/input resume race: resume() and cancel() each have multiple await
   * points, and the status check at the top of resume() reads a value that
   * stays `waiting_*` until a later `await transition()` lands. Two concurrent
   * resumes (double-click approve), or resume racing cancel, would both pass
   * that check and both drive transitions / resolve the handle. The handle's
   * resolve is idempotent, but the duplicate transitions and (worse) the
   * mismatched-input re-queue path are not. We serialize per-run here.
   */
  private readonly resolvingRuns = new Set<string>();
  /** Serializes snapshot mutations without holding a gate around execution. */
  private readonly mutations = new Map<string, Promise<void>>();

  constructor(config: RunManagerConfig) {
    this.store = config.store;
    this.queue = new RunQueue({ concurrency: config.concurrency ?? 1 });
    const localModules =
      config.modules ?? (isRunExecutor(config.executor) ? [] : (config.executor.modules ?? []));
    const composition = compileComposition({ modules: localModules });
    // Accept either a RunExecutor instance or an EngineRunnerConfig
    this.runner = isRunExecutor(config.executor)
      ? config.executor
      : new EngineRunner({ ...config.executor, modules: localModules });
    this.lock = new RunLock({
      runsDir: config.runsDir,
      staleMs: config.staleLockMs,
    });
    this.heartbeat = new Heartbeat({
      runsDir: config.runsDir,
      intervalMs: config.heartbeatIntervalMs,
    });
    this.evaluator = config.evaluator ?? new NoopEvaluator();
    this.defaultTags = config.defaultTags ?? [];
    this.defaultMetadata = config.defaultMetadata ?? {};
    this.defaultCwd = config.defaultCwd;
    this.defaultPreset = composition.engine.defaultPreset;
    this.artifactDetectors = composition.engine.artifactDetectors.map((c) => c.value);

    // Wire queue executor
    this.queue.setExecutor((runId) => this.executeRun(runId));
  }

  // ─── Submit ────────────────────────────────────────────────────

  async submit(input: SubmitRunInput): Promise<RunSnapshot> {
    const now = Date.now();
    const runId = nanoid(16);
    if (input.parentRunId !== undefined && input.parentRunId !== null) {
      assertSafeRunId(input.parentRunId);
    }

    const snapshot: RunSnapshot = {
      runId,
      objective: input.objective,
      preset: input.preset ?? this.defaultPreset,
      cwd: input.cwd ?? this.defaultCwd ?? process.cwd(),
      status: "queued",
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      parentRunId: input.parentRunId ?? null,
      sessionId: null,
      childSessionIds: [],
      attemptCount: 0,
      latestCheckpointId: null,
      latestApprovalId: null,
      summary: null,
      error: null,
      tags: [...new Set([...this.defaultTags, ...(input.tags ?? [])])],
      metadata: { ...this.defaultMetadata, ...(input.metadata ?? {}) },
    };

    await this.store.create(snapshot);
    await this.emitRunEvent(runId, "run_created", { objective: input.objective });
    await this.emitRunEvent(runId, "run_queued", {});

    logger.info("run.submitted", { runId, objective: input.objective.slice(0, 120) });

    // Enqueue for execution
    this.queue.enqueue(runId);

    return snapshot;
  }

  // ─── Start (manual, bypasses queue) ────────────────────────────

  async start(runId: string): Promise<void> {
    const run = await this.getOrThrow(runId);
    if (run.status !== "queued") {
      throw new Error(`Cannot start run ${runId}: current status is ${run.status}`);
    }
    if (!this.queue.isPending(runId) && !this.queue.isActive(runId)) {
      this.queue.enqueue(runId);
    }
  }

  // ─── Resume ────────────────────────────────────────────────────

  async resume(runId: string, input?: ResumeRunInput): Promise<void> {
    assertSafeRunId(runId);
    // Serialize resume/cancel decisions per run. Without this, two concurrent
    // resumes (or resume racing cancel) both pass the status check below —
    // status stays `waiting_*` until a later `await transition()` — and both
    // drive transitions / the re-queue path. Reject the late arrival rather
    // than letting it double-resolve.
    if (this.resolvingRuns.has(runId)) {
      throw new Error(`Cannot resume run ${runId}: another resume/cancel is already in progress`);
    }
    this.resolvingRuns.add(runId);
    try {
      await this.mutateRun(runId, () => this.resumeInner(runId, input));
    } finally {
      this.resolvingRuns.delete(runId);
    }
  }

  private async resumeInner(runId: string, input?: ResumeRunInput): Promise<void> {
    const run = await this.getOrThrow(runId);

    if (
      run.status !== "waiting_input" &&
      run.status !== "waiting_approval" &&
      run.status !== "blocked"
    ) {
      throw new Error(`Cannot resume run ${runId}: current status is ${run.status}`);
    }

    const handle = this.executionHandles.get(runId);

    // Case 1: Engine is still suspended (in-process waiting)
    // Resolve the pending promise so Engine continues
    if (handle) {
      if (run.status === "waiting_approval" && input?.approvalDecision) {
        const { approvalId, approved, reason } = input.approvalDecision;

        const approval = await this.getPendingApprovalForResume(run, approvalId);
        approval.status = approved ? "approved" : "rejected";
        approval.resolvedAt = Date.now();
        await this.store.saveApproval(approval);
        await this.emitRunEvent(runId, "approval_resolved", {
          approvalId,
          approved,
          reason,
        });

        // Transition back to running and resolve the suspended Engine
        await this.transition(run, "queued");
        await this.transition(run, "running");
        await this.emitRunEvent(runId, "run_resumed", {});
        handle.resolveApproval(approved, reason);
        return;
      }

      if (run.status === "waiting_input" && hasOwnString(input, "userInput")) {
        await this.transition(run, "queued");
        await this.transition(run, "running");
        await this.emitRunEvent(runId, "run_resumed", { userInput: input.userInput });
        handle.resolveInput(input.userInput);
        return;
      }

      // A handle exists (Engine is live and suspended) but the input doesn't
      // match what it's waiting for — e.g. userInput supplied for a
      // waiting_approval run. Falling through to Case 2 would re-enqueue a
      // FRESH execution while the suspended Engine still dangles (duplicate
      // run + leaked handle). Reject with a clear message instead.
      throw new Error(
        `Cannot resume run ${runId}: it is ${run.status} but the provided input does not match ` +
          `(expected ${run.status === "waiting_approval" ? "approvalDecision" : "userInput"}).`,
      );
    }

    // Case 2: No active handle (process restarted, or blocked state)
    // Re-queue the run for a fresh execution attempt
    if (input?.approvalDecision) {
      const { approvalId, approved, reason } = input.approvalDecision;
      const approval = await this.getPendingApprovalForResume(run, approvalId);
      approval.status = approved ? "approved" : "rejected";
      approval.resolvedAt = Date.now();
      await this.store.saveApproval(approval);
      await this.emitRunEvent(runId, "approval_resolved", {
        approvalId,
        approved,
        reason,
      });
    }

    await this.transition(run, "queued");
    await this.emitRunEvent(runId, "run_resumed", {
      userInput: input?.userInput,
    });

    this.queue.enqueue(runId);
  }

  // ─── Cancel ────────────────────────────────────────────────────

  async cancel(runId: string, reason?: string): Promise<void> {
    assertSafeRunId(runId);
    if (this.resolvingRuns.has(runId)) {
      throw new Error(`Cannot cancel run ${runId}: another resume/cancel is already in progress`);
    }
    this.resolvingRuns.add(runId);
    try {
      if (!this.abortControllers.has(runId) && this.store.requestStop && this.store.pendingStop) {
        const run = await this.getOrThrow(runId);
        if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
          throw new Error(`Cannot cancel run ${runId}: already in terminal state ${run.status}`);
        }
        this.store.requestStop(runId, reason);
        await this.stopThroughOwner(runId, reason);
        return;
      }
      // Signal immediately, even when a prior snapshot write is still pending.
      this.abortControllers.get(runId)?.abort();
      await this.mutateRun(runId, () => this.cancelInner(runId, reason));
    } finally {
      this.resolvingRuns.delete(runId);
    }
  }

  private async stopThroughOwner(runId: string, reason?: string): Promise<void> {
    // Only the executor can abort its own controller. If it has already gone
    // away, take its execution lock before settling the outstanding request.
    const deadline = Date.now() + 10_000;
    do {
      const local = this.abortControllers.get(runId);
      if (local) {
        local.abort();
        await this.mutateRun(runId, () => this.cancelInner(runId, reason));
        return;
      }
      if (!this.heartbeat.isProcessAlive(runId) && !(await this.lock.isLocked(runId))) {
        const lock = await this.lock.acquire(runId);
        if (lock.acquired) {
          try {
            await this.mutateRun(runId, async () => {
              const latest = await this.getOrThrow(runId);
              if (latest.status !== "cancelled") await this.cancelInner(runId, reason);
            });
            return;
          } finally {
            await this.lock.release(runId);
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error(
      `Stop requested for ${runId}. The worker has not confirmed exit. Check runs get.`,
    );
  }

  private async cancelInner(runId: string, reason?: string): Promise<void> {
    const run = await this.getOrThrow(runId);

    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      throw new Error(`Cannot cancel run ${runId}: already in terminal state ${run.status}`);
    }

    // Abort active execution
    const ac = this.abortControllers.get(runId);
    if (ac) ac.abort();

    // If Engine is suspended on approval/input, reject it so the promise resolves
    const handle = this.executionHandles.get(runId);
    if (handle) {
      if (handle.hasPendingApproval()) {
        handle.resolveApproval(false, "run cancelled");
      }
      if (handle.hasPendingInput()) {
        handle.resolveInput("(run cancelled)");
      }
    }

    // Remove from pending queue
    this.queue.cancel(runId);

    run.finishedAt = Date.now();
    await this.transition(run, "cancelled");
    await this.emitRunEvent(runId, "run_cancelled", { reason });

    logger.info("run.cancelled", { runId, reason });
  }

  // ─── Query ─────────────────────────────────────────────────────

  async get(runId: string): Promise<RunSnapshot | null> {
    assertSafeRunId(runId);
    return this.store.get(runId);
  }

  async list(query?: ListRunsQuery): Promise<RunSnapshot[]> {
    return this.store.list(query);
  }

  async getEvents(runId: string): Promise<RunEvent[]> {
    assertSafeRunId(runId);
    return this.store.listEvents(runId);
  }

  // ─── Attach (live stream) ──────────────────────────────────────

  attach(runId: string, cb: RunStreamCallback): DetachFn {
    assertSafeRunId(runId);
    if (!this.subscribers.has(runId)) {
      this.subscribers.set(runId, new Set());
    }
    this.subscribers.get(runId)!.add(cb);

    return () => {
      const subs = this.subscribers.get(runId);
      if (subs) {
        subs.delete(cb);
        if (subs.size === 0) this.subscribers.delete(runId);
      }
    };
  }

  // ─── Crash Recovery ─────────────────────────────────────────────

  /**
   * Scan for runs stuck in "running" state and recover them.
   *
   * Call this on process startup. For each "running" run:
   *   - If heartbeat is stale AND process is dead → reset to "queued" or "blocked"
   *   - If heartbeat is recent OR process is alive → skip (still executing)
   *
   * Returns the IDs of recovered runs.
   */
  async recover(): Promise<string[]> {
    const runs = await this.listAllByStatus("running");
    const recovered: string[] = [];

    for (const run of runs) {
      const processAlive = this.heartbeat.isProcessAlive(run.runId);
      const stale = this.heartbeat.isStale(run.runId);

      // Process liveness has VETO power: never recover a run whose owning
      // process is still alive. A live process can miss a heartbeat window for
      // benign reasons (a long synchronous tool call, GC pause, a suspended
      // laptop), and recovering it force-unlocks the lock and re-queues work
      // that is still executing — the same run then runs twice.
      //
      // This matches the documented contract above ("stale AND dead → recover").
      // The old condition (`processAlive && !stale`) recovered a live-but-stale
      // run, which was reproducible with a run owning the current PID and a
      // 60s-old heartbeat.
      if (processAlive || !stale) {
        logger.info("run.recover.skip", {
          runId: run.runId,
          reason: processAlive ? "process alive" : "heartbeat recent",
        });
        continue;
      }

      // Process is dead or heartbeat is stale — recover
      logger.info("run.recover.resetting", {
        runId: run.runId,
        processAlive,
        stale,
      });

      // Force-unlock the stale lock
      await this.lock.forceUnlock(run.runId);

      // Decide recovery action based on attempt count
      if (run.attemptCount >= 3) {
        // Too many retries — mark as blocked
        run.error = "Exceeded max recovery attempts (3)";
        run.status = "blocked";
        run.updatedAt = Date.now();
        await this.store.update(run);
        await this.emitRunEvent(run.runId, "run_blocked", {
          error: run.error,
          recovered: true,
        });
        logger.warn("run.recover.blocked", { runId: run.runId });
      } else {
        // Re-queue for retry
        run.status = "queued";
        run.updatedAt = Date.now();
        await this.store.update(run);
        await this.emitRunEvent(run.runId, "run_resumed", { recovered: true });
        this.queue.enqueue(run.runId);
        logger.info("run.recover.requeued", { runId: run.runId });
      }

      recovered.push(run.runId);
    }

    // Also check waiting runs with stale heartbeats (process died while waiting)
    for (const status of ["waiting_input", "waiting_approval"] as const) {
      const waitingRuns = await this.listAllByStatus(status);
      for (const run of waitingRuns) {
        const stale = this.heartbeat.isStale(run.runId);
        if (stale && !this.heartbeat.isProcessAlive(run.runId)) {
          // The process died while the run was waiting — it stays in waiting
          // state but we clean up the lock so it can be resumed
          await this.lock.forceUnlock(run.runId);
          logger.info("run.recover.unlock_waiting", { runId: run.runId, status });
        }
      }
    }

    return recovered;
  }

  /**
   * Drain EVERY run with the given status, page by page.
   *
   * `store.list()` defaults to `limit: 50` because it backs a UI list. Crash
   * recovery must not inherit a UI page size: with 55 stale running runs, the
   * bare `list({ status })` call recovered the first 50 and left the remaining 5
   * pinned in "running" forever (no later pass would revisit them, because
   * recovery only runs at startup).
   *
   * Pages until a short page arrives. `maxPages` is a runaway guard for a store
   * that ignores `offset` — without it a buggy store would loop forever.
   */
  private async listAllByStatus(status: RunStatus): Promise<RunSnapshot[]> {
    // Overridable so a test can force the multi-page path without creating more
    // rows than the production page size (which cost ~30s under load).
    const pageSize = this.recoverPageSize;
    const maxPages = 10_000;
    const all: RunSnapshot[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      const batch = await this.store.list({
        status,
        limit: pageSize,
        offset: page * pageSize,
      });
      for (const run of batch) {
        // Dedupe defensively: concurrent writes can shift the offset window and
        // surface the same run twice, which would double-recover it.
        if (seen.has(run.runId)) continue;
        seen.add(run.runId);
        all.push(run);
      }
      if (batch.length < pageSize) return all;
    }
    logger.warn("run.recover.page_limit", { status, scanned: all.length });
    return all;
  }

  /**
   * Graceful shutdown — stop all heartbeats and release all locks.
   */
  async shutdown(): Promise<void> {
    this.heartbeat.stopAll();
    await this.lock.releaseAll();
    logger.info("run.shutdown");
  }

  // ─── Internal: Execute a run ───────────────────────────────────

  private async executeRun(runId: string): Promise<void> {
    assertSafeRunId(runId);
    let run = await this.getOrThrow(runId);

    // Acquire run lock — prevents concurrent execution by multiple workers
    const lockResult = await this.lock.acquire(runId);
    if (!lockResult.acquired) {
      if (lockResult.reason === "missing_target") {
        const errorMsg = lockResult.message ?? "Run lock target was missing";
        const blocked = await this.mutateRun(runId, async () => {
          const current = await this.getOrThrow(runId);
          if (current.status !== "queued") return false;
          current.error = errorMsg;
          await this.transition(current, "blocked");
          return true;
        });
        if (!blocked) return;
        await this.emitRunEvent(runId, "run_blocked", {
          error: errorMsg,
          reason: "missing_lock_target",
        });
        logger.error("run.lock.target_missing", { runId, error: errorMsg });
        return;
      }
      logger.warn("run.lock.failed", {
        runId,
        reason: "already locked by another worker",
        code: lockResult.code,
        message: lockResult.message,
      });
      return;
    }

    // Cancellation must see this controller during startup persistence too.
    // Keep every operation after lock acquisition inside the cleanup boundary.
    const ac = new AbortController();
    this.abortControllers.set(runId, ac);
    let stopWatch: ReturnType<typeof setInterval> | undefined;
    let stopping: Promise<void> | undefined;
    const checkStop = () => {
      if (ac.signal.aborted || this.resolvingRuns.has(runId) || stopping) return;
      const request = this.store.pendingStop?.(runId);
      if (!request) return;
      stopping = this.cancel(runId, request.reason).catch((error) => {
        logger.error("run.stop.failed", { runId, error: String(error) });
      });
    };
    try {
      const started = await this.mutateRun(runId, async () => {
        // Lock acquisition can yield while a queued run is cancelled.
        run = await this.getOrThrow(runId);
        if (run.status !== "queued" || ac.signal.aborted) return false;
        this.heartbeat.start(runId);
        run.startedAt = run.startedAt ?? Date.now();
        run.attemptCount += 1;
        await this.transition(run, "running");
        return true;
      });
      if (!started || ac.signal.aborted) return;
      if (this.store.pendingStop) {
        checkStop();
        if (ac.signal.aborted) return;
        let warned = false;
        stopWatch = setInterval(() => {
          try {
            checkStop();
            warned = false;
          } catch (error) {
            if (!warned) logger.warn("run.stop.unreadable", { runId, error: String(error) });
            warned = true;
          }
        }, 100);
        stopWatch.unref?.();
      }
      await this.emitRunEvent(runId, "run_started", { attempt: run.attemptCount });

      // Create checkpoint writer and artifact tracker
      const checkpointWriter = new CheckpointWriter({
        runId,
        objective: run.objective,
        store: this.store,
      });
      const artifactTracker = new ArtifactTracker({
        runId,
        store: this.store,
        detectors: this.artifactDetectors,
      });

      // Build lifecycle hooks so Engine can notify us about approval/input needs
      const lifecycleHooks: RunLifecycleHooks = {
        onApprovalNeeded: async (request: ApprovalRequest) => {
          return this.mutateRun(runId, () => {
            ac.signal.throwIfAborted();
            return this.handleApprovalNeeded(runId, request);
          });
        },
        onInputNeeded: async (question: string) => {
          await this.mutateRun(runId, () => {
            ac.signal.throwIfAborted();
            return this.handleInputNeeded(runId, question);
          });
        },
      };

      const context: RunExecutionContext = {
        signal: ac.signal,
        onStream: async (event: StreamEvent) => {
          // Feed events to checkpoint writer and artifact tracker
          await checkpointWriter.onStreamEvent(event);
          await artifactTracker.onStreamEvent(event);

          // Link the run's sessionId the moment the engine resolves it.
          // session_started fires at run START (engine.ts:1081); without this,
          // sessionId is only written at completion, so in-flight runs have
          // sessionId=null on disk and never reach the sidebar import.
          //
          // The `!agentId` guard is defensive: the built-in engine already
          // suppresses sub-agent session_started upstream (engine.ts:830-835),
          // but a custom RunExecutor could forward sub-agent events — and only
          // the MAIN run's session should identify the run, never a sub-agent's.
          if (event.type === "session_started" && !(event as { agentId?: string }).agentId) {
            try {
              await this.mutateRun(runId, async () => {
                const run = await this.getOrThrow(runId);
                if (ac.signal.aborted) return;
                if (run.sessionId !== event.sessionId) {
                  run.sessionId = event.sessionId;
                  checkpointWriter.setSessionId(event.sessionId);
                  await this.store.update(run);
                  await this.emitRunEvent(runId, "session_linked", {
                    sessionId: event.sessionId,
                  });
                }
              });
            } catch (linkErr) {
              // Don't let a snapshot-write failure abort the run as a swallowed
              // unhandled rejection — log and continue; the completion-time link
              // is the backstop.
              logger.warn("run.session_link_error", {
                runId,
                error: linkErr instanceof Error ? linkErr.message : String(linkErr),
              });
            }
          }

          // Forward to run subscribers
          this.notifySubscribers(runId, { type: "engine_stream", event });
        },
      };

      if (ac.signal.aborted) return;
      const { result } = await this.runner.execute(
        run,
        context,
        lifecycleHooks,
        // Store handle BEFORE Engine.run() awaits, so resume() can resolve
        // pending approvals/input while Engine is suspended
        (h) => this.executionHandles.set(runId, h),
      );

      if (ac.signal.aborted) return;

      // Refresh run state (may have been updated during execution)
      const current = await this.getOrThrow(runId);

      // If the run was moved to a waiting state during execution, don't finalize
      if (
        current.status === "waiting_input" ||
        current.status === "waiting_approval" ||
        current.status === "cancelled"
      ) {
        return;
      }

      // Link session
      if (result.sessionId && current.sessionId !== result.sessionId) {
        current.sessionId = result.sessionId;
        checkpointWriter.setSessionId(result.sessionId);
        await this.emitRunEvent(runId, "session_linked", {
          sessionId: result.sessionId,
        });
      }

      // Write final checkpoint with accumulated data from writer/tracker
      const checkpoint: RunCheckpoint = {
        checkpointId: nanoid(12),
        runId,
        createdAt: Date.now(),
        phase: "final",
        objective: current.objective,
        summary: result.text.slice(0, 500),
        nextAction: null,
        linkedSessionId: result.sessionId,
        touchedTools: checkpointWriter.getTouchedTools(),
        touchedArtifacts: artifactTracker.getRecordedPaths(),
        waitingFor: null,
        evaluator: null,
        metadata: { turnCount: result.turnCount, reason: result.reason },
      };
      await this.store.saveCheckpoint(checkpoint);
      current.latestCheckpointId = checkpoint.checkpointId;
      await this.emitRunEvent(runId, "checkpoint_written", {
        checkpointId: checkpoint.checkpointId,
        phase: "final",
      });

      // Run evaluator on the final checkpoint
      const artifacts = await this.store.listArtifactRefs(runId);
      const evalContext: EvaluatorContext = { run: current, checkpoint, artifacts };
      try {
        const evalResult = await this.evaluator.evaluate(evalContext);
        checkpoint.evaluator = {
          status: evalResult.verdict === "passed" ? "passed" : "failed",
          findings: evalResult.findings,
        };
        await this.store.saveCheckpoint(checkpoint);
      } catch (evalErr) {
        logger.warn("run.evaluator_error", {
          runId,
          error: evalErr instanceof Error ? evalErr.message : String(evalErr),
        });
      }

      // Evaluators may take time and need not cooperate with cancellation.
      // Never let their late result replace an already cancelled snapshot.
      if (ac.signal.aborted) return;

      // Determine terminal state — evaluator verdict can override
      const engineSuccess = result.reason === "completed";
      const evalFailed = checkpoint.evaluator?.status === "failed";
      const isSuccess = engineSuccess && !evalFailed;
      await this.mutateRun(runId, async () => {
        const latest = await this.getOrThrow(runId);
        if (ac.signal.aborted || latest.status !== "running") return;
        latest.sessionId = result.sessionId || latest.sessionId;
        latest.latestCheckpointId = checkpoint.checkpointId;
        latest.summary = result.text.slice(0, 500);
        latest.finishedAt = Date.now();
        if (isSuccess) {
          await this.transition(latest, "completed");
          await this.emitRunEvent(runId, "run_completed", {
            turnCount: result.turnCount,
            reason: result.reason,
            evaluator: checkpoint.evaluator,
          });
          logger.info("run.completed", { runId, turnCount: result.turnCount });
        } else {
          latest.error = evalFailed
            ? `Evaluator failed: ${checkpoint.evaluator?.findings.join("; ")}`
            : `Engine terminated: ${result.reason}`;
          await this.transition(latest, "failed");
          await this.emitRunEvent(runId, "run_failed", {
            reason: evalFailed ? "evaluator_failed" : result.reason,
            error: latest.error,
            evaluator: checkpoint.evaluator,
          });
          logger.warn("run.failed", { runId, reason: evalFailed ? "evaluator" : result.reason });
        }
      });
    } catch (err) {
      await this.mutateRun(runId, async () => {
        const current = await this.store.get(runId);
        if (!current) return;

        // If aborted (cancelled), state is already handled
        if (ac.signal.aborted) return;

        const errorMsg = err instanceof Error ? err.message : String(err);
        current.error = errorMsg;
        await this.transition(current, "blocked");
        await this.emitRunEvent(runId, "run_blocked", { error: errorMsg });
        logger.error("run.blocked", { runId, error: errorMsg });
      });
    } finally {
      if (stopWatch) clearInterval(stopWatch);
      if (stopping) await stopping;
      this.abortControllers.delete(runId);
      this.executionHandles.delete(runId);
      this.heartbeat.stop(runId);
      await this.lock.release(runId);
    }
  }

  // ─── Lifecycle: Approval Needed ────────────────────────────────

  private async handleApprovalNeeded(
    runId: string,
    request: ApprovalRequest,
  ): Promise<{ approvalId: string }> {
    const approvalId = nanoid(12);
    const run = await this.getOrThrow(runId);

    // Create approval record
    const approval: RunApproval = {
      approvalId,
      runId,
      createdAt: Date.now(),
      resolvedAt: null,
      status: "pending",
      category: "tool",
      title: `Approve: ${request.toolName}`,
      description: request.description,
      payload: { toolName: request.toolName, args: request.args, riskLevel: request.riskLevel },
    };
    await this.store.saveApproval(approval);
    run.latestApprovalId = approvalId;

    // Write waiting checkpoint
    const checkpoint: RunCheckpoint = {
      checkpointId: nanoid(12),
      runId,
      createdAt: Date.now(),
      phase: "waiting_approval",
      objective: run.objective,
      summary: `Awaiting approval for ${request.toolName}: ${request.description}`,
      nextAction: null,
      linkedSessionId: run.sessionId,
      touchedTools: [],
      touchedArtifacts: [],
      waitingFor: { kind: "approval", approvalId },
      evaluator: null,
      metadata: {},
    };
    await this.store.saveCheckpoint(checkpoint);
    run.latestCheckpointId = checkpoint.checkpointId;

    // Transition to waiting_approval
    await this.transition(run, "waiting_approval");
    await this.emitRunEvent(runId, "approval_requested", {
      approvalId,
      toolName: request.toolName,
      description: request.description,
      riskLevel: request.riskLevel,
    });
    await this.emitRunEvent(runId, "checkpoint_written", {
      checkpointId: checkpoint.checkpointId,
      phase: "waiting_approval",
    });

    logger.info("run.waiting_approval", { runId, approvalId, tool: request.toolName });

    return { approvalId };
  }

  // ─── Lifecycle: Input Needed ───────────────────────────────────

  private async handleInputNeeded(runId: string, question: string): Promise<void> {
    const run = await this.getOrThrow(runId);

    // Write waiting checkpoint
    const checkpoint: RunCheckpoint = {
      checkpointId: nanoid(12),
      runId,
      createdAt: Date.now(),
      phase: "waiting_input",
      objective: run.objective,
      summary: `Awaiting user input: ${question.slice(0, 200)}`,
      nextAction: null,
      linkedSessionId: run.sessionId,
      touchedTools: [],
      touchedArtifacts: [],
      waitingFor: { kind: "input", prompt: question },
      evaluator: null,
      metadata: {},
    };
    await this.store.saveCheckpoint(checkpoint);
    run.latestCheckpointId = checkpoint.checkpointId;

    // Transition to waiting_input
    await this.transition(run, "waiting_input");
    await this.emitRunEvent(runId, "checkpoint_written", {
      checkpointId: checkpoint.checkpointId,
      phase: "waiting_input",
      question,
    });

    logger.info("run.waiting_input", { runId, question: question.slice(0, 120) });
  }

  // ─── State Machine ─────────────────────────────────────────────

  private async transition(run: RunSnapshot, to: RunStatus): Promise<void> {
    const allowed = VALID_TRANSITIONS[run.status];
    if (!allowed.includes(to)) {
      throw new Error(`Invalid run state transition: ${run.status} -> ${to} (run ${run.runId})`);
    }
    run.status = to;
    run.updatedAt = Date.now();
    await this.store.update(run);

    this.notifySubscribers(run.runId, {
      type: "run_status_changed",
      run: { ...run },
    });
  }

  // ─── Event Sourcing ────────────────────────────────────────────

  private async emitRunEvent(
    runId: string,
    type: RunEvent["type"],
    data: Record<string, unknown>,
  ): Promise<void> {
    const event: RunEvent = {
      eventId: nanoid(12),
      runId,
      type,
      timestamp: Date.now(),
      data,
    };
    await this.store.appendEvent(event);

    this.notifySubscribers(runId, { type: "run_event", event });
  }

  // ─── Subscribers ───────────────────────────────────────────────

  private notifySubscribers(runId: string, event: RunStreamEvent): void {
    const subs = this.subscribers.get(runId);
    if (!subs) return;
    for (const cb of subs) {
      const failed = (err: unknown) => {
        subs.delete(cb);
        if (subs.size === 0 && this.subscribers.get(runId) === subs) {
          this.subscribers.delete(runId);
        }
        logger.warn("run.subscriber_error", {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
      };
      try {
        // Subscribers may return promises. Rejections need the same isolation
        // as synchronous throws and must never escape into the host process.
        const result = cb(event);
        if (result) void Promise.resolve(result).catch(failed);
      } catch (err) {
        failed(err);
      }
    }
  }

  // ─── Helpers ───────────────────────────────────────────────────

  private async mutateRun<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mutations.set(runId, pending);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.mutations.get(runId) === pending) this.mutations.delete(runId);
    }
  }

  private async getPendingApprovalForResume(
    run: RunSnapshot,
    approvalId: string,
  ): Promise<RunApproval> {
    assertSafeRunFileId(approvalId, "approval id");
    if (run.latestApprovalId !== approvalId) {
      throw new Error(
        `Cannot resume run ${run.runId}: approval ${approvalId} is not the latest pending approval`,
      );
    }
    const approval = await this.store.getApproval(run.runId, approvalId);
    if (!approval) {
      throw new Error(`Cannot resume run ${run.runId}: approval ${approvalId} was not found`);
    }
    if (approval.runId !== run.runId || approval.approvalId !== approvalId) {
      throw new Error(
        `Cannot resume run ${run.runId}: approval ${approvalId} does not match this run`,
      );
    }
    if (approval.status !== "pending") {
      throw new Error(
        `Cannot resume run ${run.runId}: approval ${approvalId} is ${approval.status}, not pending`,
      );
    }
    return approval;
  }

  private async getOrThrow(runId: string): Promise<RunSnapshot> {
    assertSafeRunId(runId);
    const run = await this.store.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    return run;
  }
}

// ─── Type guard ─────────────────────────────────────────────────

function isRunExecutor(obj: RunExecutor | EngineRunnerConfig): obj is RunExecutor {
  return obj != null && typeof (obj as RunExecutor).execute === "function";
}
