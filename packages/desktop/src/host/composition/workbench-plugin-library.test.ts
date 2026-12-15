import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  DesktopHostErrors,
  type DesktopHostIdentity,
  type RpcNotification,
  type RpcResponse,
} from "../../shared/desktop-host-protocol.js";
import { DesktopHostServer, type DesktopHostMethod } from "../../main/desktop-host/server.js";
import { workbenchPluginEditNames } from "../../shared/workbench-plugin-edits.js";
import { hostedMarketplace } from "./marketplace.js";
import { hostedSkills } from "./skills.js";
import { pickPluginPackageWriters, workbenchPluginLibrary } from "./workbench-plugin-library.js";

class TestPort extends EventEmitter {
  messages: Array<RpcResponse | RpcNotification> = [];
  start() {}
  close() {
    this.emit("close");
  }
  postMessage(message: RpcResponse | RpcNotification) {
    this.messages.push(message);
    this.emit("posted");
  }
  /** Resolves when the Host has answered this request, without polling a clock. */
  answered(id: number): Promise<RpcResponse> {
    return new Promise((resolve) => {
      const check = () => {
        const found = this.response(id);
        if (!found) return;
        this.off("posted", check);
        resolve(found);
      };
      this.on("posted", check);
      check();
    });
  }
  request(id: number, method: string, params?: Record<string, unknown>) {
    this.emit("message", { data: { jsonrpc: "2.0", id, method, params }, ports: [] });
  }
  response(id: number) {
    return this.messages.find((msg): msg is RpcResponse => "id" in msg && msg.id === id);
  }
}
const frame = (webContentsId: number, frameGeneration = 1): DesktopHostIdentity => ({
  webContentsId,
  frameGeneration,
  frameToken: `f-${webContentsId}-${frameGeneration}`,
  windowKind: "workbench",
});
function connect(server: DesktopHostServer, identity: DesktopHostIdentity) {
  const port = new TestPort();
  server.bind(identity, port);
  port.request(0, "initialize", { protocolVersions: ["2.0"] });
  return port;
}
async function until(check: () => unknown, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The utility's wiring: real Host server, real worker routes, stand-in workers. */
function host(refreshTimeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), "workbench-plugin-library-"));
  const posted: string[] = [];
  const calls: string[] = [];
  const methods = new Map<string, DesktopHostMethod>();
  const server = new DesktopHostServer("test", methods);
  const changed = (requestId: string) => {
    edits.changed(requestId);
    posted.push(requestId);
  };
  const skills = hostedSkills(
    new URL("./__fixtures__/skill-worker-standin.ts", import.meta.url),
    changed,
  );
  const marketplace = hostedMarketplace(
    new URL("./__fixtures__/marketplace-worker-standin.ts", import.meta.url),
    () => {},
    changed,
  );
  const writers = { ...marketplace.operations, ...pickPluginPackageWriters(skills.methods) };
  const counted = Object.fromEntries(
    workbenchPluginEditNames.map((name) => [
      name,
      (input: never, grant: never) => {
        calls.push(name);
        return (writers[name] as (input: never, grant: never) => Promise<unknown>)(input, grant);
      },
    ]),
  ) as unknown as typeof writers;
  const edits = workbenchPluginLibrary(
    counted,
    (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
    refreshTimeoutMs,
  );
  for (const [name, method] of edits.methods) methods.set(name, method);
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => marketplace.close(),
    () => skills.close(),
    () => edits.close(),
  );
  const ack = (requestId: string, ok = true) =>
    edits.receive({ type: "settings-refreshed", requestId, ok });
  return { server, edits, posted, calls, ack, gate: (name: string) => join(dir, name) };
}

