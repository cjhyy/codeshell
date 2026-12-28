import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCronToEngine } from "./runner.js";
import { CronScheduler, type CronJobLifecycleEvent } from "./scheduler.js";
import { CronStore } from "./store.js";

let directory: string;
let store: CronStore;
let schedulers: CronScheduler[];
/** What the Engine returns for the next runs; it does not throw when a run fails. */
let reason: string;
let runs: number;
let events: CronJobLifecycleEvent[];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cron-outcome-"));
  store = new CronStore(join(directory, "cron.json"), { strictRead: true });
  schedulers = [];
  runs = 0;
  events = [];
});
afterEach(async () => {
  for (const scheduler of schedulers) {
    scheduler.stopAll();
    for (const job of scheduler.list()) await scheduler.abort(job.id);
  }
  rmSync(directory, { recursive: true, force: true });
});

function open() {
  const scheduler = new CronScheduler(store);
  bindCronToEngine(scheduler, async () => {
    runs++;
    return { text: "What the run said", reason };
  });
  scheduler.setJobEventListener((event) => events.push(event));
  schedulers.push(scheduler);
  scheduler.startShared();
  return scheduler;
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw Error("Scheduler did not get there");
    await Bun.sleep(5);
  }
}
const last = () => events.at(-1)?.type;

describe("the reason that a run returns decides how it ended", () => {
  test.each([
    ["completed", { type: "job_end" }],
    ["done", { type: "job_end" }],
    ["needs-human", { type: "job_stopped", reason: "What the run said" }],
    ["aborted_streaming", { type: "job_cancelled" }],
    ["aborted_tools", { type: "job_cancelled" }],
    ["model_error", { type: "job_error", error: expect.stringContaining("model_error") }],
    ["max_turns", { type: "job_error", error: expect.stringContaining("max_turns") }],
    ["a reason added later", { type: "job_error" }],
  ])("%s", async (returned, event) => {
    reason = returned;
    const scheduler = open();
    const job = scheduler.create("inspect", "1h", "report");
    scheduler.runNow(job.id);
    await until(() => events.length === 2);
    expect(events[1]).toMatchObject(event);
    // A recurring task tries again at its next time.
    expect(store.load()[0]).toMatchObject({ id: job.id, enabled: true, runCount: 1 });
  });
});

describe("a one-shot that did not complete", () => {
  /** Due at once, and again every 20 ms if anything lets it. */
  async function failed() {
    reason = "model_error";
    const job = open().create("inspect", "20", "report", { once: true });
    await until(() => last() === "job_error");
    schedulers.at(-1)!.stopAll();
    return job.id;
  }

  test("stays, stopped with the reason, and does not run again by itself", async () => {
    const id = await failed();
    open();
    await Bun.sleep(200);
    expect(runs).toBe(1);
    expect(store.load()).toEqual([
      expect.objectContaining({
        id,
        enabled: false,
        disabledReason: expect.stringContaining("model_error"),
      }),
    ]);
  });

  test("runs when its user says so, and is gone once it completed", async () => {
    const id = await failed();
    const scheduler = open();
    expect(scheduler.runNow(id)).toBe(true);
    await until(() => runs === 2 && last() === "job_error");
    expect(store.load()).toHaveLength(1);
    reason = "completed";
    scheduler.resume(id);
    await until(() => !store.load().length);
    expect(runs).toBe(3);
    expect(last()).toBe("job_end");
  });

  test("does not run again either if the disk refused to stop it", async () => {
    reason = "model_error";
    const scheduler = open();
    const stop = spyOn(scheduler, "disableWithReason").mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture"), { code: "ENOSPC" });
    });
    scheduler.create("inspect", "20", "report", { once: true });
    await until(() => stop.mock.calls.length > 0 && !store.load()[0].enabled);
    expect(store.load()[0].disabledReason).toContain("unknown");
    expect(runs).toBe(1);
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_error"]);
  });
});
