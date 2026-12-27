import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import {
  parseLinuxProcessStat,
  readProcessMark,
  type ProcessMark,
} from "@cjhyy/code-shell-core/internal";
import { resolvePanelExecutable } from "./process-service.js";
import { createPanelRuntime } from "./runtime.js";
import {
  PanelToolJobService,
  type PanelToolJobServiceOptions,
  type ToolJobScope,
} from "./tool-jobs.js";

const scope: ToolJobScope = { appId: "fixture", projectPath: "/fixture-workspace", revision: "r1" };
const request = {
  entry: { name: "fixture", sha256: "a".repeat(64) },
  input: { text: "request" },
  recovery: "retry" as const,
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= until) throw new Error("tool job recovery fixture timed out");
    await Bun.sleep(20);
  }
}
async function temporary(name: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), name)));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
/** Every executor started here ends as soon as its task is stopped. */
function open(rootDir: string, options: Partial<PanelToolJobServiceOptions> = {}) {
  const started: string[] = [];
  const stopped: string[] = [];
  const service = new PanelToolJobService({
    rootDir,
    execute: (job, { signal }) =>
      new Promise((_resolve, reject) => {
        started.push(job.id);
        signal.addEventListener("abort", () => {
          stopped.push(job.id);
          reject(new Error("stopped"));
        });
      }),
    ...options,
  });
  cleanups.push(() => service.shutdown());
  return { service, started, stopped };
}
/** Storage refuses every write below this directory until it is lifted. */
async function readOnly(directory: string) {
  await chmod(directory, 0o500);
  const lift = () => chmod(directory, 0o700);
  cleanups.push(lift);
  return lift;
}
const record = async (root: string, id: string) =>
  JSON.parse(await readFile(join(root, id, "job.json"), "utf8"));