test("every forwarded plugin method answers only after Main confirms its native refresh", async () => {
  const { server, posted, ack } = host();
  const port = connect(server, frame(1));
  const requests: Array<[string, Record<string, unknown>]> = [
    ["marketplace/add", { source: "fixture/repo" }],
    ["marketplace/addRecommended", { id: "fixture" }],
    ["marketplace/remove", { name: "fixture" }],
    ["marketplace/install", { pluginName: "p", marketplaceName: "m" }],
    ["marketplace/retry", { id: "job" }],
    ["marketplace/uninstall", { pluginName: "p", marketplaceName: "m" }],
    ["marketplace/updatePlugin", { installKey: "p@m" }],
    ["plugins/uninstallLocal", { name: "local" }],
  ];
  for (const [index, [method, params]] of requests.entries()) {
    port.request(index + 1, method, params);
    await until(() => posted.length === index + 1);
    expect(posted[index]).toStartWith("workbench-settings:plugins:");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(port.response(index + 1)).toBeUndefined();
    // An unrelated settings acknowledgement is left for the settings route.
    expect(ack("workbench-settings:other")).toBe(false);
    expect(ack(posted[index]!)).toBe(true);
    await until(() => port.response(index + 1));
    expect(port.response(index + 1)?.result).toMatchObject({ ok: true });
  }
  expect(new Set(posted).size).toBe(requests.length);
  // A refresh and an update check change no commands, so nothing waits for Main.
  port.request(20, "marketplace/refresh", { name: "fixture" });
  port.request(21, "plugins/checkUpdate", { name: "local" });
  await until(() => port.response(20) && port.response(21));
  expect(port.response(20)?.result).toEqual({
    ok: true,
    method: "marketplace/refresh",
    input: { name: "fixture" },
  });
  expect(port.response(21)?.result).toMatchObject({ ok: true, name: "local" });
  expect(posted).toHaveLength(requests.length);
});

test("an unconfirmed refresh and a writer failure are reported, not retried", async () => {
  const { server, posted, ack, calls } = host(50);
  const port = connect(server, frame(1));
  port.request(1, "marketplace/add", { source: "fixture/repo" });
  await until(() => posted.length === 1);
  ack(posted[0]!, false);
  await until(() => port.response(1));
  expect(port.response(1)?.error?.message).toContain("native refresh was not confirmed");
  port.request(2, "marketplace/install", { pluginName: "p", marketplaceName: "m" });
  await until(() => port.response(2));
  expect(port.response(2)?.error?.message).toContain("native refresh was not confirmed");
  port.request(3, "marketplace/add", { source: "fail" });
  await until(() => port.response(3));
  expect(port.response(3)?.error).toMatchObject({
    code: -32603,
    message: "Fixture source is invalid",
  });
  expect(calls).toEqual(["marketplace/add", "marketplace/install", "marketplace/add"]);
});

test("refuses malformed input before reserving a write", async () => {
  const { server, calls } = host();
  const port = connect(server, frame(1));
  const bad: Array<[string, Record<string, unknown> | undefined]> = [
    ["marketplace/add", { source: 1 }],
    ["marketplace/add", { source: "a", path: "/etc" }],
    ["marketplace/remove", { name: "bad\0name" }],
    ["marketplace/install", { pluginName: "p" }],
    ["marketplace/retry", { id: "x".repeat(32_769) }],
    ["plugins/uninstallLocal", {}],
  ];
  for (const [index, [method, params]] of bad.entries()) port.request(index + 1, method, params);
  await until(() => bad.every((_, index) => port.response(index + 1)));
  for (const index of bad.keys()) expect(port.response(index + 1)?.error?.code).toBe(-32602);
  expect(calls).toEqual([]);
  // Review-bound and decision-bound plugin channels stay with Main.
  for (const kept of ["plugins/previewLocal", "plugins/installLocal", "plugins/approve"]) {
    port.request(99, kept, {});
    expect(port.response(99)?.error?.code).toBe(-32601);
    port.messages.length = 0;
  }
});

test("a document that leaves before the write revokes it; other windows keep theirs", async () => {
  const { server, posted, ack, gate } = host();
  const first = connect(server, frame(1));
  const other = connect(server, frame(2));
  first.request(1, "marketplace/add", { source: `gate:${gate("one")}` });
  other.request(1, "marketplace/add", { source: `gate:${gate("two")}` });
  first.request(2, "marketplace/addRecommended", { id: `gate:${gate("one")}` });
  await new Promise((resolve) => setTimeout(resolve, 30));
  connect(server, frame(1, 2));
  writeFileSync(gate("one"), "");
  writeFileSync(gate("two"), "");
  await until(() => posted.length === 1);
  await until(() => first.response(1) && first.response(2));
  for (const id of [1, 2]) expect(first.response(id)?.error?.code).toBe(DesktopHostErrors.revoked);
  expect(other.response(1)).toBeUndefined();
  ack(posted[0]!);
  await until(() => other.response(1));
  expect(other.response(1)?.result).toMatchObject({ ok: true });
  expect(posted).toHaveLength(1);
});

