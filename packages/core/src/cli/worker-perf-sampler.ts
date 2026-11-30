import { monitorEventLoopDelay } from "node:perf_hooks";

/**
 * Worker-side performance sampler for the Desktop developer mode.
 *
 * Keeps a `perf_hooks` event-loop-delay histogram (a native timer, negligible
 * cost) and publishes one summary per window. The Desktop bridge consumes the
 * notification in Main and never forwards it to renderers; it only records the
 * sample while developer mode is on.
 */
export const WORKER_PERF_SAMPLE_METHOD = "host/perfSample";

export interface WorkerPerfSamplePayload {
  t: number;
  mean: number;
  p50: number;
  p99: number;
  max: number;
  rssMb: number;
  heapUsedMb: number;
  cpu: number;
}

const NS_PER_MS = 1e6;
const BYTES_PER_MB = 1024 * 1024;

function ms(ns: number): number {
  return Number.isFinite(ns) ? Math.round((ns / NS_PER_MS) * 10) / 10 : 0;
}

export function startWorkerPerfSampler(
  publish: (sample: WorkerPerfSamplePayload) => void,
  intervalMs = 2_000,
): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastCpu = process.cpuUsage();
  let lastAt = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.cpuUsage(lastCpu);
    const elapsedMs = Math.max(1, now - lastAt);
    lastCpu = process.cpuUsage();
    lastAt = now;
    const memory = process.memoryUsage();
    const sample: WorkerPerfSamplePayload = {
      t: Date.now(),
      mean: ms(histogram.mean),
      p50: ms(histogram.percentile(50)),
      p99: ms(histogram.percentile(99)),
      max: ms(histogram.max),
      rssMb: Math.round(memory.rss / BYTES_PER_MB),
      heapUsedMb: Math.round(memory.heapUsed / BYTES_PER_MB),
      cpu: Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 100),
    };
    histogram.reset();
    try {
      publish(sample);
    } catch {
      // A closed stdout must not crash the worker over diagnostics.
    }
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