describe("tool jobs while storage fails", () => {
  test("a store that could not be opened is opened by the next use", async () => {
    const root = await temporary("tool-job-reopen-");
    const lift = await readOnly(root);
    const { service } = open(root, { execute: async () => "done" });
    await expect(service.list(scope)).rejects.toMatchObject({ code: "EACCES" });
    await lift();
    expect(await service.list(scope)).toEqual([]);
    const job = await service.start(scope, request);
    await eventually(async () => (await service.get(scope, job.id)).status === "succeeded");
  });

  test("a store that failed halfway through opening starts over cleanly", async () => {
    const root = await temporary("tool-job-halfway-");
    const queue = { scope, revision: 3, paused: true, maxConcurrent: 1 };
    const catalog = join(root, "queues.json");
    await writeFile(catalog, JSON.stringify([queue, { scope: { ...scope, revision: "r2" } }]));
    const { service } = open(root);
    await expect(service.getQueue(scope)).rejects.toThrow("Invalid tool queue state");
    await writeFile(catalog, JSON.stringify([queue]));
    expect(await service.getQueue(scope)).toEqual({ revision: 3, paused: true, maxConcurrent: 1 });
  });

  test("shutdown succeeds when the store cannot be opened, and never opens it", async () => {
    const root = await temporary("tool-job-close-");
    const lift = await readOnly(root);
    const broken = open(root).service;
    await expect(broken.initialize()).rejects.toMatchObject({ code: "EACCES" });
    await broken.shutdown();
    await lift();
    await expect(broken.initialize()).rejects.toThrow("shutting down");
    const unused = open(join(root, "unused")).service;
    await unused.shutdown();
    await expect(stat(join(root, "unused"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("stopping a task takes effect before, and without, its record being saved", async () => {
    const root = await temporary("tool-job-stop-");
    const { service, started, stopped } = open(root);
    const job = await service.start(scope, request);
    await eventually(() => started.length === 1);
    const lift = await readOnly(join(root, job.id));
    expect((await service.cancel(scope, job.id)).status).toBe("cancelled");
    expect(stopped).toEqual([job.id]);
    expect((await record(root, job.id)).status).toBe("running");
    // The stop is written once storage accepts it, without another request.
    await lift();
    await eventually(async () => (await record(root, job.id)).status === "cancelled");
  });

  test("revoking an app stops all of its tasks even if none can be saved", async () => {
    const root = await temporary("tool-job-revoke-");
    const { service, started, stopped } = open(root);
    const ids = [
      (await service.start(scope, request)).id,
      (await service.start(scope, { ...request, input: { second: true } })).id,
    ];
    await eventually(() => started.length === 2);
    for (const id of ids) await readOnly(join(root, id));
    await service.cancelApp(scope.appId);
    expect(stopped.sort()).toEqual([...ids].sort());
    for (const id of ids)
      expect(await service.get(scope, id)).toMatchObject({
        status: "cancelled",
        error: { code: "APP_REVOKED" },
      });
  });

  test("revoking an app does not fail because this Host cannot open the store", async () => {
    const root = await temporary("tool-job-revoke-closed-");
    await readOnly(root);
    const { service } = open(root);
    await service.cancelApp(scope.appId);
    await service.cancelProject(scope.projectPath);
    await expect(service.list(scope)).rejects.toMatchObject({ code: "EACCES" });
  });

  test("a queued task starts by itself after storage recovers and holds up no other", async () => {
    const root = await temporary("tool-job-queue-");
    const { service, started } = open(root);
    await service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 2 });
    const first = await service.start(scope, request);
    const second = await service.start(scope, { ...request, input: { second: true } });
    const lift = await readOnly(join(root, first.id));
    await service.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 2 });
    await eventually(() => started.includes(second.id));
    expect(started).toEqual([second.id]);
    expect((await service.get(scope, first.id)).status).toBe("queued");
    await lift();
    await eventually(() => started.includes(first.id));
    expect((await service.get(scope, first.id)).status).toBe("running");
  });

  test("a progress update that cannot be saved does not stop the task", async () => {
    const root = await temporary("tool-job-progress-");
    let lift: (() => Promise<void>) | undefined;
    const { service } = open(root, {
      execute: async (job, context) => {
        lift = await readOnly(join(root, job.id));
        await context.reportProgress({ stage: "halfway" });
        await lift();
        return "done";
      },
    });
    const job = await service.start(scope, request);
    await eventually(async () => (await service.get(scope, job.id)).completedAt !== undefined);
    expect(await service.get(scope, job.id)).toMatchObject({
      status: "succeeded",
      progress: { stage: "halfway" },
    });
  });

  test("one interrupted record that cannot be rewritten does not keep the store closed", async () => {
    const root = await temporary("tool-job-rewrite-");
    const { service, started } = open(root);
    const job = await service.start(scope, request);
    await eventually(() => started.length === 1);
    const running = await readFile(join(root, job.id, "job.json"));
    await service.shutdown();
    await writeFile(join(root, job.id, "job.json"), running);
    await readOnly(join(root, job.id));
    expect(await open(root).service.get(scope, job.id)).toMatchObject({
      status: "interrupted",
      error: { code: "HOST_INTERRUPTED", retryable: true },
    });
  });
});

describe("tool programs that outlived their Host", () => {
  const posix = test.if(process.platform !== "win32");
  /** A program in its own process group, like every native tool on macOS and Linux. */
  async function program(): Promise<ChildProcess & { pid: number }> {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    await once(child, "spawn");
    cleanups.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await once(child, "exit");
    });
    return child as ChildProcess & { pid: number };
  }
  /** Without an init process, Linux keeps the number of a program that has ended. */
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      if (process.platform !== "linux") return true;
      return parseLinuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.state !== "Z";
    } catch {
      return false;
    }
  };
  /** The group of a tool that has ended itself while a program it had started still runs. */
  async function leftBehind() {
    const script = `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.stdout.write(String(child.pid), () => process.exit(0));`;
    const tool = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    tool.stdout!.on("data", (text) => (output += text));
    await once(tool, "close");
    const child = Number(output);
    const end = async () => {
      if (alive(child)) process.kill(child, "SIGKILL");
      await eventually(() => !alive(child));
    };
    cleanups.push(end);
    return { tool: tool.pid!, child, end };
  }
  /** The record of a task that a killed Host leaves behind, last saved when `process` ran. */
  async function abandoned(process: ProcessMark) {
    const root = await temporary("tool-job-abandoned-");
    const { service, started } = open(root);
    const job = await service.start(scope, request);
    await eventually(() => started.length === 1);
    const value = await record(root, job.id);
    await service.shutdown();
    const left = { ...value, process, updatedAt: process.at };
    await writeFile(join(root, job.id, "job.json"), JSON.stringify(left));
    return { root, id: job.id };
  }

  /** Run `source` as a task's tool in a real Host, and kill that Host while the task works. */
  async function killedHost(source: string) {
    const root = await temporary("tool-job-orphan-");
    const bin = join(root, "bin");
    for (const name of ["bin", "project", "app-data"]) await mkdir(join(root, name));
    const node = await resolvePanelExecutable("node");
    if (!node) throw new Error("Node fixture runtime is unavailable");
    await symlink(node, join(bin, "node"));
    const entry = join(root, "entry.mjs");
    await writeFile(entry, source);
    const sha256 = createHash("sha256").update(source).digest("hex");
    const local = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
    const host = join(root, "host.mjs");
    await writeFile(
      host,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const { PanelAppProcessService } = await import(${local("./process-service.ts")});
const { PanelResourceService } = await import(${local("./resources/service.ts")});
const { createPanelToolExecutor } = await import(${local("./tool-executor.ts")});
const { PanelToolJobService } = await import(${local("./tool-jobs.ts")});
export function openHost(root) {
  const entry = ${JSON.stringify({ path: entry, sha256 })};
  const allow = async () => {};
  let guestId = 1;
  const processes = new PanelAppProcessService({
    env: { PATH: join(root, "bin") },
    confirmExecution: async () => true,
    isOwnerAuthorized: () => true,
    resolvePackageEntry: async () => entry,
  });
  const resources = new PanelResourceService({
    rootDirectory: join(root, "assets"),
    isScopeAuthorized: () => true,
  });
  const executor = createPanelToolExecutor({
    processes,
    resources,
    sealedRoot: join(root, "sealed"),
    owner: (job, send) => ({ guestId: guestId++, ...job.scope, appTitle: "Fixture", send }),
    releaseOwner() {},
    appDataDirectory: async () => join(root, "app-data"),
    authorize: allow,
    authorizeConnections: allow,
  });
  const jobs = new PanelToolJobService({ rootDir: join(root, "jobs"), ...executor });
  return { jobs, async close() { await jobs.shutdown(); await processes.close(); await resources.shutdown(); } };
}
if (process.argv[2] === "start") {
  const { jobs } = openHost(${JSON.stringify(root)});
  const job = await jobs.start(${JSON.stringify(scope)}, {
    entry: { name: "fixture", sha256: ${JSON.stringify(sha256)} },
    input: { request: {} },
    recovery: "retry",
  });
  writeFileSync(${JSON.stringify(join(root, "started"))}, job.id);
}`,
    );
    let id = "";
    /** Who has written so far, one pid for each write. */
    const written = async () => {
      const file = join(root, "jobs", id, "work", "written.txt");
      return (await readFile(file, "utf8").catch(() => "")).split("\n");
    };
    const first = Bun.spawn([process.execPath, host, "start"], { stdout: "ignore" });
    cleanups.push(async () => {
      first.kill("SIGKILL");
      await first.exited;
    });
    await eventually(async () => {
      id = await readFile(join(root, "started"), "utf8").catch(() => "");
      return !!id && (await written()).length > 3;
    }, 60_000);
    const writer = Number((await written())[0]);
    cleanups.push(() => {
      if (alive(writer)) process.kill(writer, "SIGKILL");
    });
    first.kill("SIGKILL");
    await first.exited;
    const tool: number = (await record(join(root, "jobs"), id)).process.pid;
    const open = async () => {
      const next = (await import(host)).openHost(root);
      cleanups.push(() => next.close());
      return next.jobs as PanelToolJobService;
    };
    return { id, tool, writer, written, open };
  }
  const write = `setInterval(() => appendFileSync("written.txt", process.pid + "\\n"), 50);
setTimeout(() => process.exit(0), 60_000);`;
  for (const [left, toolEnds, source] of [
    // Quiet on purpose: a tool that prints nothing never notices that its Host is gone.
    [
      "a killed Host's tool",
      false,
      `import { appendFileSync } from "node:fs";
for await (const _ of process.stdin);
${write}`,
    ],
    // Reporting to a Host that is gone ends this one, but not the program it had started.
    [
      "what a killed Host's tool had started",
      true,
      `import { spawn } from "node:child_process";
for await (const _ of process.stdin);
const program = ${JSON.stringify(`const { appendFileSync } = require("node:fs");\n${write}`)};
spawn(process.execPath, ["-e", program], { stdio: "ignore" });
const progress = JSON.stringify({ type: "progress", progress: { stage: "working" } });
setInterval(() => process.stdout.write(progress + "\\n"), 50);`,
    ],
  ] as const)
    posix(
      `${left} is ended before the task can run again`,
      async () => {
        const { id, tool, writer, written, open } = await killedHost(source);
        if (toolEnds) await eventually(() => !alive(tool));
        else expect(writer).toBe(tool);
        expect(alive(writer)).toBe(true);

        const jobs = await open();
        expect(await jobs.get(scope, id)).toMatchObject({
          status: "interrupted",
          error: { code: "HOST_INTERRUPTED", retryable: true },
        });
        expect(alive(writer)).toBe(false);
        const before = (await written()).length;
        await jobs.retry(scope, id);
        await eventually(async () => (await written()).length > before + 3);
        const writers = new Set((await written()).slice(before).filter(Boolean));
        expect(writers.size).toBe(1);
        expect(writers.has(String(writer))).toBe(false);
        expect(JSON.stringify(await jobs.get(scope, id))).not.toContain('"process"');
      },
      120_000,
    );

  test("a starting Hub ends such a program before anyone uses its tasks", async () => {
    const other = await program();
    const { root } = await abandoned(await readProcessMark(other.pid));
    const data = await temporary("tool-job-hub-");
    await rename(root, join(data, "panel-tool-jobs"));
    const runtime = createPanelRuntime({
      cwd: data,
      dataDir: data,
      host: "hub",
      snapshot: async () => ({ workspace: data, hasProject: true, panels: [] }),
      ownerId: async () => undefined,
      isAuthorized: async () => false,
    });
    cleanups.push(() => runtime.close());
    await eventually(() => !alive(other.pid));
  });

  posix(
    "progress saved after a tool started a program proves where that program came from",
    async () => {
      const root = await temporary("tool-job-proof-");
      const { tool, child } = await leftBehind();
      let now = Date.now() - 3_600_000;
      const { service } = open(root, {
        now: () => now,
        execute: async (_job, { recordProcess, reportProgress, signal }) => {
          await recordProcess({ pid: tool, at: now, start: "ended" });
          // A program that the tool starts right after the last save is recognized too.
          now = Date.now() - 2_000;
          await reportProgress({ stage: "working" });
          if (!signal.aborted) await once(signal, "abort");
        },
      });
      const { id } = await service.start(scope, request);
      await eventually(async () => (await record(root, id)).progress !== undefined);
      const running = await readFile(join(root, id, "job.json"));
      await service.shutdown();
      await writeFile(join(root, id, "job.json"), running);
      expect((await open(root).service.get(scope, id)).error?.code).toBe("HOST_INTERRUPTED");
      expect(alive(child)).toBe(false);
    },
  );

  for (const [what, run, leave] of [
    // No start value: the pid is in use, but nothing proves whose process it is.
    [
      "a program that cannot be identified",
      test,
      async () => {
        const other = await program();
        const end = async () => {
          other.kill("SIGKILL");
          await once(other, "exit");
        };
        return { pid: other.pid, end, mark: { pid: other.pid, at: Date.now() } };
      },
    ],
    // It started long after the tool was last seen, so the number may have a new owner.
    [
      "a program in the group of a tool that ended",
      posix,
      async () => {
        const { tool, child, end } = await leftBehind();
        return { pid: child, end, mark: { pid: tool, at: Date.now() - 30_000 } };
      },
    ],
  ] as const)
    run(`${what} is named, left alone and blocks a second run`, async () => {
      const { pid, end, mark } = await leave();
      const { root, id } = await abandoned(mark);
      const { service, started } = open(root);
      const job = await service.get(scope, id);
      expect(job).toMatchObject({ status: "interrupted", error: { code: "PROCESS_UNCONFIRMED" } });
      expect(job.error!.message).toContain(`（进程 ${pid}）`);
      expect(JSON.stringify(job)).not.toContain('"process"');
      await expect(service.retry(scope, id)).rejects.toMatchObject({ code: "PROCESS_UNCONFIRMED" });
      expect(started).toEqual([]);

      // Another restart proves no more, and the task runs once the program is gone.
      await service.shutdown();
      const next = open(root);
      expect((await next.service.get(scope, id)).error?.code).toBe("PROCESS_UNCONFIRMED");
      expect(alive(pid)).toBe(true);
      await end();
      await next.service.retry(scope, id);
      await eventually(() => next.started.length === 1);
      expect(await record(root, id)).not.toHaveProperty("process");
    });

  for (const [what, run, reuse] of [
    [
      "a pid that belongs to another program by now",
      test,
      async () => {
        const { pid } = await program();
        return { pid, mark: { pid, at: 1, start: "linux:earlier-boot:1" } };
      },
    ],
    // Nothing outlives a restart of the computer, so this group cannot be the tool's.
    [
      "a group with the number of a tool from before a restart",
      posix,
      async () => {
        const { tool, child } = await leftBehind();
        return { pid: child, mark: { pid: tool, at: Date.now() - (uptime() + 60) * 1_000 } };
      },
    ],
  ] as const)
    run(`${what} neither blocks nor is touched`, async () => {
      const { pid, mark } = await reuse();
      const { root, id } = await abandoned(mark);
      const { service, started } = open(root);
      expect((await service.get(scope, id)).error?.code).toBe("HOST_INTERRUPTED");
      await service.retry(scope, id);
      await eventually(() => started.length === 1);
      expect(alive(pid)).toBe(true);
    });
});
