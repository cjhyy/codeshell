import { panelExecutionGate } from "./execution-gate.js";
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PanelToolJobService,
  toolJobLimits,
  type PanelToolJobServiceOptions,
  type ToolJob,
  type ToolJobContext,
  type ToolJobScope,
} from "./tool-jobs.js";

const scope: ToolJobScope = { appId: "fixture", projectPath: "/fixture-workspace", revision: "r1" };
const request = {
  entry: { name: "fixture", sha256: "a".repeat(64) },
  input: { text: "中文" },
  recovery: "retry" as const,
};
async function eventually<T>(operation: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    const result = await operation();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("tool job fixture timed out");
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("durable native tool jobs", () => {
  const roots: string[] = [];
  const services: PanelToolJobService[] = [];
  const gates: Array<ReturnType<typeof deferred<unknown>>> = [];
  afterEach(async () => {
    for (const gate of gates.splice(0)) gate.resolve(null);
    for (const service of services.splice(0)) await service.shutdown();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  function service(rootDir: string, options: Partial<PanelToolJobServiceOptions> = {}) {
    const instance = new PanelToolJobService({
      rootDir,
      execute: async (job) => ({ received: job.input }),
      ...options,
    });
    services.push(instance);
    return instance;
  }
  async function fixture(options: Partial<PanelToolJobServiceOptions> = {}) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "panel-tool-jobs-")));
    roots.push(root);
    const instance = service(root, options);
    await instance.initialize();
    return { root, service: instance };
  }
  const finished = (service: PanelToolJobService, id: string) =>
    eventually(async () => {
      const job = await service.get(scope, id);
      return ["succeeded", "failed", "cancelled", "interrupted"].includes(job.status)
        ? job
        : undefined;
    });
  function controlled() {
    const calls: Array<{
      job: ToolJob;
      context: ToolJobContext;
      gate: ReturnType<typeof deferred<unknown>>;
    }> = [];
    const execute = async (job: ToolJob, context: ToolJobContext) => {
      const gate = deferred<unknown>();
      gates.push(gate);
      calls.push({ job, context, gate });
      return gate.promise;
    };
    return { calls, execute };
  }

  test("Host package identity survives queued restart, explicit retry and duplicate submission", async () => {
    const identity = { version: "1.0.0", packageDigest: "b".repeat(64) };
    const f = await fixture({ describePackage: async () => identity });
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    const input = {
      ...request,
      requestKey: "package-identity",
      package: { version: "spoofed", packageDigest: "c".repeat(64) },
    };
    const job = await f.service.start(scope, input);
    expect(job.package).toEqual(identity);
    expect(JSON.parse(await readFile(join(f.root, job.id, "job.json"), "utf8")).package).toEqual(
      identity,
    );
    await f.service.shutdown();
    const calls: ToolJob[] = [];
    const reopened = service(f.root, {
      describePackage: async () => identity,
      execute: async (task) => {
        calls.push(task);
        return "completed";
      },
    });
    expect(await reopened.get(scope, job.id)).toMatchObject({
      package: identity,
      status: "interrupted",
      readOnly: false,
    });
    expect(calls).toHaveLength(0);
    expect((await reopened.start(scope, input)).id).toBe(job.id);
    await reopened.retry(scope, job.id);
    await reopened.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 1 });
    expect(await finished(reopened, job.id)).toMatchObject({
      package: identity,
      status: "succeeded",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.package).toEqual(identity);
    expect((await reopened.list({ ...scope, revision: "r2" }))[0]).toMatchObject({
      package: identity,
      readOnly: true,
    });
  });

  test("retry rejects changed content even at the same version and revision without relabeling history", async () => {
    const original = { version: "1.0.0", packageDigest: "b".repeat(64) };
    let selected = original;
    let executions = 0;
    const f = await fixture({
      describePackage: async () => selected,
      execute: async () => {
        executions++;
        return null;
      },
    });
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    const job = await f.service.start(scope, request);
    await f.service.cancel(scope, job.id);
    const before = await f.service.get(scope, job.id);
    selected = { ...original, packageDigest: "c".repeat(64) };
    await expect(f.service.retry(scope, job.id)).rejects.toMatchObject({ code: "PACKAGE_CHANGED" });
    expect(await f.service.get(scope, job.id)).toEqual(before);
    expect(executions).toBe(0);
    selected = original;
    await f.service.retry(scope, job.id);
    await f.service.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 1 });
    expect((await finished(f.service, job.id)).status).toBe("succeeded");
    expect(executions).toBe(1);
  });

  test("package changes during input preparation or while queued cannot launch a different program", async () => {
    const original = { version: "1.0.0", packageDigest: "b".repeat(64) };
    let selected = original;
    let changeDuringPreparation = true;
    let executions = 0;
    const f = await fixture({
      describePackage: async () => selected,
      prepareInput: async (_scope, input) => {
        if (changeDuringPreparation) selected = { ...original, packageDigest: "c".repeat(64) };
        return input;
      },
      execute: async () => {
        executions++;
        return null;
      },
    });
    await expect(f.service.start(scope, request)).rejects.toMatchObject({
      code: "PACKAGE_CHANGED",
    });
    expect(await f.service.list(scope)).toEqual([]);
    changeDuringPreparation = false;
    selected = original;
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    const job = await f.service.start(scope, request);
    selected = { ...original, version: "2.0.0" };
    await f.service.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 1 });
    expect(await finished(f.service, job.id)).toMatchObject({
      package: original,
      status: "failed",
      error: { code: "PACKAGE_CHANGED", retryable: true },
    });
    expect(executions).toBe(0);
  });

  test("legacy history stays readable without inventing a package or retrying on a newer Host", async () => {
    const f = await fixture();
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    const job = await f.service.start(scope, request);
    await f.service.shutdown();
    const reopened = service(f.root, {
      describePackage: async () => ({ version: "2.0.0", packageDigest: "c".repeat(64) }),
      execute: async () => {
        throw new Error("must not execute");
      },
    });
    const history = await reopened.get(scope, job.id);
    expect(history).toMatchObject({ status: "interrupted", readOnly: true });
    expect(history.package).toBeUndefined();
    await expect(reopened.retry(scope, job.id)).rejects.toMatchObject({ code: "PACKAGE_UNKNOWN" });
    expect((await reopened.list(scope))[0]!.package).toBeUndefined();
  });

  test("missing package inspection fails closed while retaining the original job for repair", async () => {
    const identity = { version: "1.0.0", packageDigest: "b".repeat(64) };
    let unavailable = false;
    const f = await fixture({
      describePackage: async () => {
        if (unavailable) throw new Error("missing package");
        return identity;
      },
    });
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    const job = await f.service.start(scope, request);
    await f.service.cancel(scope, job.id);
    unavailable = true;
    await expect(f.service.retry(scope, job.id)).rejects.toMatchObject({
      code: "PACKAGE_UNAVAILABLE",
    });
    expect((await f.service.get(scope, job.id)).package).toEqual(identity);
    await f.service.shutdown();
    const oldHost = service(f.root);
    await expect(oldHost.retry(scope, job.id)).rejects.toMatchObject({
      code: "PACKAGE_UNAVAILABLE",
    });
    expect((await oldHost.get(scope, job.id)).package).toEqual(identity);
  });

  test("package mutation cannot pass admission authorization, queued work, cancellation cleanup or retry", async () => {
    const authorization = deferred<boolean>();
    let authorizing = false;
    const execution = controlled();
    const f = await fixture({
      execute: execution.execute,
      isAuthorized: async () => {
        authorizing = true;
        return authorization.promise;
      },
    });
    const matches = (value: ToolJobScope | { appId: string; projectPath: string }) =>
      value.appId === scope.appId && value.projectPath === scope.projectPath;
    const mutate = () => panelExecutionGate.mutate(matches, async () => {});
    const starting = f.service.start(scope, request);
    try {
      await eventually(async () => authorizing || undefined);
      expect(f.service.activeCount()).toBe(0); // Waiting for authorization is not yet a stored job.
      await expect(mutate()).rejects.toThrow("正在提交");
    } finally {
      authorization.resolve(true);
    }
    const job = await starting;
    await eventually(async () => execution.calls.length === 1 || undefined);
    await expect(mutate()).rejects.toThrow("正在提交");
    const cancelling = f.service.cancel(scope, job.id);
    await eventually(async () => execution.calls[0]!.context.signal.aborted || undefined);
    await expect(mutate()).rejects.toThrow("正在提交");
    execution.calls[0]!.gate.resolve(null);
    await cancelling;
    await mutate();
    await panelExecutionGate.mutate(matches, async () => {
      await expect(f.service.start(scope, request)).rejects.toThrow("正在更新");
      await expect(f.service.retry(scope, job.id)).rejects.toThrow("正在更新");
    });
    await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 });
    await f.service.retry(scope, job.id);
    await expect(mutate()).rejects.toThrow("排队");
    await f.service.cancel(scope, job.id);
    await mutate();
  });

  test("a full durable queue stays paused without a page and honors scope concurrency", async () => {
    const execution = controlled();
    const f = await fixture({ execute: execution.execute });
    expect(
      await f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 }),
    ).toEqual({ saved: true, queue: { revision: 1, paused: true, maxConcurrent: 1 } });
    const ids: string[] = [];
    for (let i = 0; i < toolJobLimits.maxQueuedPerScope; i++)
      ids.push((await f.service.start(scope, { ...request, requestKey: `item-${i}` })).id);
    expect(ids.length).toBeGreaterThanOrEqual(100);
    expect(execution.calls).toHaveLength(0);
    await expect(
      f.service.start(scope, { ...request, requestKey: "over-capacity" }),
    ).rejects.toThrow("too many queued");
    // Retrying a terminal record must obey the same admission capacity as new work.
    await f.service.cancel(scope, ids[ids.length - 1]!);
    await f.service.start(scope, { ...request, requestKey: "replacement" });
    await expect(f.service.retry(scope, ids[ids.length - 1]!)).rejects.toThrow("too many queued");
    await f.service.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 1 });
    await eventually(async () => (execution.calls.length === 1 ? true : undefined));
    const other = { ...scope, projectPath: "/other-project" };
    const foreign = await f.service.start(other, request);
    await eventually(async () => (execution.calls.length === 2 ? true : undefined));
    expect(execution.calls[1]!.job.id).toBe(foreign.id);
    // Pausing does not cancel active work, but holds every remaining admission.
    await f.service.setQueue(scope, { expectedRevision: 2, paused: true, maxConcurrent: 1 });
    expect(execution.calls[0]!.context.signal.aborted).toBe(false);
    execution.calls[0]!.gate.resolve({ completed: true });
    await finished(f.service, ids[0]!);
    expect((await f.service.get(scope, ids[1]!)).status).toBe("queued");
    expect(execution.calls).toHaveLength(2);
    await f.service.setQueue(scope, { expectedRevision: 3, paused: false, maxConcurrent: 1 });
    await eventually(async () => (execution.calls.length === 3 ? true : undefined));
    expect(execution.calls[2]!.job.id).toBe(ids[1]);
    await f.service.setQueue(scope, { expectedRevision: 4, paused: true, maxConcurrent: 1 });
  });

  test("queue changes compare revisions across devices and survive Host restart", async () => {
    const f = await fixture();
    const changes = await Promise.all([
      f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 }),
      f.service.setQueue(scope, { expectedRevision: 0, paused: false, maxConcurrent: 2 }),
    ]);
    expect(changes.filter((result) => result.saved)).toHaveLength(1);
    expect(changes[1]).toEqual({ saved: false, queue: changes[0]!.queue });
    const waiting = await f.service.start(scope, request);
    await f.service.shutdown();
    const reopened = service(f.root);
    expect(await reopened.getQueue(scope)).toEqual(changes[0]!.queue);
    expect((await reopened.get(scope, waiting.id)).status).toBe("interrupted");
    await reopened.retry(scope, waiting.id);
    expect((await reopened.get(scope, waiting.id)).status).toBe("queued");
    expect(await reopened.getQueue({ ...scope, revision: "new-package" })).toEqual({
      revision: 0,
      paused: false,
      maxConcurrent: 2,
    });
    await reopened.setQueue(scope, { expectedRevision: 1, paused: false, maxConcurrent: 1 });
    expect((await finished(reopened, waiting.id)).status).toBe("succeeded");
  });

  test("queue validation, revoked access and corrupt catalog fail without starting work", async () => {
    let authorized = true;
    const f = await fixture({ isAuthorized: () => authorized });
    for (const update of [
      { expectedRevision: -1, paused: true, maxConcurrent: 1 },
      { expectedRevision: 0, paused: true, maxConcurrent: 0 },
      { expectedRevision: 0, paused: true, maxConcurrent: 3 },
      { expectedRevision: 0, paused: "yes", maxConcurrent: 1 },
    ])
      await expect(f.service.setQueue(scope, update as never)).rejects.toThrow("Invalid");
    authorized = false;
    await expect(f.service.getQueue(scope)).rejects.toThrow("authorized");
    await expect(
      f.service.setQueue(scope, { expectedRevision: 0, paused: true, maxConcurrent: 1 }),
    ).rejects.toThrow("authorized");
    await f.service.shutdown();
    await writeFile(join(f.root, "queues.json"), JSON.stringify({ malformed: true }));
    const invalid = service(f.root);
    await expect(invalid.initialize()).rejects.toThrow("Invalid tool queue catalog");
    services.splice(services.indexOf(invalid), 1); // failed initialization already releases its lock
  });

  test("request lookup distinguishes absent, accepted and foreign-scope work without starting anything", async () => {
    const f = await fixture();
    expect(await f.service.find(scope, "lost-reply")).toBeNull();
    const job = await f.service.start(scope, { ...request, requestKey: "lost-reply" });
    expect(job.requestKey).toBe("lost-reply");
    const found = await f.service.find(scope, "lost-reply");
    expect(found?.id).toBe(job.id);
    expect(found?.requestKey).toBe("lost-reply");
    expect((await f.service.get(scope, job.id)).requestKey).toBe("lost-reply");
    expect((await f.service.list(scope))[0]?.requestKey).toBe("lost-reply");
    expect(found).not.toHaveProperty("requestDigest");
    expect(await f.service.find({ ...scope, revision: "r2" }, "lost-reply")).toBeNull();
    expect(await f.service.find({ ...scope, projectPath: "/other" }, "lost-reply")).toBeNull();
    await expect(f.service.find(scope, "")).rejects.toThrow("request key");
    expect((await f.service.list(scope)).length).toBe(1);
  });

  test("shared subscriptions stay scoped, omit task inputs/results, detach, and isolate listener failures", async () => {
    const execution = controlled();
    const f = await fixture({ execute: execution.execute });
    const events: unknown[] = [];
    const otherScope = { ...scope, projectPath: "/other-workspace" };
    const wrongRevision = { ...scope, revision: "r2" };
    const foreignEvents: unknown[] = [];
    f.service.subscribe(scope, () => {
      throw new Error("disconnected viewer");
    });
    const stop = f.service.subscribe(scope, (event) => events.push(event));
    f.service.subscribe(otherScope, (event) => foreignEvents.push(event));
    f.service.subscribe(wrongRevision, (event) => foreignEvents.push(event));
    const job = await f.service.start(scope, request);
    await eventually(async () => (execution.calls.length ? true : undefined));
    await execution.calls[0]!.context.reportProgress({ stage: "working" });
    expect(events.length).toBeGreaterThanOrEqual(3);
    for (const event of events) {
      expect(event).not.toHaveProperty("input");
      expect(event).not.toHaveProperty("result");
      expect(event).toMatchObject({ id: job.id });
    }
    expect(foreignEvents).toEqual([]);
    expect(await f.service.has(scope, job.id)).toBe(true);
    expect(await f.service.has(otherScope, job.id)).toBe(false);
    stop();
    const count = events.length;
    execution.calls[0]!.gate.resolve({ privateOutput: "result" });
    expect((await finished(f.service, job.id)).status).toBe("succeeded");
    expect(events).toHaveLength(count);
  });

  test("cancelled input preparation cannot publish even if its preparer returns normally", async () => {
    const entered = deferred<AbortSignal>();
    const release = deferred<unknown>();
    gates.push(release);
    let executions = 0;
    const f = await fixture({
      prepareInput: async (_scope, input, _workDir, signal) => {
        entered.resolve(signal);
        await release.promise;
        return input;
      },
      execute: async () => {
        executions++;
      },
    });
    const controller = new AbortController();
    const pending = f.service.start(scope, request, controller.signal);
    const preparationSignal = await entered.promise;
    controller.abort();
    expect(preparationSignal.aborted).toBe(true);
    release.resolve(null);
    await expect(pending).rejects.toThrow("interrupted");
    expect(await f.service.list(scope)).toEqual([]);
    expect(executions).toBe(0);
    expect(f.service.activeCount()).toBe(0);
  });

  test("cancellation during queued publication cannot reach the executor", async () => {
    const controller = new AbortController();
    let executions = 0;
    const f = await fixture({
      onEvent: (job) => {
        if (job.status === "queued") controller.abort();
      },
      execute: async () => {
        executions++;
      },
    });
    await expect(f.service.start(scope, request, controller.signal)).rejects.toThrow();
    expect((await f.service.list(scope)).map((job) => job.status)).toEqual(["cancelled"]);
    expect(executions).toBe(0);
  });

  test("persists input snapshots, progress and results, and never returns a work directory", async () => {
    const events: ToolJob[] = [];
    const f = await fixture({
      prepareInput: async (_scope, input, workDir) => {
        await writeFile(join(workDir, "input.json"), JSON.stringify(input));
        return { snapshot: "input.json" };
      },
      execute: async (job, context) => {
        await context.reportProgress({ fraction: 0.5, stage: "working", message: "正在生成" });
        return {
          data: JSON.parse(
            await readFile(
              join(context.workDir, (job.input as { snapshot: string }).snapshot),
              "utf8",
            ),
          ),
        };
      },
      onEvent: (job) => {
        events.push(job);
      },
    });
    const started = await f.service.start(scope, request);
    const complete = await finished(f.service, started.id);
    expect(complete).toMatchObject({
      status: "succeeded",
      attempt: 1,
      result: { data: request.input },
      progress: { fraction: 1 },
    });
    expect(events.some((job) => job.progress?.fraction === 0.5)).toBe(true);
    expect(JSON.stringify(complete)).not.toContain(f.root);
    expect(complete).not.toHaveProperty("workDir");
    await f.service.shutdown();
    const reopened = service(f.root);
    expect(await reopened.get(scope, started.id)).toEqual(complete);
    expect((await reopened.list(scope)).map((job) => job.id)).toEqual([started.id]);
  });

  test("queues at most two executors and cancellation waits for the actual executor exit", async () => {
    const c = controlled();
    const f = await fixture({ execute: c.execute });
    const jobs = await Promise.all(
      [0, 1, 2].map((index) => f.service.start(scope, { ...request, input: { index } })),
    );
    await eventually(async () => (c.calls.length === 2 ? true : undefined));
    const queued = (await f.service.list(scope)).find((job) => job.status === "queued")!;
    expect((await f.service.cancel(scope, queued.id)).status).toBe("cancelled");
    expect(c.calls).toHaveLength(2);
    const active = c.calls[0]!;
    let returned = false;
    const cancel = f.service.cancel(scope, active.job.id).then((job) => {
      returned = true;
      return job;
    });
    await eventually(async () => (active.context.signal.aborted ? true : undefined));
    expect((await f.service.get(scope, active.job.id)).status).toBe("cancelling");
    expect(returned).toBe(false);
    active.gate.resolve({ ignoredAfterCancel: true });
    expect((await cancel).status).toBe("cancelled");
    expect(await f.service.get(scope, active.job.id)).not.toHaveProperty("result");
    c.calls[1]!.gate.resolve(null);
    await finished(f.service, c.calls[1]!.job.id);
    expect(jobs).toHaveLength(3);
  });

  test.each([true, false])(
    "a failed final record write preserves the outcome and retry decision (success %s)",
    async (success) => {
      const c = controlled();
      const events: ToolJob[] = [];
      const f = await fixture({ execute: c.execute, onEvent: (job) => events.push(job) });
      const viewed: string[] = [];
      f.service.subscribe(scope, (job) => viewed.push(job.status));
      const started = await f.service.start(scope, request);
      await eventually(async () => (c.calls.length ? true : undefined));
      const jobDir = join(f.root, started.id);
      await chmod(jobDir, 0o500);
      try {
        if (success) c.calls[0]!.gate.resolve({ output: "completed" });
        else
          c.calls[0]!.gate.reject(
            Object.assign(Error("already processed"), { code: "FINAL", retryable: false }),
          );
        const settled = await finished(f.service, started.id);
        const outcome = success
          ? { status: "succeeded", result: { output: "completed" } }
          : { status: "failed", error: { code: "FINAL", retryable: false } };
        expect(settled).toMatchObject(outcome);
        expect(f.service.activeCount()).toBe(0);
        expect(events.at(-1)).toMatchObject(outcome);
        expect(viewed.at(-1)).toBe(outcome.status);
        // The record on disk still says running until storage accepts writes again.
        expect(JSON.parse(await readFile(join(jobDir, "job.json"), "utf8")).status).toBe("running");
      } finally {
        await chmod(jobDir, 0o700);
      }
      await expect(f.service.retry(scope, started.id)).rejects.toThrow();
      await eventually(async () =>
        JSON.parse(await readFile(join(jobDir, "job.json"), "utf8")).status ===
        (success ? "succeeded" : "failed")
          ? true
          : undefined,
      );
      expect(c.calls).toHaveLength(1);
    },
  );

  test("shutdown awaits executors and reopens as interrupted without rerunning", async () => {
    const c = controlled();
    const f = await fixture({ execute: c.execute });
    const started = await f.service.start(scope, request);
    await eventually(async () => (c.calls.length ? true : undefined));
    let closed = false;
    const shutdown = f.service.shutdown().then(() => {
      closed = true;
    });
    await eventually(async () => (c.calls[0]!.context.signal.aborted ? true : undefined));
    expect(closed).toBe(false);
    c.calls[0]!.gate.resolve(null);
    await shutdown;
    let reruns = 0;
    const reopened = service(f.root, {
      execute: async () => {
        reruns++;
        return null;
      },
    });
    const interrupted = await reopened.get(scope, started.id);
    expect(interrupted).toMatchObject({
      status: "interrupted",
      error: { code: "HOST_INTERRUPTED", retryable: true },
    });
    expect(reruns).toBe(0);
    await reopened.retry(scope, started.id);
    expect(await finished(reopened, started.id)).toMatchObject({ status: "succeeded", attempt: 2 });
    expect(reruns).toBe(1);
  });

  test("abandoned running records become interrupted; old revisions are read-only", async () => {
    const f = await fixture();
    const started = await f.service.start(scope, request);
    await finished(f.service, started.id);
    await f.service.shutdown();
    const file = join(f.root, started.id, "job.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    record.status = "running";
    delete record.result;
    delete record.completedAt;
    await writeFile(file, JSON.stringify(record));
    let calls = 0;
    const reopened = service(f.root, {
      execute: async () => {
        calls++;
        return null;
      },
    });
    const nextScope = { ...scope, revision: "r2" };
    expect(await reopened.get(nextScope, started.id)).toMatchObject({
      status: "interrupted",
      readOnly: true,
    });
    expect((await reopened.list(nextScope))[0]!.readOnly).toBe(true);
    await expect(reopened.retry(nextScope, started.id)).rejects.toThrow(/read-only/);
    await expect(reopened.cancel(nextScope, started.id)).rejects.toThrow(/read-only/);
    await expect(reopened.get({ ...scope, projectPath: "/other" }, started.id)).rejects.toThrow(
      /does not belong/,
    );
    expect(calls).toBe(0);
  });

  test("manual and explicitly non-retryable failures require a new request", async () => {
    const f = await fixture({
      execute: async () => {
        throw Object.assign(new Error("do not repeat"), {
          code: "BILLING_FAILED",
          retryable: false,
        });
      },
    });
    const first = await f.service.start(scope, request);
    expect(await finished(f.service, first.id)).toMatchObject({
      status: "failed",
      error: { code: "BILLING_FAILED", retryable: false },
    });
    await expect(f.service.retry(scope, first.id)).rejects.toThrow(/manually reviewed/);
    const second = await f.service.start(scope, { ...request, recovery: "manual" });
    await finished(f.service, second.id);
    await expect(f.service.retry(scope, second.id)).rejects.toThrow(/manually reviewed/);
  });

  test("request keys deduplicate committed tasks and reject changed inputs", async () => {
    let calls = 0;
    const f = await fixture({
      execute: async () => {
        calls++;
        return null;
      },
    });
    const first = await f.service.start(scope, { ...request, requestKey: "once" });
    await finished(f.service, first.id);
    expect((await f.service.start(scope, { ...request, requestKey: "once" })).id).toBe(first.id);
    await expect(
      f.service.start(scope, { ...request, input: { changed: true }, requestKey: "once" }),
    ).rejects.toThrow(/different input/);
    expect(calls).toBe(1);
  });

  test("concurrent identical starts share input preparation and one task ID", async () => {
    let prepared = 0,
      executed = 0;
    const gate = deferred<unknown>();
    gates.push(gate);
    const f = await fixture({
      prepareInput: async (_scope, input) => {
        prepared++;
        await gate.promise;
        return input;
      },
      execute: async () => {
        executed++;
        return null;
      },
    });
    const starts = Array.from({ length: 8 }, () =>
      f.service.start(scope, { ...request, requestKey: "shared" }),
    );
    await eventually(async () => (prepared ? true : undefined));
    await expect(
      f.service.start(scope, { ...request, input: { wrong: true }, requestKey: "shared" }),
    ).rejects.toThrow(/different input/);
    gate.resolve(null);
    const jobs = await Promise.all(starts);
    expect(new Set(jobs.map((job) => job.id)).size).toBe(1);
    expect(prepared).toBe(1);
    await finished(f.service, jobs[0]!.id);
    expect(executed).toBe(1);
  });

  test("cancelling a duplicate waiter does not cancel the original task preparation", async () => {
    const gate = deferred<unknown>();
    gates.push(gate);
    let signal: AbortSignal | undefined;
    const f = await fixture({
      prepareInput: async (_scope, input, _work, supplied) => {
        signal = supplied;
        await gate.promise;
        return input;
      },
    });
    const original = f.service.start(scope, { ...request, requestKey: "shared" });
    await eventually(async () => (signal ? true : undefined));
    const controller = new AbortController();
    const duplicate = f.service.start(
      scope,
      { ...request, requestKey: "shared" },
      controller.signal,
    );
    controller.abort(new Error("duplicate closed"));
    await expect(duplicate).rejects.toThrow("duplicate closed");
    expect(signal!.aborted).toBe(false);
    gate.resolve(null);
    const job = await original;
    expect((await finished(f.service, job.id)).status).toBe("succeeded");
  });

  test("failed shared preparation rejects all waiters and permits a later explicit retry", async () => {
    const gate = deferred<unknown>();
    gates.push(gate);
    let failure = true,
      prepared = 0;
    const f = await fixture({
      prepareInput: async (_scope, input) => {
        prepared++;
        await gate.promise;
        if (failure) throw new Error("input unavailable");
        return input;
      },
    });
    const pending = [
      f.service.start(scope, { ...request, requestKey: "shared" }),
      f.service.start(scope, { ...request, requestKey: "shared" }),
    ];
    const results = Promise.allSettled(pending);
    await eventually(async () => (prepared ? true : undefined));
    gate.resolve(null);
    expect(
      (await results).every(
        (value) => value.status === "rejected" && value.reason.message === "input unavailable",
      ),
    ).toBe(true);
    expect(await f.service.list(scope)).toEqual([]);
    failure = false;
    const job = await f.service.start(scope, { ...request, requestKey: "shared" });
    expect((await finished(f.service, job.id)).status).toBe("succeeded");
  });

  test("revocation stops native work, denies new reads, and disables retry", async () => {
    let allowed = true;
    const c = controlled();
    const f = await fixture({ execute: c.execute, isAuthorized: () => allowed });
    const job = await f.service.start(scope, request);
    await eventually(async () => (c.calls.length ? true : undefined));
    allowed = false;
    const revoke = f.service.cancelApp(scope.appId);
    await eventually(async () => (c.calls[0]!.context.signal.aborted ? true : undefined));
    await expect(f.service.get(scope, job.id)).rejects.toThrow(/no longer authorized/);
    c.calls[0]!.gate.resolve(null);
    await revoke;
    allowed = true;
    expect(await f.service.get(scope, job.id)).toMatchObject({
      status: "cancelled",
      error: { code: "APP_REVOKED", retryable: false },
    });
    await expect(f.service.retry(scope, job.id)).rejects.toThrow(/manually reviewed/);
  });

  test("one Host owns a store, and interrupted input preparation cannot enter the queue", async () => {
    const preparing = deferred<void>();
    let signal: AbortSignal | undefined;
    let executions = 0;
    const f = await fixture({
      prepareInput: async (_scope, input, _directory, suppliedSignal) => {
        signal = suppliedSignal;
        await preparing.promise;
        return input;
      },
      execute: async () => {
        executions++;
        return null;
      },
    });
    const second = new PanelToolJobService({ rootDir: f.root, execute: async () => null });
    await expect(second.initialize()).rejects.toThrow(/already owned/);
    const pending = f.service.start(scope, request);
    await eventually(async () => (signal ? true : undefined));
    const shutdown = f.service.shutdown();
    await eventually(async () => (signal!.aborted ? true : undefined));
    preparing.resolve();
    await expect(pending).rejects.toThrow(/interrupted/);
    await shutdown;
    expect(executions).toBe(0);
    const reopened = service(f.root);
    expect(await reopened.list(scope)).toEqual([]);
  });
});