test("concurrent writes wait only for their own acknowledgement; closing fails the rest", async () => {
  const { server, edits, posted, ack } = host();
  const port = connect(server, frame(1));
  port.request(1, "marketplace/remove", { name: "a" });
  port.request(2, "marketplace/remove", { name: "b" });
  await until(() => posted.length === 2);
  ack(posted[1]!);
  await until(() => port.response(2));
  expect(port.response(1)).toBeUndefined();
  edits.close();
  await until(() => port.response(1));
  expect(port.response(1)?.error?.message).toContain("native refresh was not confirmed");
  expect(ack(posted[0]!)).toBe(false);
  port.request(3, "marketplace/remove", { name: "c" });
  await until(() => port.response(3));
  expect(port.response(3)?.error?.code).toBe(DesktopHostErrors.revoked);
  expect(posted).toHaveLength(2);
});

// Lets every pending microtask and I/O callback run; no clock is involved.
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Writers whose completion each test releases by hand. A writer that changes
 * commands notifies first, then keeps running, as the extension route does
 * while it terminates its worker.
 */
function controlled(refreshTimeoutMs = 30_000) {
  const timers = new Map<object, { ms: number; fire(): void }>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms !== refreshTimeoutMs) return realSet(fn, ms, ...rest);
    const handle = { unref: () => handle };
    timers.set(handle, { ms, fire: fn });
    return handle;
  }) as unknown as typeof setTimeout);
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (!timers.delete(handle as object)) realClear(handle as never);
  }) as typeof clearTimeout);
  type Call = {
    method: string;
    requestId: string;
    release(outcome?: { error: string }): void;
  };
  const calls: Call[] = [];
  const arrivals: Array<ReturnType<typeof Promise.withResolvers<Call>>> = [];
  const slot = (index: number) => (arrivals[index] ??= Promise.withResolvers<Call>());
  const arrival = (index: number) => slot(index).promise;
  const methods = new Map<string, DesktopHostMethod>();
  const server = new DesktopHostServer("test", methods);
  const writer =
    (method: string) => async (input: { name?: string }, grant: { requestId: string }) => {
      const gate = Promise.withResolvers<{ error: string } | undefined>();
      const call = { method, requestId: grant.requestId, release: gate.resolve };
      calls.push(call);
      if (method !== "marketplace/refresh" && input.name !== "quiet")
        edits.changed(grant.requestId);
      slot(calls.length - 1).resolve(call);
      const outcome = await gate.promise;
      if (outcome) throw new Error(outcome.error);
      return { ok: true, method, name: input.name };
    };
  const writers = Object.fromEntries(
    workbenchPluginEditNames.map((name) => [name, writer(name)]),
  ) as unknown as Parameters<typeof workbenchPluginLibrary>[0];
  const edits = workbenchPluginLibrary(
    writers,
    (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
    refreshTimeoutMs,
  );
  for (const [name, method] of edits.methods) methods.set(name, method);
  cleanups.push(
    () => setSpy.mockRestore(),
    () => clearSpy.mockRestore(),
    () => edits.close(),
  );
  const ack = (requestId: string, ok: boolean) =>
    edits.receive({ type: "settings-refreshed", requestId, ok });
  return { port: connect(server, frame(1)), edits, calls, arrival, ack, timers };
}
const notConfirmed = "native refresh was not confirmed";

test("a failed refresh that arrives before the writer returns is not lost", async () => {
  const { port, arrival, ack, calls, timers } = controlled();
  port.request(1, "plugins/uninstallLocal", { name: "local" });
  const call = await arrival(0);
  ack(call.requestId, false);
  await settle();
  expect(port.response(1)).toBeUndefined();
  call.release();
  expect((await port.answered(1)).error?.message).toContain(notConfirmed);
  expect(ack(call.requestId, true)).toBe(false);
  expect([calls.length, timers.size]).toEqual([1, 0]);
});

