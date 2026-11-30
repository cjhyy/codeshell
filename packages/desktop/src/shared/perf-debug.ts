/**
 * Developer-mode performance instrumentation — wire types shared by Main,
 * preload and the renderer HUD.
 *
 * Everything crosses a single `debug:perf` invoke channel with an `op`
 * discriminator so the IPC budget grows by one route, plus the
 * `debug:perf:changed` broadcast when developer mode flips.
 */

export const PERF_DEBUG_CHANNEL = "debug:perf";
export const PERF_DEBUG_CHANGED_CHANNEL = "debug:perf:changed";

/** Event-loop delay summary for one sampling window, in milliseconds. */
export interface LoopDelaySample {
  /** Wall-clock end of the window (epoch ms). */
  t: number;
  mean: number;
  p50: number;
  p99: number;
  max: number;
}

/** Worker sample published on stdout as the `host/perfSample` notification. */
export interface WorkerPerfSample extends LoopDelaySample {
  rssMb: number;
  heapUsedMb: number;
  /** Process CPU over the window, percent of one core. */
  cpu: number;
}

/** Renderer sample batched by the in-page probe. */
export interface RendererPerfSample {
  t: number;
  /** Frames painted in the window divided by its seconds. */
  fps: number;
  longTasks: number;
  longTaskMs: number;
  heapUsedMb?: number;
}

export type PerfEventKind =
  | "main.block"
  | "worker.block"
  | "ipc.slow"
  | "renderer.longFrame"
  | "renderer.slowInput";

/** A discrete slow occurrence worth listing in the HUD and the JSONL log. */
export interface PerfEvent {
  t: number;
  kind: PerfEventKind;
  /** Duration of the slow thing, ms. */
  ms: number;
  /** Short human label: channel name, script URL+function, input type… */
  label: string;
  /** Renderer page context (hash route) when the event came from a window. */
  page?: string;
}

export interface IpcChannelStats {
  channel: string;
  count: number;
  totalMs: number;
  maxMs: number;
  /** Calls at or above the slow threshold. */
  slow: number;
}

export interface PerfSnapshot {
  enabled: boolean;
  startedAt: number | null;
  main: LoopDelaySample[];
  worker: WorkerPerfSample[];
  renderer: RendererPerfSample[];
  /** Worker stdout lines per sampling window, aligned with `main`. */
  workerLines: number[];
  ipc: IpcChannelStats[];
  events: PerfEvent[];
  tracing: boolean;
  logFile: string | null;
}

export interface PerfDebugState {
  enabled: boolean;
}

export interface RendererPerfReport {
  samples: RendererPerfSample[];
  events: PerfEvent[];
}

export type PerfDebugRequest =
  | { op: "state" }
  | { op: "setEnabled"; enabled: boolean }
  | { op: "snapshot" }
  | { op: "report"; report: RendererPerfReport }
  | { op: "openDevTools" }
  | { op: "startTrace" }
  | { op: "stopTrace" }
  | { op: "revealLogs" };

export type PerfTraceResult = { ok: true; path?: string } | { ok: false; error: string };

/** Slow thresholds — one place so HUD colours and recorder events agree. */
export const PERF_THRESHOLDS = Object.freeze({
  /** Event-loop stall worth an event (main/worker). */
  loopBlockMs: 100,
  /** IPC handler duration worth an event. */
  ipcSlowMs: 100,
  /** Long animation frame worth an event. */
  longFrameMs: 100,
  /** Input-to-paint latency worth an event. */
  slowInputMs: 200,
  /** Event-loop p99 shown amber in the HUD. */
  loopWarnMs: 50,
});

export const PERF_HISTORY_POINTS = 120;
export const PERF_EVENT_LIMIT = 200;

/** Push into a bounded array, dropping the oldest entries. */
export function pushBounded<T>(list: T[], item: T, limit: number): void {
  list.push(item);
  if (list.length > limit) list.splice(0, list.length - limit);
}

const NS_PER_MS = 1e6;

/** Summarise a `perf_hooks` histogram (values in ns) into a millisecond sample. */
export function loopDelayFromHistogram(
  histogram: {
    mean: number;
    max: number;
    percentile(p: number): number;
    count?: number;
  },
  t: number,
): LoopDelaySample {
  const round = (ns: number) => (Number.isFinite(ns) ? Math.round((ns / NS_PER_MS) * 10) / 10 : 0);
  return {
    t,
    mean: round(histogram.mean),
    p50: round(histogram.percentile(50)),
    p99: round(histogram.percentile(99)),
    max: round(histogram.max),
  };
}

export function isWorkerPerfSample(value: unknown): value is WorkerPerfSample {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["t", "mean", "p50", "p99", "max", "rssMb", "heapUsedMb", "cpu"].every(
    (key) => typeof v[key] === "number" && Number.isFinite(v[key] as number),
  );
}
