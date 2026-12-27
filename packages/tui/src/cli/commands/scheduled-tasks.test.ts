import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler, CronStore } from "@cjhyy/code-shell-core/internal";
import { startScheduledTasks } from "./scheduled-tasks.js";

let root: string;
let file: string;
let scheduler: CronScheduler;
let errors: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codeshell-tui-tasks-"));
  file = join(root, "cron.json");
  scheduler = new CronScheduler(new CronStore(file));
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  scheduler.stopAll();
  errors.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

test("a damaged task file is named at startup, and its tasks run once it is repaired", async () => {
  const seed = new CronScheduler(new CronStore(file));
  seed.setExecutionEnabled(false);
  seed.create("elsewhere", "30", "check", { cwd: join(root, "other") });
  seed.create("here", "30", "check", { cwd: root });
  const saved = readFileSync(file);
  writeFileSync(file, "{ damaged");

  const ran = Promise.withResolvers<string>();
  scheduler.setExecutor(async (job) => ran.resolve(job.name));
  startScheduledTasks(scheduler, root);
  expect(errors).toHaveBeenCalledTimes(1);
  expect(String(errors.mock.calls[0]![0])).toContain(
    `Scheduled tasks are unavailable: ${file} is damaged`,
  );

  writeFileSync(file, saved);
  expect(await ran.promise).toBe("here");
});

test("nothing is said without a task file", () => {
  scheduler.setExecutor(async () => {});
  startScheduledTasks(scheduler, root);
  expect(errors).not.toHaveBeenCalled();
});
