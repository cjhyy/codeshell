import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoredMimiRecords, StoredMimiWorkMemory } from "@cjhyy/code-shell-pet/host";
import type { AgentBridge } from "../agent-bridge.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { nativeMimiRecords } from "../desktop-host/mimi-records-client.js";
import { nativeMimiWorkMemory } from "../desktop-host/mimi-work-client.js";
import type { MimiSegments } from "./mimi-shell-types.js";
import { mimiStartup, startMimiPart } from "./mimi-startup.js";
import { hydrateMimiWorkMemory } from "./mimi-work-context.js";

let dir: string;
const lifecycle = { current: new AbortController() };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mimi-startup-"));
  lifecycle.current = new AbortController();
});
afterEach(async () => {
  lifecycle.current.abort();
  await rm(dir, { recursive: true, force: true });
});

/** Main's own clients over the real stores, as the storage thread runs them. */
function mimi() {
  const work = new StoredMimiWorkMemory(dir);
  const records = new StoredMimiRecords(dir);
  const callBusiness = (async (method: string, input: never) => {
    switch (method) {
      case "mimi/workMemory":
        return work.run(input);
      case "mimi/records":
        return (await records.run({ call: input, permit: new Int32Array(1) } as never)).result;
      case "mimi/extractionAllowed":
        return false;
      case "mimi/backfillSegments":
        return undefined;
      default:
        throw Error(`Unexpected ${method}`);
    }
  }) as CallShellBusiness;
  const segments: MimiSegments = { controller: null, closure: null };
  const petWorkMemory = nativeMimiWorkMemory(callBusiness);
  const mimiRecords = nativeMimiRecords(callBusiness, new Set());
  const failures: string[] = [];
  return {
    segments,
    failures,
    start: () =>
      startMimiPart(
        async () => {
          await petWorkMemory.load();
          await hydrateMimiWorkMemory({
            bridge: {} as AgentBridge,
            desktopHost: { callBusiness },
            petWorkMemory,
            mimiRecords,
            segments,
          });
        },
        lifecycle.current.signal,
        (error) => failures.push(String(error)),
        20,
      ),
  };
}

async function until(done: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
}

test.each(["work-memory.json", "metadata.json"])(
  "an unreadable %s does not hold Mimi's startup, and its part comes with the file",
  async (name) => {
    // A directory in the file's place cannot be read as one, whoever runs this.
    await mkdir(join(dir, name));
    const { segments, failures, start } = mimi();
    await start();
    expect(segments.controller).toBeNull();
    await rmdir(join(dir, name));
    await until(() => segments.controller !== null);
    expect(await segments.controller!.beginTurn("m-1")).toBeUndefined();
    // Tried again and again, told once.
    expect(failures).toHaveLength(1);
  },
);

test("a part that keeps failing stops with Mimi", async () => {
  let tries = 0;
  await startMimiPart(
    async () => {
      tries += 1;
      throw Error("still unreadable");
    },
    lifecycle.current.signal,
    () => undefined,
    5,
  );
  await until(() => tries >= 3);
  lifecycle.current.abort();
  const stopped = tries;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(tries).toBe(stopped);
});

test("concurrent consumers retry only the failed Mimi startup step", async () => {
  const calls: string[] = [];
  let online = false;
  const start = mimiStartup(new AbortController().signal, [
    () => calls.push("subscribe"),
    async () => {
      calls.push("projection");
      if (!online) throw Error("Host unavailable");
    },
    () => calls.push("ready"),
  ]);
  const first = start();
  expect(start()).toBe(first);
  await expect(first).rejects.toThrow("Host unavailable");
  online = true;
  await Promise.all([start(), start()]);
  await start();
  expect(calls).toEqual(["subscribe", "projection", "projection", "ready"]);
});

test("a late Host reply cannot restart Mimi during desktop shutdown", async () => {
  const stop = new AbortController();
  const pending = Promise.withResolvers<void>();
  let ready = false;
  const start = mimiStartup(stop.signal, [
    () => pending.promise,
    () => {
      ready = true;
    },
  ]);
  const result = start();
  await Promise.resolve();
  stop.abort(Error("shutdown"));
  pending.resolve();
  await expect(result).rejects.toThrow("shutdown");
  await expect(start()).rejects.toThrow("shutdown");
  expect(ready).toBe(false);
});
