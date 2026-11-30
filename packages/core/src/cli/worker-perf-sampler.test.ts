import { expect, test } from "bun:test";
import { startWorkerPerfSampler, type WorkerPerfSamplePayload } from "./worker-perf-sampler.js";

test("publishes event-loop, memory and cpu samples and observes a blocked loop", async () => {
  const samples: WorkerPerfSamplePayload[] = [];
  const stop = startWorkerPerfSampler((sample) => samples.push(sample), 120);
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const until = performance.now() + 80;
    while (performance.now() < until) {
      // Block the loop so the histogram has a stall to report.
    }
    const deadline = Date.now() + 2_000;
    while (samples.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    stop();
  }
  expect(samples.length).toBeGreaterThan(0);
  const first = samples[0]!;
  for (const key of ["t", "mean", "p50", "p99", "max", "rssMb", "heapUsedMb", "cpu"] as const)
    expect(Number.isFinite(first[key])).toBe(true);
  expect(first.max).toBeGreaterThanOrEqual(50);
  expect(first.rssMb).toBeGreaterThan(0);
});

test("a throwing publisher does not escape the timer", async () => {
  const stop = startWorkerPerfSampler(() => {
    throw new Error("stdout closed");
  }, 30);
  await new Promise((resolve) => setTimeout(resolve, 80));
  stop();
});
