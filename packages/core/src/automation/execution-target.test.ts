import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronScheduler, type CronJob } from "./scheduler.js";
import { CronStore, cronDefinitionKey } from "./store.js";
import { cronCreateTool, setCronCreateAuthority } from "../tool-system/builtin/cron.js";

let root: string;
const schedulers: CronScheduler[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cron-target-"));
});
afterEach(() => {
  for (const value of schedulers.splice(0)) value.stopAll();
  setCronCreateAuthority(null);
  rmSync(root, { recursive: true, force: true });
});
const file = () => join(root, "cron.json");
function scheduler() {
  const value = new CronScheduler(new CronStore(file(), { strictRead: true }));
  value.setExecutionEnabled(false);
  schedulers.push(value);
  return value;
}
const persisted = () => (JSON.parse(readFileSync(file(), "utf8")) as { jobs: CronJob[] }).jobs;

describe("automation execution target (digital human / model)", () => {
  test("a TUI owner leaves workspace-profile jobs to a supported Host", () => {
    const value = scheduler();
    const job = value.create("profile", "1h", "use profile", { workspaceProfile: "writer" });
    value.setExecutor(async () => {
      throw Error("unexpected dispatch");
    });
    value.startShared({ host: "tui" });
    value.setExecutionEnabled(true);
    value.refreshShared();
    expect(value.runNow(job.id)).toBe(false);
  });

  test("create persists both fields and a fresh scheduler reads them back", () => {
    const created = scheduler().create("daily", "1h", "check", {
      cwd: "/w",
      workspaceProfile: "writer",
      modelKey: "codex/gpt-5",
    });
    expect(created).toMatchObject({ workspaceProfile: "writer", modelKey: "codex/gpt-5" });
    const fresh = scheduler();
    fresh.loadJobs();
    expect(fresh.get(created.id)).toMatchObject({
      workspaceProfile: "writer",
      modelKey: "codex/gpt-5",
    });
  });

  test("the four combinations are distinct definitions; legacy jobs keep their exact key", () => {
    const value = scheduler();
    const none = value.create("a", "1h", "same prompt", { cwd: "/w" });
    const model = value.create("b", "1h", "same prompt", { cwd: "/w", modelKey: "m" });
    const profile = value.create("c", "1h", "same prompt", {
      cwd: "/w",
      workspaceProfile: "writer",
    });
    const both = value.create("d", "1h", "same prompt", {
      cwd: "/w",
      workspaceProfile: "writer",
      modelKey: "m",
    });
    const legacyKey = JSON.parse(cronDefinitionKey(none)) as unknown[];
    expect(legacyKey.some((part) => typeof part === "object" && part !== null)).toBe(false);
    const target = (job: CronJob) => (JSON.parse(cronDefinitionKey(job)) as unknown[]).at(-1);
    expect(target(model)).toEqual({ workspaceProfile: null, modelKey: "m" });
    expect(target(profile)).toEqual({ workspaceProfile: "writer", modelKey: null });
    expect(target(both)).toEqual({ workspaceProfile: "writer", modelKey: "m" });
    expect(new Set([none, model, profile, both].map(cronDefinitionKey)).size).toBe(4);
  });

  test("a creation retry is one task; the same prompt with another digital human is not merged", () => {
    const value = scheduler();
    const opts = { cwd: "/w", creationKey: "ui:1", workspaceProfile: "writer" };
    const first = value.create("daily", "1h", "check", opts);
    expect(value.create("daily", "1h", "check", opts).id).toBe(first.id);
    expect(() =>
      value.create("daily", "1h", "check", { ...opts, workspaceProfile: "reviewer" }),
    ).toThrow("different definition");
    const other = value.create("daily", "1h", "check", {
      cwd: "/w",
      creationKey: "ui:2",
      workspaceProfile: "reviewer",
    });
    expect(other.id).not.toBe(first.id);
    expect(
      persisted()
        .map((job) => job.workspaceProfile)
        .sort(),
    ).toEqual(["reviewer", "writer"]);
  });

  test("update: omitted keeps, null clears, a value replaces; schedule-only edits keep the target", () => {
    const value = scheduler();
    const job = value.create("daily", "1h", "check", {
      cwd: "/w",
      workspaceProfile: "writer",
      modelKey: "m",
    });
    value.update(job.id, { schedule: "2h" });
    expect(value.get(job.id)).toMatchObject({
      schedule: "2h",
      workspaceProfile: "writer",
      modelKey: "m",
    });
    value.update(job.id, { modelKey: null });
    expect(value.get(job.id)?.modelKey).toBeUndefined();
    expect(value.get(job.id)?.workspaceProfile).toBe("writer");
    value.update(job.id, { workspaceProfile: "reviewer" });
    expect(persisted()[0]).toMatchObject({ workspaceProfile: "reviewer" });
    expect("modelKey" in persisted()[0]!).toBe(false);
    value.update(job.id, { workspaceProfile: null });
    expect("workspaceProfile" in persisted()[0]!).toBe(false);
  });

  test("an invalid target is refused and the saved definition is untouched", () => {
    const value = scheduler();
    const job = value.create("daily", "1h", "check", { cwd: "/w", workspaceProfile: "writer" });
    const before = readFileSync(file(), "utf8");
    expect(() => value.update(job.id, { workspaceProfile: "Not A Name" })).toThrow(
      "workspaceProfile",
    );
    expect(() => value.update(job.id, { modelKey: "bad\nkey" })).toThrow("modelKey");
    expect(() => value.create("x", "1h", "p", { workspaceProfile: "../escape" })).toThrow(
      "workspaceProfile",
    );
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  test("a corrupt target sets the task aside instead of reading the target as unset", () => {
    scheduler().create("daily", "1h", "check", { cwd: "/w" });
    const snapshot = JSON.parse(readFileSync(file(), "utf8"));
    for (const bad of [
      { workspaceProfile: null },
      { workspaceProfile: "UPPER" },
      { modelKey: 3 },
    ]) {
      writeFileSync(
        file(),
        JSON.stringify({ ...snapshot, jobs: [{ ...snapshot.jobs[0], ...bad }] }),
      );
      const store = new CronStore(file(), { strictRead: true });
      expect(store.load()).toEqual([]);
      store.mutate((jobs) => ({ jobs, result: null }));
      expect(JSON.parse(readFileSync(file(), "utf8")).jobs[0]).toMatchObject(bad);
    }
  });

  test("rebinding the digital human invalidates an older admission snapshot", () => {
    const value = scheduler();
    const job = value.create("daily", "1h", "check", { cwd: "/w", workspaceProfile: "writer" });
    const snapshot = { ...value.get(job.id)! };
    value.update(job.id, { workspaceProfile: "reviewer" });
    const store = new CronStore(file());
    expect(store.claimTrigger(undefined, snapshot, null, () => {})).toBeUndefined();
    expect(store.claimTrigger(undefined, { ...value.get(job.id)! }, null, () => {})).toBeDefined();
  });

  test("CronCreate passes the target through to the Host authority", async () => {
    const seen: unknown[] = [];
    setCronCreateAuthority(async (input) => {
      seen.push(input);
      return { ...input, id: "j", enabled: true, runCount: 0, createdAt: 1 } as CronJob;
    });
    await cronCreateTool({
      name: "n",
      schedule: "1h",
      prompt: "p",
      workspaceProfile: "writer",
      modelKey: "m",
    });
    expect(seen[0]).toMatchObject({ workspaceProfile: "writer", modelKey: "m" });
    await cronCreateTool({ name: "n", schedule: "1h", prompt: "p" });
    expect("workspaceProfile" in (seen[1] as object)).toBe(false);
  });
});
