import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler } from "./scheduler.js";
import { CronStore } from "./store.js";

/** What a crash or a full disk leaves of a row. */
const CUT_OFF = '{"id":"5d0b2c1e","jobId":"';

let directory: string;
let file: string;
let schedulers: CronScheduler[];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cron-journal-"));
  file = join(directory, "cron.json");
  schedulers = [];
});
afterEach(async () => {
  for (const scheduler of schedulers) {
    scheduler.stopAll();
    for (const job of scheduler.list()) await scheduler.abort(job.id);
  }
  rmSync(directory, { recursive: true, force: true });
});

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw Error("Scheduler did not get there");
    await Bun.sleep(5);
  }
}
/** A Host on the real file. `seen` lists what it executed and reported. */
function open() {
  const store = new CronStore(file, { strictRead: true });
  const scheduler = new CronScheduler(store);
  const seen: string[] = [];
  scheduler.setExecutor(async () => void seen.push("run"));
  scheduler.setJobEventListener((event) => seen.push(event.type));
  schedulers.push(scheduler);
  scheduler.startShared();
  return { store, scheduler, seen };
}
const history = (id: string) =>
  join(file + ".triggers", createHash("sha256").update(id).digest("hex") + ".jsonl");
const outcomes = (id: string) =>
  readFileSync(history(id), "utf8")
    .trimEnd()
    .split("\n")
    .map((row) => JSON.parse(row).status);

/** The disk takes only the first bytes of the next history row that `matches`. */
function diskFillsUp(matches: string) {
  const write = fs.writeSync;
  let full = false;
  const spy = spyOn(fs, "writeSync").mockImplementation(((
    fd: number,
    data: Buffer,
    offset?: number,
    length?: number,
    position?: number,
  ) => {
    if (full || !Buffer.isBuffer(data) || !data.includes(matches))
      return write(fd, data, offset, length, position);
    full = true;
    return write(fd, data, 0, 40, position);
  }) as typeof fs.writeSync);
  return () => {
    spy.mockRestore();
    expect(full).toBe(true);
  };
}

test("a cut-off row does not keep a recurring job from running", async () => {
  const { scheduler, seen } = open();
  const job = scheduler.create("inspect", "1h", "report");
  const run = async () => {
    const before = seen.length;
    expect(scheduler.runNow(job.id)).toBe(true);
    await until(() => seen.length === before + 3);
  };
  await run();
  appendFileSync(history(job.id), CUT_OFF);
  await run();
  expect(outcomes(job.id)).toEqual(["started", "completed", "started", "completed"]);
  // Not even the first row was written whole, so nothing ran under it.
  writeFileSync(history(job.id), CUT_OFF);
  await run();
  expect(outcomes(job.id)).toEqual(["started", "completed"]);
});

test("a one-shot that had started before a cut-off row is stopped instead of run again", async () => {
  const before = open();
  before.scheduler.setExecutionEnabled(false);
  const job = before.scheduler.create("inspect", "20", "report", { once: true });
  // Its Host died in the middle of the run.
  before.store.claimTrigger(undefined, job, null, () => {})!.execution.close();
  appendFileSync(history(job.id), CUT_OFF);
  before.scheduler.stopAll();

  const { store, seen } = open();
  await until(() => !store.load()[0]?.enabled);
  expect(store.load()).toEqual([
    expect.objectContaining({
      id: job.id,
      disabledReason: "Previous one-shot execution outcome is unknown",
      lastExecution: expect.objectContaining({ status: "interrupted" }),
    }),
  ]);
  expect(seen).toEqual([]);
  expect(outcomes(job.id)).toEqual(["started", "unknown"]);
});

test("a start that the disk does not take in full runs nothing and leaves no trace", async () => {
  const { scheduler, seen } = open();
  const job = scheduler.create("inspect", "1h", "report");
  scheduler.runNow(job.id);
  await until(() => seen.length === 3);
  const whole = readFileSync(history(job.id), "utf8");
  const recovered = diskFillsUp('"started"');
  try {
    expect(scheduler.runNow(job.id)).toBe(false);
  } finally {
    recovered();
  }
  expect(seen).toHaveLength(3);
  expect(readFileSync(history(job.id), "utf8")).toBe(whole);
});

test("a run whose outcome the disk does not take is still reported, and never repeated", async () => {
  const { store, scheduler, seen } = open();
  const job = scheduler.create("inspect", "20", "report", { once: true });
  const recovered = diskFillsUp('"completed"');
  try {
    await until(() => !store.load().length);
  } finally {
    recovered();
  }
  await Bun.sleep(50);
  expect(seen).toEqual(["job_start", "run", "job_end"]);
  expect(outcomes(job.id)).toEqual(["started"]);
});
