import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { CronStore, type CronJob, type CronRunResult } from "@cjhyy/code-shell-core/internal";
import { attachCronStorage } from "./storage-owner.js";
import { CronPeer, nodeCronPort } from "./peer.js";
import { CronExecutionReceipts, type CronNotice } from "./execution-receipts.js";
import { AutomationTargetBlockedError } from "../../shared/automation-dispatch.js";

// The real storage owner (scheduler, durable trigger journal, delivery receipts) on a
// private temp store. The Host side is a synthetic in-memory port: `execute` replies
// are released by the test, nothing else runs.

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw Error("Storage owner fixture timed out");
}

const TARGETED: CronJob = {
  id: "targeted",
  name: "Synthetic targeted",
  schedule: "1h",
  prompt: "fixture",
  createdAt: 1,
  runCount: 0,
  enabled: true,
  cwd: "/fixture",
  projectId: "p",
  rootId: "r",
  resumeSessionId: "s-bound",
  workspaceProfile: "reviewer",
  modelKey: "conn-a",
  permissionLevel: "full",
};

type Execution = {
  job: CronJob;
  signal: AbortSignal;
  reply: { resolve(value: CronRunResult): void; reject(error: unknown): void };
};

async function storageFixture(initial: CronJob[], existingDir?: string) {
  const dir = existingDir ?? (await mkdtemp(join(tmpdir(), "cron-target-owner-")));
  const file = join(dir, "cron.json");
  const port = new MessageChannel();
  const executions: Execution[] = [];
  const notices: CronNotice[] = [];
  const storage = attachCronStorage(port.port2, file);
  const host = new CronPeer(nodeCronPort(port.port1), async (method, input, signal) => {
    if (method === "execute") {
      return new Promise<CronRunResult>((resolve, reject) => {
        executions.push({ job: input as CronJob, signal, reply: { resolve, reject } });
      });
    }
    if (method === "deliver") notices.push(input as CronNotice);
  });
  if (!existingDir) new CronStore(file).save(initial);
  await host.call("start", undefined);
  const command = (method: string, input: unknown) =>
    host.call("command", {
      cmd: { method, input },
      permit: new Int32Array(new SharedArrayBuffer(4)),
    });
  // Another writer (the editor's own update) changes the stored definition.
  const edit = (id: string, patch: Partial<CronJob>) =>
    new CronStore(file).mutate((jobs) => ({
      jobs: jobs.map((job) => (job.id === id ? { ...job, ...patch } : job)),
      result: null,
    }));
  const stored = (id: string) => new CronStore(file).load().find((job) => job.id === id);
  const receiptsOnDisk = async () =>
    JSON.parse(await readFile(join(dir, "cron-deliveries.json"), "utf8")).receipts as unknown[];
  // Delivered notices are acknowledged and their receipts retired.
  const retired = async () => {
    for (let i = 0; i < 500; i++) {
      if ((await receiptsOnDisk()).length === 0) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("Receipts were not retired");
  };
  const close = async (keepDir = false) => {
    for (const execution of executions) execution.reply.resolve({ text: "", reason: "done" });
    await host.call("stop", undefined);
    host.close();
    storage.close();
    if (!keepDir) await rm(dir, { recursive: true, force: true });
  };
  return { dir, file, executions, notices, command, edit, stored, receiptsOnDisk, retired, close };
}

const ARCHIVED_STOP: CronRunResult = {
  text: "",
  reason: "resume-target-archived",
  stop: { reason: "续接的对话已归档" },
};

describe("storage owner: a stop from an in-flight run belongs to the definition it started from", () => {
  for (const [label, patch] of [
    ["digital human only", { workspaceProfile: "other" }],
    ["model only", { modelKey: "conn-b" }],
    ["permission narrowed", { permissionLevel: "read-only" }],
  ] as const) {
    test(`${label}: the late stop ends only the old run; the new definition stays enabled and runs next`, async () => {
      const fx = await storageFixture([TARGETED]);
      try {
        expect(await fx.command("runNow", TARGETED.id)).toBe(true);
        await waitFor(() => fx.executions.length === 1);
        expect(fx.executions[0]!.job).toMatchObject({
          id: TARGETED.id,
          workspaceProfile: "reviewer",
          modelKey: "conn-a",
          permissionLevel: "full",
        });
        fx.edit(TARGETED.id, patch);
        fx.executions[0]!.reply.resolve(ARCHIVED_STOP);
        await waitFor(() => fx.notices.length === 1);

        const late = fx.notices[0]!;
        expect(late.type).toBe("job_error");
        expect(late.error).toContain("续接的对话已归档");
        expect(late.job).toMatchObject({ id: TARGETED.id, createdAt: 1, runCount: 1 });
        expect(typeof late.triggerId).toBe("string");
        // The new definition is untouched: still enabled, no disabled reason, its own fields.
        const kept = fx.stored(TARGETED.id);
        expect(kept).toMatchObject({ ...TARGETED, ...patch, enabled: true, runCount: 1 });
        expect(kept?.disabledReason).toBeUndefined();
        await fx.retired();

        // The next trigger starts from the new definition, with a new identity.
        expect(await fx.command("runNow", TARGETED.id)).toBe(true);
        await waitFor(() => fx.executions.length === 2);
        expect(fx.executions[1]!.job).toMatchObject({ ...patch, resumeSessionId: "s-bound" });
        fx.executions[1]!.reply.resolve({ text: "ok", reason: "completed" });
        await waitFor(() => fx.notices.length === 2);
        expect(fx.notices[1]).toMatchObject({
          type: "job_end",
          job: { id: TARGETED.id, runCount: 2 },
        });
        expect(fx.notices[1]!.triggerId).not.toBe(late.triggerId);
        // Both receipts were delivered once and retired.
        await fx.retired();
        expect(fx.notices).toHaveLength(2);
        expect(fx.executions).toHaveLength(2);
      } finally {
        await fx.close();
      }
    });
  }

  test("an unchanged definition still ends permanently for an archived or deleted Session", async () => {
    const fx = await storageFixture([TARGETED]);
    try {
      expect(await fx.command("runNow", TARGETED.id)).toBe(true);
      await waitFor(() => fx.executions.length === 1);
      fx.executions[0]!.reply.resolve(ARCHIVED_STOP);
      await waitFor(() => fx.notices.length === 1);
      expect(fx.notices[0]).toMatchObject({
        type: "job_stopped",
        reason: "续接的对话已归档",
        job: { id: TARGETED.id, runCount: 1 },
      });
      expect(fx.stored(TARGETED.id)).toMatchObject({
        enabled: false,
        disabledReason: "续接的对话已归档",
        resumeSessionId: "s-bound",
      });
    } finally {
      await fx.close();
    }
  });

  test("a target refused for this run is a job error; the task, its Session and its schedule stay", async () => {
    const fx = await storageFixture([TARGETED]);
    try {
      expect(await fx.command("runNow", TARGETED.id)).toBe(true);
      await waitFor(() => fx.executions.length === 1);
      const reason = "续接对话当前用的是别的数字人；请改绑或改为每次新建对话。";
      fx.executions[0]!.reply.reject(new AutomationTargetBlockedError(reason));
      await waitFor(() => fx.notices.length === 1);
      expect(fx.notices[0]).toMatchObject({ type: "job_error", error: reason });
      expect(fx.stored(TARGETED.id)).toMatchObject({
        ...TARGETED,
        enabled: true,
        runCount: 1,
      });
      expect(fx.stored(TARGETED.id)?.disabledReason).toBeUndefined();
      // The next trigger is decided again.
      expect(await fx.command("runNow", TARGETED.id)).toBe(true);
      await waitFor(() => fx.executions.length === 2);
    } finally {
      await fx.close();
    }
  });

  test("duplicate triggers start once; a cancel racing a stop cancels without disabling", async () => {
    const fx = await storageFixture([TARGETED]);
    try {
      expect(await fx.command("runNow", TARGETED.id)).toBe(true);
      await waitFor(() => fx.executions.length === 1);
      expect(await fx.command("runNow", TARGETED.id)).toBe(false);
      expect(fx.executions).toHaveLength(1);
      const cancelling = fx.command("cancel", TARGETED.id);
      await waitFor(() => fx.executions[0]!.signal.aborted);
      // The Host's stop arrives after the cancel: the owner's decision wins.
      fx.executions[0]!.reply.resolve(ARCHIVED_STOP);
      expect(await cancelling).toBe(true);
      await waitFor(() => fx.notices.length === 1);
      expect(fx.notices[0]).toMatchObject({
        type: "job_cancelled",
        job: { id: TARGETED.id, runCount: 1 },
      });
      expect(fx.stored(TARGETED.id)).toMatchObject({ enabled: true, runCount: 1 });
      expect(fx.stored(TARGETED.id)?.disabledReason).toBeUndefined();
      expect(fx.executions).toHaveLength(1);
    } finally {
      await fx.close();
    }
  });

  test("restart: an unknown outcome is reported once, never re-executed and never redelivered", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cron-target-restart-"));
    try {
      const file = join(dir, "cron.json");
      const store = new CronStore(file);
      store.save([TARGETED]);
      // What a Host crash mid-run leaves: a claimed trigger and a running receipt.
      const claimed = store.claimTrigger(undefined, TARGETED, null, () => {})!;
      new CronExecutionReceipts(join(dir, "cron-deliveries.json"), store).claim(
        TARGETED,
        claimed.trigger.id,
      );
      claimed.execution.close();

      const first = await storageFixture([], dir);
      await waitFor(() => first.notices.length === 1);
      expect(first.notices[0]).toMatchObject({
        type: "job_error",
        triggerId: claimed.trigger.id,
        job: { id: TARGETED.id },
      });
      expect(first.executions).toHaveLength(0);
      await first.retired();
      // Existing termination for an unknown outcome: the task is paused as interrupted.
      expect(first.stored(TARGETED.id)).toMatchObject({
        enabled: false,
        lastExecution: { id: claimed.trigger.id, status: "interrupted" },
      });
      await first.close(true);

      const second = await storageFixture([], dir);
      await new Promise((r) => setTimeout(r, 100));
      expect(second.notices).toHaveLength(0);
      expect(second.executions).toHaveLength(0);
      expect(await second.receiptsOnDisk()).toEqual([]);
      await second.close(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
