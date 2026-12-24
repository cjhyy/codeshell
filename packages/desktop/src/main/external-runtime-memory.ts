import { join } from "node:path";
import {
  type SettingsManager,
  type createLLMClient,
  sessionsRoot,
  type TranscriptEvent,
} from "@cjhyy/code-shell-core";
import {
  MEMORY_CLOSURE_IDLE_MS,
  recordModelTraceEvent,
  withModelTraceContext,
} from "@cjhyy/code-shell-core/internal";
import type { ExternalRuntimeKind } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

import { runDetachedMemoryClosure } from "./detached-memory-closure.js";
export {
  resolveExternalMemoryModel,
  EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX,
} from "./detached-memory-closure.js";

type Settings = ReturnType<SettingsManager["get"]>;
/** A frozen, durable completion; its guard never borrows a later foreground run. */
export interface ExternalMemorySnapshot {
  sessionId: string;
  runId: string;
  cwd: string;
  kind: ExternalRuntimeKind;
  model?: string;
  /** The transcript's raw events at the same moment; read by a segment closure. */
  events: ReadonlyArray<TranscriptEvent>;
  assertCurrent(): void;
}

type MemoryJob = { abort: AbortController; done: Promise<void> };
const MAINTENANCE_TIMEOUT_MS = 180_000;
/** Release the queue on cancellation even if an injected transport settles late. */
function untilAborted<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Memory maintenance cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Per-session latest-snapshot queue, separate from the foreground runtime and tool lease. */
export class ExternalRuntimeMemory {
  private readonly jobs = new Map<string, MemoryJob>();
  /** Debounced snapshots waiting for the session to go quiet. */
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly deps: {
      readSettings?: (cwd: string) => Settings;
      createClient?: typeof createLLMClient;
      storageDir?: string;
      /** Test/host seam; the real pipeline still owns all persistence guards. */
      run?: (
        snapshot: ExternalMemorySnapshot,
        signal: AbortSignal,
        assertCurrent: () => void,
      ) => Promise<void>;
      onError?: (snapshot: ExternalMemorySnapshot, error: unknown) => void;
      /** Quiet period before a work segment closes; 0 closes immediately. */
      closureIdleMs?: number;
    } = {},
  ) {}

  schedule(snapshot: ExternalMemorySnapshot): void {
    this.clearPending(snapshot.sessionId);
    const delay = this.deps.closureIdleMs ?? MEMORY_CLOSURE_IDLE_MS;
    if (delay <= 0) return this.start(snapshot);
    // A session closed during the wait fails its snapshot guard and is skipped;
    // the next completed turn after it resumes schedules the full transcript.
    const timer = setTimeout(() => {
      if (this.pending.get(snapshot.sessionId) !== timer) return;
      this.pending.delete(snapshot.sessionId);
      this.start(snapshot);
    }, delay);
    timer.unref?.();
    this.pending.set(snapshot.sessionId, timer);
  }

  private clearPending(sessionId: string): void {
    const timer = this.pending.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.pending.delete(sessionId);
  }

  private start(snapshot: ExternalMemorySnapshot): void {
    const previous = this.jobs.get(snapshot.sessionId);
    previous?.abort.abort();
    const abort = new AbortController();
    const job: MemoryJob = { abort, done: Promise.resolve() };
    this.jobs.set(snapshot.sessionId, job);
    const assertCurrent = () => {
      abort.signal.throwIfAborted();
      if (this.jobs.get(snapshot.sessionId) !== job)
        throw new Error("Memory maintenance superseded");
      snapshot.assertCurrent();
    };
    job.done = (previous?.done ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const timer = setTimeout(
          () => abort.abort(new Error("Memory maintenance timed out")),
          MAINTENANCE_TIMEOUT_MS,
        );
        timer.unref?.();
        try {
          assertCurrent();
          const operation = Promise.resolve().then(() =>
            this.deps.run
              ? this.deps.run(snapshot, abort.signal, assertCurrent)
              : runDetachedMemoryClosure(
                  { ...snapshot, assertCurrent },
                  abort.signal,
                  this.deps,
                ).then(() => {}),
          );
          this.inFlight.add(operation);
          void operation.then(
            () => this.inFlight.delete(operation),
            () => this.inFlight.delete(operation),
          );
          await untilAborted(abort.signal, () => operation);
        } catch (error) {
          if (!abort.signal.aborted) {
            withModelTraceContext(
              {
                storageDir: join(this.deps.storageDir ?? sessionsRoot(), ".model-traces"),
                sessionId: snapshot.sessionId,
                runId: snapshot.runId,
                parentSessionId: undefined,
                workspacePath: snapshot.cwd,
                source: "desktop-memory",
                ephemeral: false,
              },
              () =>
                recordModelTraceEvent({
                  traceId: snapshot.runId,
                  sessionId: snapshot.sessionId,
                  runId: snapshot.runId,
                  workspacePath: snapshot.cwd,
                  kind: "lifecycle",
                  name: "Automatic memory maintenance",
                  startedAt: Date.now(),
                  endedAt: Date.now(),
                  status: "failed",
                  error: error instanceof Error ? error.message : "Memory maintenance failed",
                }),
            );
            try {
              if (this.deps.onError) this.deps.onError(snapshot, error);
              else
                dlog("external-runtime", "memory.failed", {
                  sessionId: snapshot.sessionId,
                  error: String(error),
                });
            } catch {
              /* Reporting must not orphan the maintenance queue. */
            }
          }
        } finally {
          clearTimeout(timer);
          if (this.jobs.get(snapshot.sessionId) === job) this.jobs.delete(snapshot.sessionId);
        }
      });
  }

  cancel(sessionId: string): void {
    this.clearPending(sessionId);
    this.jobs.get(sessionId)?.abort.abort();
  }

  async idle(sessionId: string): Promise<void> {
    await this.jobs.get(sessionId)?.done;
  }

  async dispose(): Promise<void> {
    for (const sessionId of [...this.pending.keys()]) this.clearPending(sessionId);
    for (const job of this.jobs.values()) job.abort.abort();
    await Promise.all([...this.jobs.values()].map((job) => job.done));
    // Cancellation releases the queue first, but process-group cleanup still
    // needs time to finish before Electron exits. A broken transport is bounded.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
