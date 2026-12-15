import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler, type CronJob, type CronJobLifecycleEvent } from "./scheduler.js";
import { CronStore } from "./store.js";

const START = Date.parse("2026-12-14T00:00:00Z");
let now = START;
let root: string;
let file: string;
let clock: ReturnType<typeof spyOn>;
const schedulers: CronScheduler[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cron-target-dispatch-"));
  file = join(root, "cron.json");
  now = START;
  jest.useFakeTimers({ now: 0 });
  clock = spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  for (const scheduler of schedulers.splice(0)) scheduler.stopAll();
  clock.mockRestore();
  jest.clearAllTimers();
  jest.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function scheduler(): CronScheduler {
  const value = new CronScheduler(new CronStore(file));
  schedulers.push(value);
  return value;
}

async function advance(ms: number): Promise<void> {
  now += ms;
  jest.advanceTimersByTime(ms);
  await Promise.resolve();
  await Promise.resolve();
}

function capture(host: CronScheduler) {
  const dispatched: CronJob[] = [];
  const events: CronJobLifecycleEvent[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.setExecutor(async (job) => {
    dispatched.push({ ...job });
    await held;
  });
  host.setJobEventListener((event) => events.push(event));
  return { dispatched, events, release };
}

describe("scheduled task target through the scheduler's own dispatch", () => {
  test("restart catch-up and a duplicate reload dispatch once with the stored target", async () => {
    const worker = scheduler();
    worker.setExecutionEnabled(false);
    const job = worker.create("wake", "once", "check work", {
      once: true,
      runAt: START + 100,
      missedPolicy: "fire-once",
      catchUpUntil: START + 1000,
      workspaceProfile: "reviewer",
      modelKey: "conn-a",
    });
    await advance(1000);
    const host = scheduler();
    const { dispatched, events, release } = capture(host);
    host.loadJobs();
    await advance(0);
    host.loadJobs();
    await advance(0);
    // A manual trigger while the catch-up is in flight is a no-op, not a second run.
    host.runNow(job.id);
    await advance(0);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      id: job.id,
      workspaceProfile: "reviewer",
      modelKey: "conn-a",
    });
    const starts = events.filter((event) => event.type === "job_start");
    expect(starts).toHaveLength(1);
    release();
    await advance(0);
    expect(events.filter((event) => event.type === "job_start")).toHaveLength(1);
  });

  test("each dispatch carries the definition current at trigger time; clear and rebind apply", async () => {
    const host = scheduler();
    const job = host.create("daily", "1h", "check", {
      cwd: "/w",
      workspaceProfile: "reviewer",
      modelKey: "conn-a",
    });
    const seen: Array<Pick<CronJob, "workspaceProfile" | "modelKey">> = [];
    host.setExecutor(async (admitted) => {
      seen.push({ workspaceProfile: admitted.workspaceProfile, modelKey: admitted.modelKey });
    });
    expect(host.runNow(job.id)).toBe(true);
    await advance(0);
    host.update(job.id, { modelKey: null });
    expect(host.runNow(job.id)).toBe(true);
    await advance(0);
    host.update(job.id, { workspaceProfile: "writer" });
    expect(host.runNow(job.id)).toBe(true);
    await advance(0);
    expect(seen).toEqual([
      { workspaceProfile: "reviewer", modelKey: "conn-a" },
      { workspaceProfile: "reviewer", modelKey: undefined },
      { workspaceProfile: "writer", modelKey: undefined },
    ]);
  });
});
