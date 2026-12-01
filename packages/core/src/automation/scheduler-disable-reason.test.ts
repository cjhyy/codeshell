import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler } from "./scheduler.js";
import { CronStore } from "./store.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("CronScheduler.disableWithReason", () => {
  test("disables a recurring job, records the reason, retains it, and clears its timer", async () => {
    const sched = new CronScheduler();
    let runs = 0;
    sched.setExecutor(async () => {
      runs++;
    });
    // A short interval so the tick would fire quickly if the timer weren't cleared.
    const job = sched.create("resume-job", "30s", "keep watching");
    expect(job.enabled).toBe(true);

    const ok = sched.disableWithReason(job.id, "续接目标会话已删除");
    expect(ok).toBe(true);

    const after = sched.list().find((j) => j.id === job.id)!;
    // Job is RETAINED (auditable), not deleted.
    expect(after).toBeDefined();
    expect(after.enabled).toBe(false);
    expect(after.disabledReason).toBe("续接目标会话已删除");
    // Timer cleared → no scheduled/automatic fire. (runNow(force) can still fire
    // a disabled job on demand by design; we assert the automatic path is dead.)
    await sleep(20);
    expect(runs).toBe(0);
    sched.stopAll();
  });

  test("returns false for an unknown job id", () => {
    const sched = new CronScheduler();
    expect(sched.disableWithReason("nope", "x")).toBe(false);
    sched.stopAll();
  });

  test("checks a stop against the latest persisted binding before disabling a job", () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-stop-binding-"));
    const store = new CronStore(join(dir, "cron.json"));
    const scheduler = new CronScheduler(store);
    try {
      const job = scheduler.create("resume-job", "1h", "check", { resumeSessionId: "old" });
      store.save([{ ...job, resumeSessionId: "replacement" }]);

      expect(
        scheduler.disableWithReason(
          job.id,
          "archived",
          (current) => current.resumeSessionId === "old",
        ),
      ).toBe(false);
      expect(store.load()[0]).toMatchObject({ resumeSessionId: "replacement", enabled: true });
      expect(store.load()[0]?.disabledReason).toBeUndefined();
    } finally {
      scheduler.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-enabling via resume() clears the disabledReason", () => {
    const sched = new CronScheduler();
    sched.setExecutor(async () => {});
    const job = sched.create("j", "1h", "p");
    sched.disableWithReason(job.id, "gone");
    expect(sched.list()[0].disabledReason).toBe("gone");
    sched.resume(job.id);
    const after = sched.list()[0];
    expect(after.enabled).toBe(true);
    expect(after.disabledReason).toBeUndefined();
    sched.stopAll();
  });
});
