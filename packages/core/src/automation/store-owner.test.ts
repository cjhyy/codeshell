import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { CronScheduler } from "./scheduler.js";
import { CronStore } from "./store.js";

// macOS and Linux report when a process started; elsewhere a used pid proves nothing.
const provable = process.platform === "darwin" || process.platform === "linux";
const moduleUrl = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
/** Owns the clock, and one run that never ends, until it is killed. */
const HOST = `
  const { CronStore } = await import(${moduleUrl("./store.ts")});
  const { CronScheduler } = await import(${moduleUrl("./scheduler.ts")});
  const scheduler = new CronScheduler(new CronStore(process.env.CRON_FILE));
  scheduler.setExecutor(() => new Promise(() => {}));
  scheduler.startShared();
  const job = scheduler.create("report", "1h", "write the report");
  const running = scheduler.runNow(job.id);
  console.log(JSON.stringify({ owner: scheduler.isTimerOwner(), running, job: job.id }));
  setInterval(() => {}, 1000);`;

let dir: string;
let file: string;
let children: ChildProcess[];
let schedulers: CronScheduler[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cron-owner-"));
  file = join(dir, "cron.json");
  children = [];
  schedulers = [];
});
afterEach(async () => {
  for (const scheduler of schedulers) {
    scheduler.stopAll();
    for (const job of scheduler.list()) await scheduler.abort(job.id);
  }
  for (const child of children) await kill(child);
  rmSync(dir, { recursive: true, force: true });
});

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await once(child, "exit");
}

async function child(
  script: string,
): Promise<{ process: ChildProcess; pid: number; line: string }> {
  // macOS dates processes to the second. Each must be from another one to be told apart.
  await Bun.sleep(1_000);
  const started = spawn(process.execPath, ["--eval", script], {
    env: { ...process.env, CRON_FILE: file },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(started);
  const [line] = (await once(started.stdout!, "data")) as [Buffer];
  return { process: started, pid: started.pid!, line: line.toString() };
}

/** The clock and the job that a killed host leaves marked as its own. */
async function hostLeftBehind() {
  const host = await child(HOST);
  const { owner, running, job } = JSON.parse(host.line) as Record<string, unknown>;
  expect({ owner, running }).toEqual({ owner: true, running: true });
  return { host, job: String(job) };
}

const leases = (job: string) => [
  file + ".scheduler",
  join(file + ".triggers", createHash("sha256").update(job).digest("hex") + ".jsonl.scheduler"),
];

/** Afterwards the marks name `pid`, as when the system gives that number to another process. */
function reusePid(job: string, pid: number) {
  for (const directory of leases(job)) {
    const [name] = readdirSync(directory);
    const path = join(directory, String(pid) + name.slice(name.indexOf("-")));
    renameSync(join(directory, name), path);
    const saved = readFileSync(path, "utf8");
    if (saved) writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), pid }));
  }
}

function start(run: () => void = () => {}) {
  const scheduler = new CronScheduler(new CronStore(file));
  scheduler.setExecutor(async () => run());
  schedulers.push(scheduler);
  scheduler.startShared();
  return scheduler;
}

async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await Bun.sleep(20);
  }
}

describe("a scheduler that was killed", () => {
  for (const [name, takePid] of [
    [
      "its number now belongs to another program",
      async () => (await child("console.log('up'); setInterval(() => {}, 1000);")).pid,
    ],
    ["its number is this process's own, as after a container restart", async () => process.pid],
  ] as const) {
    test.if(provable)(
      `is replaced when ${name}`,
      async () => {
        const { host, job } = await hostLeftBehind();
        await kill(host.process);
        reusePid(job, await takePid());

        let runs = 0;
        const scheduler = start(() => runs++);
        expect(scheduler.isTimerOwner()).toBe(true);
        // The run it never finished does not keep the job reserved either.
        expect(scheduler.runNow(job)).toBe(true);
        await until(() => runs === 1, "the run");
      },
      60_000,
    );
  }

  test.if(provable)(
    "is replaced when its empty mark is older than the process with its number",
    async () => {
      const { host, job } = await hostLeftBehind();
      await kill(host.process);
      reusePid(job, process.pid);
      // Versions before the start value was saved left empty marks.
      const dayAgo = new Date(Date.now() - 86_400_000);
      for (const directory of leases(job)) {
        const mark = join(directory, readdirSync(directory)[0]);
        writeFileSync(mark, "");
        utimesSync(mark, dayAgo, dayAgo);
      }
      const scheduler = start();
      expect(scheduler.isTimerOwner()).toBe(true);
      expect(scheduler.runNow(job)).toBe(true);
    },
    60_000,
  );
});

