import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { CronStore, type CronJob } from "@cjhyy/code-shell-core/internal";
import { attachCronStorage } from "./storage-owner.js";
import { CronPeer, nodeCronPort } from "./peer.js";
import { CronExecutionReceipts, type CronNotice } from "./execution-receipts.js";

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw Error("Scheduler fixture timed out");
}
const job: CronJob = {
  id: "fixture",
  name: "Synthetic",
  schedule: "1h",
  prompt: "fixture",
  createdAt: 1,
  runCount: 0,
  enabled: true,
};
test("storage owns the scheduler, abort waits for Engine cleanup, and notices have stable identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-storage-"));
  const file = join(dir, "cron.json");
  const port = new MessageChannel();
  const receiptWait = Promise.withResolvers<void>();
  const run = Promise.withResolvers<void>();
  let gotRun = false,
    aborted = false;
  const notices: CronNotice[] = [];
  const storage = attachCronStorage(port.port2, file);
  const host = new CronPeer(nodeCronPort(port.port1), async (method, input, signal) => {
    if (method === "execute") {
      gotRun = true;
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      await run.promise;
      return { text: "", reason: "cancelled" };
    }
    if (method === "deliver") {
      notices.push(input as CronNotice);
      await receiptWait.promise;
    }
  });
  const permit = new Int32Array(new SharedArrayBuffer(4));
  try {
    new CronStore(file).save([job]);
    await host.call("start", undefined);
    expect(
      await host.call("command", { cmd: { method: "runNow", input: "fixture" }, permit }),
    ).toBe(true);
    await waitFor(() => gotRun);
    let settled = false;
    const cancelling = host
      .call("command", { cmd: { method: "cancel", input: "fixture" }, permit })
      .then((result) => {
        settled = true;
        return result;
      });
    await waitFor(() => aborted);
    expect(settled).toBe(false);
    run.resolve();
    expect(await cancelling).toBe(true);
    await waitFor(() => notices.length === 1);
    expect(notices[0]).toMatchObject({
      type: "job_cancelled",
      job: { id: "fixture", runCount: 1 },
    });
    receiptWait.resolve();
  } finally {
    run.resolve();
    receiptWait.resolve();
    await host.call("stop", undefined);
    host.close();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("recover a claimed one-shot without rerunning it, retry completed delivery, and leave a replacement alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-durable-"));
  try {
    const store = new CronStore(join(dir, "cron.json"));
    const path = join(dir, "receipts.json");
    const recurring = { ...job, id: "repeat" };
    const done = { ...job, id: "done", once: true, runCount: 1 };
    const uncertain = { ...job, once: true, runCount: 1 };
    store.save([recurring, done, uncertain]);
    let receipts = new CronExecutionReceipts(path, store);
    receipts.claim(recurring);
    const { id } = receipts.claim(done);
    receipts.finish(id, { type: "job_end", job: done });
    receipts.claim(uncertain);
    expect(() => receipts.claim(uncertain)).toThrow("claim");
    receipts = new CronExecutionReceipts(path, store);
    const recovered = receipts.recover();
    expect(recovered.map((x) => x.notice.type)).toEqual(["job_error", "job_end", "job_error"]);
    const interrupted = { enabled: false, lastExecution: { status: "interrupted" } };
    expect(store.load()).toMatchObject([
      { id: "repeat", ...interrupted },
      { id: "fixture", ...interrupted, disabledReason: expect.any(String) },
    ]);
    store.save([{ ...done, createdAt: 42 }]);
    receipts.acknowledge(id);
    expect(store.load()).toMatchObject([{ id: "done", createdAt: 42 }]);
    expect(receipts.recover().map((x) => x.id)).not.toContain(id);
    await writeFile(path, "invalid");
    expect(() => receipts.claim(job)).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Host crash after journal settlement preserves its completed delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-delivery-recover-"));
  try {
    const store = new CronStore(join(dir, "cron.json"));
    store.save([job]);
    const started = store.claimTrigger(undefined, job, null, () => {})!;
    const receipts = new CronExecutionReceipts(join(dir, "deliveries.json"), store);
    try {
      receipts.claim(job, started.trigger.id);
      expect(receipts.recover((j, id) => store.recoverTrigger(j, id))).toHaveLength(0);
      store.finishTrigger(started.trigger, "completed");
    } finally {
      started.execution.close();
    }
    const records = receipts.recover((j, id) => store.recoverTrigger(j, id));
    expect(records).toHaveLength(1);
    expect(records[0].notice).toMatchObject({ type: "job_end", triggerId: started.trigger.id });
    expect(store.load()[0].enabled).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an occurrence missed during a run neither drops the run's receipt nor blocks the next run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-missed-running-"));
  const file = join(dir, "cron.json");
  const port = new MessageChannel();
  const runs: Array<() => void> = [];
  const notices: CronNotice[] = [];
  const storage = attachCronStorage(port.port2, file);
  const host = new CronPeer(nodeCronPort(port.port1), async (method, input) => {
    if (method === "execute") {
      await new Promise<void>((resolve) => runs.push(resolve));
      return { text: "", reason: "completed" };
    }
    if (method === "deliver") notices.push(input as CronNotice);
  });
  const permit = new Int32Array(new SharedArrayBuffer(4));
  const runNow = () =>
    host.call("command", { cmd: { method: "runNow", input: "fixture" }, permit });
  const realNow = Date.now;
  let skew = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + skew);
  try {
    new CronStore(file).save([{ ...job, schedule: "2s", createdAt: realNow() }]);
    await host.call("start", undefined);
    expect(await runNow()).toBe(true);
    await waitFor(() => runs.length === 1);
    // The machine sleeps through the next occurrence while the run is still going.
    skew = 60 * 60_000;
    await waitFor(() => notices.some((notice) => notice.type === "job_missed"));
    runs[0]();
    await waitFor(() => notices.some((notice) => notice.type === "job_end"));
    await waitFor(() => runs.length === 2);
    runs[1]();
    await waitFor(() => notices.filter((notice) => notice.type === "job_end").length === 2);
  } finally {
    for (const finish of runs) finish();
    clock.mockRestore();
    await host.call("stop", undefined);
    host.close();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a receipt left running by a finished run is settled with that run's own outcome on start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-stuck-receipt-"));
  try {
    const store = new CronStore(join(dir, "cron.json"));
    store.save([job]);
    const receipts = new CronExecutionReceipts(join(dir, "deliveries.json"), store);
    const recover = () => receipts.recover((j, id) => store.recoverTrigger(j, id));
    const stuck = store.claimTrigger(undefined, job, null, () => {})!;
    receipts.claim(job, stuck.trigger.id);
    store.finishTrigger(stuck.trigger, "completed");
    stuck.execution.close();
    // Later attempts that got no receipt have moved the journal on.
    const later = store.claimTrigger(undefined, job, null, () => {})!;
    try {
      expect(recover()).toHaveLength(0);
      store.finishTrigger(later.trigger, "failed");
    } finally {
      later.execution.close();
    }
    expect(recover()[0].notice).toMatchObject({ type: "job_end", triggerId: stuck.trigger.id });
    expect(store.load()[0].enabled).toBe(true);
    receipts.acknowledge(stuck.trigger.id);
    expect(() => receipts.claim(job)).not.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** The scheduler thread on the files in `dir`, with a Host that ends every run at once. */
async function startStorage(dir: string, reason: () => string = () => "completed") {
  const port = new MessageChannel();
  const notices: CronNotice[] = [];
  const storage = attachCronStorage(port.port2, join(dir, "cron.json"));
  let runs = 0;
  const host = new CronPeer(nodeCronPort(port.port1), async (method, input) => {
    if (method === "execute") {
      runs++;
      return { text: "", reason: reason() };
    }
    if (method === "deliver") notices.push(input as CronNotice);
  });
  const permit = new Int32Array(new SharedArrayBuffer(4));
  const started = await host.call("start", undefined);
  return {
    started,
    notices,
    runs: () => runs,
    runNow: (id: string) => host.call("command", { cmd: { method: "runNow", input: id }, permit }),
    close: async () => {
      await host.call("stop", undefined);
      host.close();
      storage.close();
    },
  };
}
/** A Host that died while it ran `job`. */
function crashDuring(dir: string, job: CronJob) {
  const store = new CronStore(join(dir, "cron.json"));
  const run = store.claimTrigger(undefined, job, null, () => {})!;
  new CronExecutionReceipts(join(dir, "cron-deliveries.json"), store).claim(job, run.trigger.id);
  run.execution.close();
}

test("a task whose history cannot be read holds up neither the scheduler nor the other tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-damaged-history-"));
  const jobs = ["damaged", "sound"].map((id) => ({ ...job, id, createdAt: Date.now() }));
  const name = createHash("sha256").update("damaged").digest("hex") + ".jsonl";
  const history = join(dir, "cron.json.triggers", name);
  let storage: Awaited<ReturnType<typeof startStorage>> | undefined;
  try {
    new CronStore(join(dir, "cron.json")).save(jobs);
    for (const each of jobs) crashDuring(dir, each);
    const rows = await readFile(history);
    await writeFile(history, "damaged\n");
    storage = await startStorage(dir);
    expect(storage.started).toBe(true);
    const { notices } = storage;
    await waitFor(() => notices.length === 1);
    expect(notices[0]).toMatchObject({ type: "job_error", job: { id: "sound" } });
    await writeFile(history, rows);
    await waitFor(() => notices.length === 2);
    expect(notices[1]).toMatchObject({ type: "job_error", job: { id: "damaged" } });
  } finally {
    await storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a run that was lost is reported as unknown and does not keep the next one from starting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-lost-run-"));
  // The next run starts before the periodic recovery gets to the lost one.
  const recovery = spyOn(CronStore.prototype, "recoverTrigger").mockReturnValue(false);
  let storage: Awaited<ReturnType<typeof startStorage>> | undefined;
  try {
    const recurring = { ...job, createdAt: Date.now() };
    const store = new CronStore(join(dir, "cron.json"));
    store.save([recurring]);
    crashDuring(dir, recurring);
    storage = await startStorage(dir);
    const { notices, runNow } = storage;
    expect(await runNow(job.id)).toBe(true);
    await waitFor(() => notices.length === 2);
    expect(notices.map((notice) => [notice.type, notice.error])).toEqual([
      ["job_error", "Automation Host stopped before recording the outcome"],
      ["job_end", undefined],
    ]);
    expect(store.load()[0]).toMatchObject({ enabled: true, runCount: 1 });
  } finally {
    recovery.mockRestore();
    await storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a finished run is reported as it ended although no file took its outcome at first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-unsaved-outcome-"));
  const full = () => {
    throw Object.assign(new Error("fixture"), { code: "ENOSPC" });
  };
  const journal = spyOn(CronStore.prototype, "finishTrigger").mockImplementationOnce(full);
  const receipt = spyOn(CronExecutionReceipts.prototype, "finish").mockImplementationOnce(full);
  let storage: Awaited<ReturnType<typeof startStorage>> | undefined;
  try {
    const store = new CronStore(join(dir, "cron.json"));
    store.save([{ ...job, createdAt: Date.now() }]);
    storage = await startStorage(dir);
    const { notices, runNow } = storage;
    expect(await runNow(job.id)).toBe(true);
    await waitFor(() => receipt.mock.calls.length === 1);
    // The next run starts before the outcome of this one is saved.
    expect(await runNow(job.id)).toBe(true);
    await waitFor(() => notices.length === 2);
    expect(notices.map((notice) => notice.type)).toEqual(["job_end", "job_end"]);
    expect(store.load()[0]).toMatchObject({ enabled: true, runCount: 2 });
  } finally {
    journal.mockRestore();
    receipt.mockRestore();
    await storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a run that failed is reported as failed, and a one-time task then waits for its user", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-failed-once-"));
  const store = new CronStore(join(dir, "cron.json"));
  const kept = () => store.load().map(({ id, enabled }) => ({ id, enabled }));
  let reason = "model_error";
  let storage: Awaited<ReturnType<typeof startStorage>> | undefined;
  try {
    const at = Date.now();
    store.save([
      { ...job, id: "daily", createdAt: at },
      { ...job, id: "once", createdAt: at, schedule: "50", once: true },
    ]);
    storage = await startStorage(dir, () => reason);
    await storage.runNow("daily");
    const { notices } = storage;
    await waitFor(() => notices.length === 2);
    expect(notices.map((notice) => [notice.type, notice.error])).toEqual([
      ["job_error", expect.stringContaining("model_error")],
      ["job_error", expect.stringContaining("model_error")],
    ]);
    await storage.close();
    storage = await startStorage(dir, () => reason);
    await new Promise((r) => setTimeout(r, 200));
    expect(storage.runs()).toBe(0);
    expect(kept()).toEqual([
      { id: "daily", enabled: true },
      { id: "once", enabled: false },
    ]);
    expect(store.load()[1].disabledReason).toContain("model_error");
    reason = "completed";
    expect(await storage.runNow("once")).toBe(true);
    await waitFor(() => storage!.notices.length === 1);
    expect(storage.notices[0].type).toBe("job_end");
    await waitFor(() => store.load().length === 1);
  } finally {
    await storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a one-time task that was missed stays in the list after its notice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-missed-once-"));
  const store = new CronStore(join(dir, "cron.json"));
  let storage: Awaited<ReturnType<typeof startStorage>> | undefined;
  try {
    const missed = { ...job, schedule: "once", once: true, runAt: Date.now() - 60_000 };
    store.save([missed]);
    storage = await startStorage(dir);
    const { notices } = storage;
    await waitFor(() => notices.length === 1);
    expect(notices[0].type).toBe("job_missed");
    const receipts = new CronExecutionReceipts(join(dir, "cron-deliveries.json"), store);
    await waitFor(() => !receipts.recover(() => false).length);
    expect(storage.runs()).toBe(0);
    expect(store.load()).toMatchObject([{ id: job.id, enabled: false }]);
  } finally {
    await storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a missed occurrence beside an interrupted run does not leave the job enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-interrupted-missed-"));
  try {
    const store = new CronStore(join(dir, "cron.json"));
    store.save([job]);
    const receipts = new CronExecutionReceipts(join(dir, "deliveries.json"), store);
    receipts.claim(job);
    receipts.missed({ type: "job_missed", job, scheduledFor: 1, observedAt: 2 });
    const rows = receipts.recover();
    expect(rows.map((row) => row.notice.type)).toEqual(["job_error", "job_missed"]);
    expect(store.load()[0]).toMatchObject({
      enabled: false,
      lastExecution: { status: "interrupted", id: rows[0].id },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run whose receipt could not be written settles later and does not block the next run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cron-finish-failed-"));
  const file = join(dir, "cron.json");
  const port = new MessageChannel();
  const notices: CronNotice[] = [];
  let runs = 0;
  const storage = attachCronStorage(port.port2, file);
  const host = new CronPeer(nodeCronPort(port.port1), async (method, input) => {
    if (method === "execute") {
      runs++;
      return { text: "", reason: "completed" };
    }
    if (method === "deliver") notices.push(input as CronNotice);
  });
  const permit = new Int32Array(new SharedArrayBuffer(4));
  const runNow = () =>
    host.call("command", { cmd: { method: "runNow", input: "fixture" }, permit });
  // The disk refuses the write of the terminal notice, and the first attempt to repair it.
  const full = () => {
    throw Object.assign(new Error("fixture"), { code: "ENOSPC" });
  };
  const finish = spyOn(CronExecutionReceipts.prototype, "finish").mockImplementationOnce(full);
  try {
    new CronStore(file).save([{ ...job, createdAt: Date.now() }]);
    await host.call("start", undefined);
    const recover = spyOn(CronExecutionReceipts.prototype, "recover").mockImplementationOnce(full);
    try {
      expect(await runNow()).toBe(true);
      await waitFor(() => notices.length === 1);
      expect(recover).toHaveBeenCalledTimes(2);
    } finally {
      recover.mockRestore();
    }
    expect(notices[0].type).toBe("job_end");
    expect(await runNow()).toBe(true);
    await waitFor(() => notices.length === 2);
    expect(notices[1].type).toBe("job_end");
    expect(runs).toBe(2);
  } finally {
    finish.mockRestore();
    await host.call("stop", undefined);
    host.close();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
