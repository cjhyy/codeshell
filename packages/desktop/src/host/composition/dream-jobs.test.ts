import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HostDreamJobs } from "./dream-jobs.js";

let root: string;
let jobs: HostDreamJobs;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codeshell-manual-dream-worker-"));
  const entry = join(root, "worker.mjs");
  writeFileSync(
    entry,
    `
    import { parentPort, threadId, workerData } from "node:worker_threads";
    const state = workerData.permit;
    Atomics.store(state, 1, threadId);
    if (Atomics.load(state, 2) === 1) parentPort.once("message", (msg) => {
      if (msg === "cancel") {
        Atomics.store(state, 3, 1);
        parentPort.postMessage({error:"cancelled"});
      }
    });
    else if (Atomics.load(state, 2) === 2) setInterval(() => {}, 60000);
    else parentPort.postMessage({result:{ran:true,summary:"pass"}});
  `,
  );
  jobs = new HostDreamJobs(pathToFileURL(entry));
});
afterEach(async () => {
  await jobs.close();
  rmSync(root, { recursive: true, force: true });
});

function request(wait = false) {
  const controller = new AbortController();
  const permit = new Int32Array(new SharedArrayBuffer(16));
  permit[2] = Number(wait);
  return {
    controller,
    permit,
    signal: controller.signal,
    requestId: crypto.randomUUID(),
    assertCurrent() {
      controller.signal.throwIfAborted();
    },
  };
}

async function started(permit: Int32Array) {
  const deadline = Date.now() + 4000;
  while (!Atomics.load(permit, 1) && Date.now() < deadline) await Bun.sleep(10);
  expect(Atomics.load(permit, 1)).toBeGreaterThan(0);
}

test("a withdrawn queued Dream never starts, and the next grant gets its own worker", async () => {
  const first = request(true),
    queued = request(),
    next = request();
  const a = jobs.run({ level: "user" }, first);
  await started(first.permit);
  const b = jobs.run({ level: "user" }, queued);
  const c = jobs.run({ level: "user" }, next);
  queued.controller.abort();
  await expect(b).rejects.toThrow();
  expect(Atomics.load(queued.permit, 1)).toBe(0);
  expect(Atomics.load(next.permit, 1)).toBe(0);
  first.controller.abort();
  await expect(a).rejects.toThrow();
  expect(await c).toEqual({ ran: true, summary: "pass" });
  expect(Atomics.load(first.permit, 3)).toBe(1);
  expect(Atomics.load(next.permit, 1)).not.toBe(Atomics.load(first.permit, 1));
});

test("host shutdown drains the running worker and rejects future admission", async () => {
  const grant = request(true);
  const run = jobs.run({ level: "user" }, grant);
  await started(grant.permit);
  const closing = jobs.close();
  await expect(run).rejects.toThrow();
  await closing;
  expect(Atomics.load(grant.permit, 3)).toBe(1);
  expect(() => jobs.run({ level: "user" }, request())).toThrow();
});

test("a worker that ignores cancellation cannot hold the shared queue", async () => {
  const grant = request();
  Atomics.store(grant.permit, 2, 2);
  const running = jobs.run({ level: "user" }, grant);
  await started(grant.permit);
  const next = jobs.run({ level: "user" }, request());
  grant.controller.abort();
  await expect(running).rejects.toThrow();
  expect(await next).toEqual({ ran: true, summary: "pass" });
});

test("shutdown can drain before the login-shell environment arrives", async () => {
  const startup = Promise.withResolvers<void>();
  jobs = new HostDreamJobs(pathToFileURL(join(root, "worker.mjs")), startup.promise);
  const grant = request();
  const running = jobs.run({ level: "user" }, grant);
  await Promise.resolve();
  const closing = jobs.close();
  await expect(running).rejects.toThrow();
  await closing;
  expect(Atomics.load(grant.permit, 1)).toBe(0);
  startup.resolve();
});