describe("a scheduler that is still there", () => {
  test.if(provable)(
    "keeps the clock and its running job, also while suspended",
    async () => {
      const { host, job } = await hostLeftBehind();
      host.process.kill("SIGSTOP");
      let runs = 0;
      const scheduler = start(() => runs++);
      expect(() => scheduler.refreshShared()).not.toThrow();
      expect(scheduler.isTimerOwner()).toBe(false);
      expect(scheduler.runNow(job)).toBe(false);

      await kill(host.process);
      await until(() => scheduler.isTimerOwner(), "the takeover");
      expect(scheduler.runNow(job)).toBe(true);
      await until(() => runs === 1, "the run");
    },
    60_000,
  );

  test("keeps them when it is another thread of the same process", async () => {
    const worker = new Worker(
      `import { parentPort, workerData } from "node:worker_threads";
       process.env.CRON_FILE = workerData;
       console.log = (line) => parentPort.postMessage(line);
       ${HOST}`,
      { eval: true, workerData: file },
    );
    try {
      const [line] = (await once(worker, "message")) as [string];
      const { owner, job } = JSON.parse(line);
      expect(owner).toBe(true);
      const scheduler = start();
      expect(() => scheduler.refreshShared()).not.toThrow();
      expect(scheduler.isTimerOwner()).toBe(false);
      expect(scheduler.runNow(job)).toBe(false);
    } finally {
      await worker.terminate();
    }
  }, 60_000);
});

test("tasks that nobody can prove unclaimed are not run, and the reason is reported", async () => {
  const { host, job } = await hostLeftBehind();
  // The system reports no start value here, so a used pid could be anyone's.
  const observer = await child(`
    Object.defineProperty(process, "platform", { value: "win32" });
    const { CronStore } = await import(${moduleUrl("./store.ts")});
    const { CronScheduler } = await import(${moduleUrl("./scheduler.ts")});
    const scheduler = new CronScheduler(new CronStore(process.env.CRON_FILE));
    let runs = 0;
    scheduler.setExecutor(async () => void runs++);
    scheduler.startShared();
    const refused = (attempt) => { try { return attempt(); } catch (error) { return error.message; } };
    console.log(JSON.stringify([
      refused(() => scheduler.refreshShared()),
      refused(() => scheduler.runNow(${JSON.stringify(job)})),
      scheduler.isTimerOwner(),
      runs,
    ]));
    process.exit();`);
  const reason = expect.stringContaining(`Process ${host.pid} may already be running`);
  expect(JSON.parse(observer.line)).toEqual([reason, reason, false, 0]);
}, 60_000);

describe.if(provable)("an occurrence that nobody can prove unclaimed", () => {
  /** A host whose clock is free, while the lease of `job` still names the one before it. */
  async function observe(host: ChildProcess, job: string, script: string) {
    // Suspended, or it would take the clock back at once.
    host.kill("SIGSTOP");
    rmSync(leases(job)[0], { recursive: true });
    const observer = await child(`
      Object.defineProperty(process, "platform", { value: "win32" });
      const { CronStore } = await import(${moduleUrl("./store.ts")});
      const { CronScheduler } = await import(${moduleUrl("./scheduler.ts")});
      const store = new CronStore(process.env.CRON_FILE);
      const scheduler = new CronScheduler(store);
      const events = [];
      scheduler.setExecutor(async () => void events.push("run"));
      scheduler.setJobEventListener(({ type, reason }) => events.push([type, reason]));
      ${script}
      const pause = (ms) => new Promise((done) => setTimeout(done, ms));
      while (!events.length) await pause(20);
      // Time for more attempts, which must stay unreported.
      await pause(1_500);
      console.log(JSON.stringify({ events, jobs: store.load() }));
      process.exit();`);
    const { events, jobs } = JSON.parse(observer.line);
    const reason = expect.stringContaining(`Process ${host.pid} may already be running`);
    expect(events).toEqual([["job_missed", reason]]);
    return { jobs, reason };
  }

  test("is reported once for a recurring job, which stays scheduled", async () => {
    const { host, job } = await hostLeftBehind();
    const { jobs } = await observe(
      host.process,
      job,
      `scheduler.startShared();
       scheduler.update(${JSON.stringify(job)}, { schedule: "50" });`,
    );
    expect(jobs).toEqual([expect.objectContaining({ id: job, enabled: true })]);
  }, 60_000);

  test("stops a one-shot with the reason, even one that may run late", async () => {
    const { host, job } = await hostLeftBehind();
    const { jobs, reason } = await observe(
      host.process,
      job,
      `scheduler.setExecutionEnabled(false);
       const runAt = Date.now() - 1_000;
       const due = scheduler.create("once", "once", "remind", {
         once: true, runAt, missedPolicy: "fire-once", catchUpUntil: runAt + 3_600_000,
       });
       const { renameSync } = await import("node:fs");
       const { createHash } = await import("node:crypto");
       const lease = (id) =>
         process.env.CRON_FILE + ".triggers/" +
         createHash("sha256").update(id).digest("hex") + ".jsonl.scheduler";
       renameSync(lease(${JSON.stringify(job)}), lease(due.id));
       scheduler.setExecutionEnabled(true);
       scheduler.startShared();`,
    );
    expect(jobs.at(-1)).toMatchObject({ name: "once", enabled: false, disabledReason: reason });
  }, 60_000);
});
