import { describe, test, expect } from "bun:test";
import { bindCronToEngine } from "./runner.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler, type CronJobLifecycleEvent } from "./scheduler.js";
import { CronStore } from "./store.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("bindCronToEngine — stop outcome disables the job", () => {
  test("a runner result with `stop` auto-disables the job and records the reason", async () => {
    const scheduler = new CronScheduler();
    const events: CronJobLifecycleEvent[] = [];
    scheduler.setJobEventListener((event) => events.push(event));
    bindCronToEngine(scheduler, async () => ({
      text: "",
      reason: "resume-target-missing",
      stop: { reason: "续接目标会话已删除,已停止该定时" },
    }));
    const job = scheduler.create("resume-job", "1h", "p", {
      resumeSessionId: "dead-sid",
    });

    scheduler.runNow(job.id);
    await sleep(20);

    const after = scheduler.list().find((j) => j.id === job.id)!;
    expect(after).toBeDefined(); // retained, not deleted
    expect(after.enabled).toBe(false);
    expect(after.disabledReason).toBe("续接目标会话已删除,已停止该定时");
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_stopped"]);
    expect(events.at(-1)?.reason).toBe("续接目标会话已删除,已停止该定时");
    scheduler.stopAll();
  });

  test("a normal result (no stop) leaves a recurring job enabled", async () => {
    const scheduler = new CronScheduler();
    bindCronToEngine(scheduler, async () => ({ text: "ok", reason: "completed" }));
    const job = scheduler.create("normal", "1h", "p");

    scheduler.runNow(job.id);
    await sleep(20);

    const after = scheduler.list().find((j) => j.id === job.id)!;
    expect(after.enabled).toBe(true);
    expect(after.disabledReason).toBeUndefined();
    scheduler.stopAll();
  });

  for (const [label, patch] of [
    ["digital human", { workspaceProfile: "other" }],
    ["model", { modelKey: "conn-b" }],
    ["permission", { permissionLevel: "read-only" as const }],
  ] as const) {
    test(`a stop that arrives after the ${label} changed elsewhere fails that run and keeps the new definition`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "runner-stop-"));
      const file = join(dir, "cron.json");
      const scheduler = new CronScheduler(new CronStore(file));
      try {
        const events: CronJobLifecycleEvent[] = [];
        scheduler.setJobEventListener((event) => events.push(event));
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        bindCronToEngine(scheduler, async () => {
          await held;
          return { text: "", reason: "resume-target-missing", stop: { reason: "old definition" } };
        });
        const job = scheduler.create("targeted", "1h", "p", {
          workspaceProfile: "reviewer",
          modelKey: "conn-a",
          permissionLevel: "full",
        });
        scheduler.runNow(job.id);
        await sleep(5);
        // This process refuses to rebind a running task; another writer of the shared store can.
        if (!("permissionLevel" in patch))
          expect(() => scheduler.update(job.id, patch)).toThrow("automation is running");
        new CronStore(file).mutate((jobs) => ({
          jobs: jobs.map((row) => (row.id === job.id ? { ...row, ...patch } : row)),
          result: null,
        }));
        release();
        await sleep(20);

        const stored = new CronStore(file).load().find((row) => row.id === job.id)!;
        expect(stored).toMatchObject({ ...patch, enabled: true });
        expect(stored.disabledReason).toBeUndefined();
        expect(events.map((event) => event.type)).toEqual(["job_start", "job_error"]);
        expect(events.at(-1)?.error).toContain("old definition");
      } finally {
        scheduler.stopAll();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
