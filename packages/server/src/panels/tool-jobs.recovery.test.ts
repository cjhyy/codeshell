import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProcessMark } from "@cjhyy/code-shell-core/internal";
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
  const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
  /** The record a killed Host leaves behind for a task that had started `process`. */
  async function abandoned(process: object) {
    const root = await temporary("tool-job-abandoned-");
    const { service, started } = open(root);
    const job = await service.start(scope, request);
    await eventually(() => started.length === 1);
    const value = await record(root, job.id);
    await service.shutdown();
    await writeFile(join(root, job.id, "job.json"), JSON.stringify({ ...value, process }));
    return { root, id: job.id };
  }

  test.if(process.platform !== "win32")(
    "a killed Host's tool is ended before its task can run again",
    async () => {
      const root = await temporary("tool-job-orphan-");
      const bin = join(root, "bin");
      for (const name of ["bin", "project", "app-data"]) await mkdir(join(root, name));
      const node = await resolvePanelExecutable("node");
      if (!node) throw new Error("Node fixture runtime is unavailable");
      await symlink(node, join(bin, "node"));
      // Quiet on purpose: a tool that prints nothing never notices that its Host is gone.
      const source = `import { appendFileSync } from "node:fs";
for await (const _ of process.stdin);
setInterval(() => appendFileSync("written.txt", process.pid + "\\n"), 50);
setTimeout(() => process.exit(0), 60_000);`;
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
      const written = async (id: string) =>
        (
          await readFile(join(root, "jobs", id, "work", "written.txt"), "utf8").catch(() => "")
        ).split("\n");
      const first = Bun.spawn([process.execPath, host, "start"], { stdout: "ignore" });
      cleanups.push(async () => {
        first.kill("SIGKILL");
        await first.exited;
      });
      let id = "";
      await eventually(async () => {
        id = await readFile(join(root, "started"), "utf8").catch(() => "");
        return !!id && (await written(id)).length > 3;
      }, 60_000);
      const orphan = Number((await written(id))[0]);
      cleanups.push(() => {
        try {
          process.kill(orphan, "SIGKILL");
        } catch {
          /* The recovered Host already ended it. */
        }
      });
      first.kill("SIGKILL");
      await first.exited;
      expect(() => process.kill(orphan, 0)).not.toThrow();

      const next = (await import(host)).openHost(root);
      cleanups.push(() => next.close());
      expect(await next.jobs.get(scope, id)).toMatchObject({
        status: "interrupted",
        error: { code: "HOST_INTERRUPTED", retryable: true },
      });
      expect(() => process.kill(orphan, 0)).toThrow();
      const before = (await written(id)).length;
      await next.jobs.retry(scope, id);
      await eventually(async () => (await written(id)).length > before + 3);
      const writers = new Set((await written(id)).slice(before).filter(Boolean));
      expect(writers.size).toBe(1);
      expect(writers.has(String(orphan))).toBe(false);
      expect(JSON.stringify(await next.jobs.get(scope, id))).not.toContain('"process"');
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
    await eventually(() => !running(other));
  });

  test("a program that cannot be identified is left alone and blocks a second run", async () => {
    const other = await program();
    // No start value: the pid is in use, but nothing proves whose process it is.
    const { root, id } = await abandoned({ pid: other.pid, at: Date.now() });
    const { service, started } = open(root);
    const job = await service.get(scope, id);
    expect(job).toMatchObject({ status: "interrupted", error: { code: "PROCESS_UNCONFIRMED" } });
    expect(job.error!.message).toContain(String(other.pid));
    expect(JSON.stringify(job)).not.toContain('"process"');
    await expect(service.retry(scope, id)).rejects.toMatchObject({ code: "PROCESS_UNCONFIRMED" });
    expect(running(other)).toBe(true);
    expect(started).toEqual([]);

    // The evidence survives another restart, and the task runs once the program is gone.
    await service.shutdown();
    const next = open(root);
    expect((await next.service.get(scope, id)).error?.code).toBe("PROCESS_UNCONFIRMED");
    other.kill("SIGKILL");
    await once(other, "exit");
    await next.service.retry(scope, id);
    await eventually(() => next.started.length === 1);
    expect(await record(root, id)).not.toHaveProperty("process");
  });

  test("a pid that belongs to another program by now neither blocks nor is touched", async () => {
    const other = await program();
    const { root, id } = await abandoned({ pid: other.pid, at: 1, start: "linux:earlier-boot:1" });
    const { service, started } = open(root);
    expect((await service.get(scope, id)).error?.code).toBe("HOST_INTERRUPTED");
    await service.retry(scope, id);
    await eventually(() => started.length === 1);
    expect(running(other)).toBe(true);
  });
});
