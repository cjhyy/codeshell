import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler } from "./scheduler.js";
import { CronStore } from "./store.js";

let dir: string;
let file: string;
let schedulers: CronScheduler[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cron-clock-unreadable-"));
  file = join(dir, "cron.json");
  schedulers = [];
});
afterEach(async () => {
  for (const scheduler of schedulers) {
    scheduler.stopAll();
    for (const job of scheduler.list()) await scheduler.abort(job.id);
  }
  rmSync(dir, { recursive: true, force: true });
});

async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await Bun.sleep(20);
  }
}

function host(run: (signal: AbortSignal) => Promise<void> = async () => {}, strictRead = false) {
  const scheduler = new CronScheduler(new CronStore(file, { strictRead }));
  scheduler.setExecutor((_job, signal) => run(signal));
  schedulers.push(scheduler);
  return scheduler;
}

for (const strictRead of [false, true]) {
  const mode = strictRead ? "strict" : "lenient";

  test(`${mode}: tasks and a run in progress survive a file that is unreadable for a while`, async () => {
    const finish = Promise.withResolvers<void>();
    let aborted = false;
    let runs = 0;
    const scheduler = host(async (signal) => {
      runs++;
      signal.addEventListener("abort", () => (aborted = true));
      await Promise.race([
        finish.promise,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
      ]);
    }, strictRead);
    scheduler.startShared();
    const job = scheduler.create("report", "1h", "write the report");
    expect(scheduler.runNow(job.id)).toBe(true);
    await until(() => runs === 1, "the run");
    const saved = readFileSync(file, "utf8");

    writeFileSync(file, saved.slice(0, -30));
    // Two refreshes of the one-second clock.
    await Bun.sleep(2_200);
    expect(aborted).toBe(false);
    expect(scheduler.list().map((row) => row.id)).toEqual([job.id]);
    expect(scheduler.isTimerOwner()).toBe(true);

    writeFileSync(file, saved);
    finish.resolve();
    await until(() => scheduler.runNow(job.id), "the next run");
    expect(aborted).toBe(false);
    expect(scheduler.get(job.id)?.name).toBe("report");
  }, 15_000);

  test(`${mode}: a host that starts with a damaged file runs its tasks once it is repaired`, async () => {
    const seed = host();
    seed.setExecutionEnabled(false);
    seed.create("poll", "30", "check");
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, saved.slice(0, -30));

    let runs = 0;
    const scheduler = host(async () => {
      runs++;
    }, strictRead);
    expect(() => scheduler.startShared()).not.toThrow();
    expect(() => scheduler.refreshShared()).toThrow(/is damaged/);
    expect(scheduler.list()).toEqual([]);

    writeFileSync(file, saved);
    await until(() => runs > 0, "the repaired task");
    expect(() => scheduler.refreshShared()).not.toThrow();
  }, 15_000);
}

test("a host waiting behind another owner also starts with a damaged file", () => {
  host().startShared();
  writeFileSync(file, "{ damaged");
  const waiting = host();
  expect(() => waiting.startShared()).not.toThrow();
  expect(() => waiting.loadJobs()).toThrow(/is damaged/);
});

test("a missed one-shot that cannot be saved yet stays due instead of throwing from its timer", async () => {
  const scheduler = host(undefined, true);
  scheduler.startShared();
  const runAt = Date.now() + 300;
  const job = scheduler.create("once", "once", "remind", {
    once: true,
    runAt,
    missedPolicy: "fire-once",
    catchUpUntil: runAt,
  });
  const events: string[] = [];
  scheduler.setJobEventListener((event) => events.push(event.type));
  const saved = readFileSync(file, "utf8");
  writeFileSync(file, "{ damaged");
  // Block past the instant so its timer finds the occurrence expired.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, runAt + 50 - Date.now());
  await Bun.sleep(100);
  expect(events).toEqual([]);
  expect(scheduler.get(job.id)?.enabled).toBe(true);
  writeFileSync(file, saved);
}, 15_000);
