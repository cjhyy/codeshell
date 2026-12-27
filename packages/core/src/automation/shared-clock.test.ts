import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler } from "./scheduler.js";
import { CronStore } from "./store.js";

let directory: string;
let file: string;
let store: CronStore;
let scheduler: CronScheduler;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "shared-clock-"));
  file = join(directory, "cron.json");
  store = new CronStore(file, { strictRead: true });
  scheduler = new CronScheduler(store);
  scheduler.setExecutor(async () => {});
  scheduler.startShared();
});
afterEach(async () => {
  scheduler.stopAll();
  for (const job of scheduler.list()) await scheduler.abort(job.id);
  rmSync(directory, { recursive: true, force: true });
});
function journal(id: string) {
  const history = file + ".triggers";
  mkdirSync(history, { recursive: true });
  return join(history, createHash("sha256").update(id).digest("hex") + ".jsonl");
}
test("admission re-reads exact authority and leaves stale runs unclaimed", () => {
  const job = scheduler.create("inspect", "1h", "old");
  store.mutate((rows) => ({
    jobs: rows.map((row) => ({ ...row, prompt: "revised" })),
    result: null,
  }));
  expect(scheduler.runNow(job.id)).toBe(false);
  expect(store.load()[0].runCount).toBe(0);
  scheduler.loadJobs();
  expect(scheduler.runNow(job.id)).toBe(true);
});
test("unreadable history and non-private files fail before the executor starts", () => {
  const job = scheduler.create("inspect", "1h", "report");
  const path = journal(job.id);
  const untouched = join(directory, "other-file");
  writeFileSync(untouched, "untouched");
  linkSync(untouched, path);
  expect(scheduler.runNow(job.id)).toBe(false);
  expect(readFileSync(untouched, "utf8")).toBe("untouched");
  rmSync(path);
  for (const history of ['{"status":"started"}\n', "\n", "x".repeat(5000)]) {
    writeFileSync(path, history);
    expect(scheduler.runNow(job.id)).toBe(false);
    expect(store.load()[0].runCount).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(history);
  }
});
test("a completed slot survives reopening and an active manual claim cannot be recovered", () => {
  const job = scheduler.create("inspect", "1h", "report");
  const owner = store.schedulerOwner(() => {});
  const first = store.claimTrigger(undefined, job, 123, () => {})!;
  try {
    expect(store.recoverTrigger(job.id, first.trigger.id)).toBe(false);
    store.finishTrigger(first.trigger, "completed");
  } finally {
    first.execution.close();
  }
  expect(owner.acquire()).toBe(false);
  expect(new CronStore(file).claimTrigger(undefined, job, 123, () => {})).toBeUndefined();
  const second = store.claimTrigger(undefined, job, 124, () => {})!;
  try {
    expect(second.trigger.id).not.toBe(first.trigger.id);
  } finally {
    second.execution.close();
  }
});
test("editing a shared interval resets its phase while reopening restores its saved future slot", () => {
  const job = scheduler.create("inspect", "1h", "report");
  const original = job.nextRun!;
  scheduler.stopAll();
  scheduler.startShared();
  expect(scheduler.get(job.id)?.nextRun).toBe(original);
  scheduler.update(job.id, { schedule: "2h" });
  expect(scheduler.get(job.id)!.nextRun!).toBeGreaterThan(original + 3590000);
});

test("a definition-only worker cannot consume a one-shot through Run Now", () => {
  const job = scheduler.create("inspect", "1h", "report", { once: true });
  const worker = new CronScheduler(store);
  worker.setExecutionEnabled(false);
  worker.loadJobs({ arm: false });
  expect(worker.runNow(job.id)).toBe(false);
  expect(store.load()[0].runCount).toBe(0);
});
