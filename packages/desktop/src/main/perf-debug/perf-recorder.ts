import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  PERF_EVENT_LIMIT,
  PERF_HISTORY_POINTS,
  PERF_THRESHOLDS,
  pushBounded,
  type IpcChannelStats,
  type LoopDelaySample,
  type PerfEvent,
  type PerfSnapshot,
  type RendererPerfReport,
  type RendererPerfSample,
  type WorkerPerfSample,
} from "../../shared/perf-debug.js";

/**
 * In-memory ring of developer-mode performance data plus a buffered JSONL
 * sink (`<logDir>/perf-YYYY-MM-DD.jsonl`).
 *
 * Every `record*` call is a no-op while disabled, so the always-installed
 * hooks (IPC wrapper, worker line counter) cost one boolean check.
 */
export interface PerfRecorderOptions {
  logDir: string;
  now?: () => number;
  append?: (file: string, text: string) => Promise<void>;
}

const IPC_CHANNEL_LIMIT = 40;
const FLUSH_INTERVAL_MS = 2_000;

async function defaultAppend(file: string, text: string): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await appendFile(file, text, "utf8");
}

function day(t: number): string {
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class PerfRecorder {
  private on = false;
  private startedAt: number | null = null;
  private readonly now: () => number;
  private readonly append: (file: string, text: string) => Promise<void>;
  private main: LoopDelaySample[] = [];
  private worker: WorkerPerfSample[] = [];
  private renderer: RendererPerfSample[] = [];
  private workerLines: number[] = [];
  private pendingWorkerLines = 0;
  private ipc = new Map<string, IpcChannelStats>();
  private events: PerfEvent[] = [];
  private buffer: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  tracing = false;

  constructor(private readonly options: PerfRecorderOptions) {
    this.now = options.now ?? Date.now;
    this.append = options.append ?? defaultAppend;
  }

  get enabled(): boolean {
    return this.on;
  }

  get logFile(): string {
    return join(this.options.logDir, `perf-${day(this.now())}.jsonl`);
  }

  setEnabled(enabled: boolean): void {
    if (this.on === enabled) return;
    this.on = enabled;
    if (enabled) {
      this.reset();
      this.startedAt = this.now();
      this.write({ type: "session.start" });
    } else {
      this.write({ type: "session.stop" });
      this.startedAt = null;
      void this.flush();
    }
  }

  /** One Main event-loop window; also closes the worker line-count window. */
  recordMainLoop(sample: LoopDelaySample): void {
    if (!this.on) return;
    pushBounded(this.main, sample, PERF_HISTORY_POINTS);
    pushBounded(this.workerLines, this.pendingWorkerLines, PERF_HISTORY_POINTS);
    this.write({ type: "main.loop", ...sample, workerLines: this.pendingWorkerLines });
    this.pendingWorkerLines = 0;
    if (sample.max >= PERF_THRESHOLDS.loopBlockMs)
      this.event({ t: sample.t, kind: "main.block", ms: sample.max, label: "main event loop" });
  }

  recordWorker(sample: WorkerPerfSample): void {
    if (!this.on) return;
    pushBounded(this.worker, sample, PERF_HISTORY_POINTS);
    this.write({ type: "worker.loop", ...sample });
    if (sample.max >= PERF_THRESHOLDS.loopBlockMs)
      this.event({ t: sample.t, kind: "worker.block", ms: sample.max, label: "agent worker" });
  }

  noteWorkerLine(): void {
    if (this.on) this.pendingWorkerLines++;
  }

  recordIpc(channel: string, ms: number): void {
    if (!this.on) return;
    let stats = this.ipc.get(channel);
    if (!stats) {
      if (this.ipc.size >= IPC_CHANNEL_LIMIT * 4) this.trimIpc();
      stats = { channel, count: 0, totalMs: 0, maxMs: 0, slow: 0 };
      this.ipc.set(channel, stats);
    }
    stats.count++;
    stats.totalMs += ms;
    if (ms > stats.maxMs) stats.maxMs = ms;
    if (ms >= PERF_THRESHOLDS.ipcSlowMs) {
      stats.slow++;
      this.event({ t: this.now(), kind: "ipc.slow", ms: Math.round(ms), label: channel });
    }
  }

  recordRenderer(report: RendererPerfReport, page?: string): void {
    if (!this.on) return;
    for (const sample of report.samples.slice(-PERF_HISTORY_POINTS)) {
      pushBounded(this.renderer, sample, PERF_HISTORY_POINTS);
      this.write({ type: "renderer.frame", ...sample, page });
    }
    for (const event of report.events.slice(-PERF_EVENT_LIMIT))
      this.event({ ...event, page: event.page ?? page });
  }

  snapshot(): PerfSnapshot {
    const ipc = [...this.ipc.values()]
      .sort((a, b) => b.maxMs - a.maxMs || b.totalMs - a.totalMs)
      .slice(0, IPC_CHANNEL_LIMIT)
      .map((stats) => ({
        ...stats,
        totalMs: Math.round(stats.totalMs),
        maxMs: Math.round(stats.maxMs),
      }));
    return {
      enabled: this.on,
      startedAt: this.startedAt,
      main: [...this.main],
      worker: [...this.worker],
      renderer: [...this.renderer],
      workerLines: [...this.workerLines],
      ipc,
      events: [...this.events],
      tracing: this.tracing,
      logFile: this.on ? this.logFile : null,
    };
  }

  /** Resolves once everything buffered so far is on disk. */
  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.buffer.length > 0) {
      const text = this.buffer.join("");
      const file = this.logFile;
      this.buffer = [];
      this.flushing = this.flushing.then(() => this.append(file, text)).catch(() => {});
    }
    return this.flushing;
  }

  private event(event: PerfEvent): void {
    pushBounded(this.events, event, PERF_EVENT_LIMIT);
    this.write({ type: "event", ...event });
  }

  private write(record: Record<string, unknown>): void {
    this.buffer.push(`${JSON.stringify({ t: this.now(), ...record })}\n`);
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    (this.flushTimer as { unref?: () => void }).unref?.();
  }

  private trimIpc(): void {
    const keep = [...this.ipc.values()]
      .sort((a, b) => b.maxMs - a.maxMs)
      .slice(0, IPC_CHANNEL_LIMIT * 2);
    this.ipc = new Map(keep.map((stats) => [stats.channel, stats]));
  }

  private reset(): void {
    this.main = [];
    this.worker = [];
    this.renderer = [];
    this.workerLines = [];
    this.pendingWorkerLines = 0;
    this.ipc.clear();
    this.events = [];
  }
}
