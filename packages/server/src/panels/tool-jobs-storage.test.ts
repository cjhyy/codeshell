import { test, expect, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import { mkdtemp, writeFile, rm, readFile, mkdir, open, readdir, rename } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PanelToolJobService } from "./tool-jobs.js";
import { ToolJobStorage } from "./tool-jobs-storage.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("fixture timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("a delayed stale-lock reclaimer cannot remove a new owner or execute its request", async () => {
  const root = await mkdtemp(join(tmpdir(), "tool-lock-race-"));
  const retired = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(retired.status).toBe(0);
  await writeFile(
    join(root, "owner.lock"),
    JSON.stringify({ pid: retired.pid, nonce: "retired-owner" }),
  );
  const oldNonce = "00000000-0000-0000-0000-000000000001";
  await mkdir(join(root, "owner.claim"));
  await writeFile(
    join(root, "owner.claim", `${oldNonce}.json`),
    JSON.stringify({ pid: retired.pid, nonce: "retired-owner" }),
  );
  const executions: string[] = [];
  const services = ["a", "b"].map(
    (name) =>
      new PanelToolJobService({
        rootDir: root,
        execute: async () => {
          executions.push(name);
          return { name };
        },
      }),
  );
  const gates = [deferred(), deferred()];
  let snapshotsRead = 0;
  services.forEach((service, i) => {
    const storage = (service as any).storage;
    const read = storage.read.bind(storage);
    storage.read = async (path: string, limit: number) => {
      const value = await read(path, limit);
      if (path.endsWith(`${oldNonce}.json`) && value.nonce === "retired-owner") {
        snapshotsRead++;
        await gates[i]!.promise;
      }
      return value;
    };
  });
  const pending = services.map((s) =>
    s.initialize().then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    ),
  );
  try {
    await until(() => snapshotsRead === 2);
    gates[0]!.resolve();
    expect((await pending[0]).ok).toBe(true);
    const firstOwner = JSON.parse(await readFile(join(root, "owner.lock"), "utf8"));
    gates[1]!.resolve();
    expect((await pending[1]).ok).toBe(false);
    const secondOwner = JSON.parse(await readFile(join(root, "owner.lock"), "utf8"));
    const scope = { appId: "fixture", projectPath: root, revision: "r1" };
    const request = {
      entry: { name: "fixture", sha256: "a".repeat(64) },
      input: {},
      recovery: "retry" as const,
      requestKey: "one-user-intent",
    };
    await services[0]!.start(scope, request);
    await until(() => executions.length === 1);
    expect(firstOwner.nonce).toBe(secondOwner.nonce);
    expect(executions).toEqual(["a"]);
  } finally {
    gates.forEach((g) => g.resolve());
    await Promise.allSettled(pending);
    await Promise.allSettled(services.map((service) => service.shutdown()));
    await rm(root, { recursive: true, force: true });
  }
});

const JOB = "00000000-0000-4000-8000-0000000000aa";
const FIXED = "00000000-0000-4000-8000-0000000000ff";

async function withStorage(run: (storage: ToolJobStorage, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "tool-job-write-"));
  const storage = new ToolJobStorage(root);
  await storage.initialize();
  try {
    await run(storage, root);
  } finally {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function fileHandlePrototype() {
  const handle = await open(import.meta.path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  return prototype;
}

const temporaries = async (directory: string) =>
  (await readdir(directory)).filter((name) => name.endsWith(".tmp"));

for (const target of ["job", "queue catalog"] as const) {
  const write = (storage: ToolJobStorage, value: unknown, limit = 1024) =>
    target === "job" ? storage.write(JOB, value, limit) : storage.writeQueueCatalog(value, limit);
  const location = (root: string) =>
    target === "job"
      ? { directory: join(root, JOB), file: join(root, JOB, "job.json") }
      : { directory: root, file: join(root, "queues.json") };

  test(`a failed ${target} write keeps the old record and leaves no temporary file`, async () => {
    await withStorage(async (storage, root) => {
      const { directory, file } = location(root);
      await write(storage, { version: 1 });
      await expect(write(storage, { text: "x".repeat(2048) })).rejects.toThrow("exceeds its limit");
      expect(await temporaries(directory)).toEqual([]);
      const prototype = await fileHandlePrototype();
      const sync = spyOn(prototype, "sync").mockRejectedValue(new Error("sync fault"));
      const close = prototype.close;
      const closeSpy = spyOn(prototype, "close").mockImplementation(async function (this: unknown) {
        await close.call(this);
        throw new Error("close fault");
      });
      try {
        await expect(write(storage, { version: 2 })).rejects.toThrow("sync fault");
      } finally {
        sync.mockRestore();
        closeSpy.mockRestore();
      }
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1 });
      expect(await temporaries(directory)).toEqual([]);
    });
  });

  test(`a ${target} write never removes a same-name temporary file it did not create`, async () => {
    await withStorage(async (storage, root) => {
      const { directory, file } = location(root);
      await write(storage, { version: 1 });
      await writeFile(join(directory, `${FIXED}.tmp`), "foreign");
      const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
      try {
        await expect(write(storage, { version: 2 })).rejects.toMatchObject({ code: "EEXIST" });
      } finally {
        uuid.mockRestore();
      }
      expect(await readFile(join(directory, `${FIXED}.tmp`), "utf8")).toBe("foreign");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1 });
    });
  });
}

for (const target of ["job", "queue catalog"] as const) {
  test(`a ${target} write never publishes or removes a replaced staging file`, async () => {
    await withStorage(async (storage, root) => {
      const directory = target === "job" ? join(root, JOB) : root;
      const file = join(directory, target === "job" ? "job.json" : "queues.json");
      const write = (value: unknown) =>
        target === "job" ? storage.write(JOB, value, 1024) : storage.writeQueueCatalog(value, 1024);
      await write({ version: 1 });
      const staged = join(directory, `${FIXED}.tmp`);
      const prototype = await fileHandlePrototype();
      const sync = prototype.sync;
      const spy = spyOn(prototype, "sync").mockImplementation(async function (this: unknown) {
        await sync.call(this);
        await writeFile(`${staged}.next`, "replacement");
        await rename(`${staged}.next`, staged);
      });
      const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
      try {
        await expect(write({ version: 2 })).rejects.toThrow("replaced");
      } finally {
        uuid.mockRestore();
        spy.mockRestore();
      }
      expect(await readFile(staged, "utf8")).toBe("replacement");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1 });
    });
  });
}