test("a repeated acknowledgement cannot turn an early failure into a success", async () => {
  const { port, arrival, ack, timers } = controlled();
  port.request(1, "plugins/uninstallLocal", { name: "local" });
  const call = await arrival(0);
  expect(ack(call.requestId, false)).toBe(true);
  expect(ack(call.requestId, true)).toBe(true);
  call.release();
  expect((await port.answered(1)).error?.message).toContain(notConfirmed);
  expect(timers.size).toBe(0);
});

test("an early success stays a success, and a late duplicate failure is ignored", async () => {
  const { port, arrival, ack, timers } = controlled();
  port.request(1, "marketplace/install", { pluginName: "p", marketplaceName: "m" });
  const call = await arrival(0);
  expect(ack(call.requestId, true)).toBe(true);
  expect(ack(call.requestId, false)).toBe(true);
  call.release();
  expect((await port.answered(1)).result).toMatchObject({ ok: true });
  expect(ack(call.requestId, false)).toBe(false);
  expect(timers.size).toBe(0);
});

test("a refresh that times out before the writer returns fails the call on the same budget", async () => {
  const { port, arrival, timers } = controlled();
  port.request(1, "plugins/uninstallLocal", { name: "local" });
  const call = await arrival(0);
  expect([...timers.values()].map((timer) => timer.ms)).toEqual([30_000]);
  [...timers.values()][0]!.fire();
  call.release();
  expect((await port.answered(1)).error?.message).toContain(notConfirmed);
  expect(timers.size).toBe(0);
});

test("closing before the writer returns fails the call instead of reporting success", async () => {
  const { port, arrival, edits, ack, timers } = controlled();
  port.request(1, "marketplace/remove", { name: "fixture" });
  const call = await arrival(0);
  edits.close();
  expect(ack(call.requestId, true)).toBe(true);
  call.release();
  expect((await port.answered(1)).error?.message).toContain(notConfirmed);
  expect(timers.size).toBe(0);
});

test("a writer that throws after notifying reports its error and leaves nothing waiting", async () => {
  const { port, arrival, ack, edits, timers } = controlled();
  port.request(1, "marketplace/add", { source: "fixture" });
  const call = await arrival(0);
  expect(ack(call.requestId, true)).toBe(true);
  call.release({ error: "Fixture write failed" });
  expect((await port.answered(1)).error).toMatchObject({
    code: -32603,
    message: "Fixture write failed",
  });
  expect(ack(call.requestId, false)).toBe(false);
  // A late notice for the answered call starts no new wait.
  edits.changed(call.requestId);
  expect(ack(call.requestId, true)).toBe(false);
  expect(timers.size).toBe(0);
});

test("unchanged operations do not wait, and stale notices register nothing", async () => {
  const { port, arrival, edits, ack, timers } = controlled();
  port.request(1, "marketplace/refresh", { name: "fixture" });
  port.request(2, "plugins/checkUpdate", { name: "quiet" });
  (await arrival(0)).release();
  (await arrival(1)).release();
  expect((await port.answered(1)).result).toMatchObject({ ok: true });
  expect((await port.answered(2)).result).toMatchObject({ ok: true });
  edits.changed("workbench-settings:plugins:stale");
  expect(ack("workbench-settings:plugins:stale", true)).toBe(false);
  expect(timers.size).toBe(0);
});

test("early acknowledgements settle only their own concurrent request", async () => {
  const { port, arrival, ack, calls, timers } = controlled();
  port.request(1, "marketplace/remove", { name: "a" });
  port.request(2, "marketplace/remove", { name: "b" });
  const [first, second] = [await arrival(0), await arrival(1)];
  expect(first.requestId).not.toBe(second.requestId);
  expect(ack(second.requestId, false)).toBe(true);
  first.release();
  await settle();
  expect(port.response(1)).toBeUndefined();
  expect(ack(first.requestId, true)).toBe(true);
  expect((await port.answered(1)).result).toMatchObject({ ok: true, name: "a" });
  second.release();
  expect((await port.answered(2)).error?.message).toContain(notConfirmed);
  expect([calls.length, timers.size]).toEqual([2, 0]);
});
