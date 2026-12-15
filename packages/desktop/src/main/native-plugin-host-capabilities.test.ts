import { afterEach, expect, spyOn, test } from "bun:test";
import { createNativePluginHostCapabilities } from "./native-plugin-host-capabilities.js";
import { parseWorkerLine } from "./worker-line.js";

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const requestId = (n: number) => `native-plugin-capability-${n.toString(16).padStart(36, "0")}`;
const restore: Array<() => void> = [];
afterEach(() => {
  for (const reset of restore.splice(0)) reset();
});

function fixture() {
  const wall = spyOn(Date, "now");
  const monotonic = spyOn(performance, "now");
  restore.push(
    () => wall.mockRestore(),
    () => monotonic.mockRestore(),
  );
  const at = (ms: number) => {
    wall.mockReturnValue(100_000 + ms);
    monotonic.mockReturnValue(ms);
  };
  at(0);
  const replies: Array<{ id: string; error?: { message: string }; result?: unknown }> = [];
  const calls: string[] = [];
  const writes: string[] = [];
  const state = { generation: 1, granted: true, connected: true, wait: Promise.resolve() };
  const route = createNativePluginHostCapabilities(
    (line) => replies.push(JSON.parse(line)),
    () => state.generation,
    {
      authorize: () => state.granted,
      load: async () => ({
        showSystemNotification: () => false,
        openExternal: async () => {},
        showItemInFolder: () => {},
        automation: async ({ requestId, operation }, assertCurrent) => {
          calls.push(requestId);
          await state.wait;
          if (!state.connected) throw Error("Disconnected");
          assertCurrent();
          if (operation.method === "list") return [];
          // Model the Host's durable creation key. Count dispatches separately.
          if (!writes.includes(requestId)) writes.push(requestId);
          return { id: requestId };
        },
      }),
    },
  );
  function deliver(params: unknown, id?: string) {
    const line = JSON.stringify({ jsonrpc: "2.0", method: "desktop/capability", params, id });
    expect(route(line, parseWorkerLine(line))).toBe(true);
  }
  function send(n: number, deadline: number, installKey = "test@local", method = "create") {
    deliver(
      {
        action: "call",
        capability: "automations",
        method,
        sessionId: "fixture",
        digest: "a".repeat(64),
        installKey,
        expiresAtMs: 100_000 + deadline,
        input: method === "list" ? {} : { name: "test", schedule: "1h", prompt: "test" },
      },
      requestId(n),
    );
  }
  return {
    at,
    send,
    state,
    route,
    calls,
    writes,
    replies,
    cancel: (n: number) => deliver({ action: "cancel", requestId: requestId(n) }),
    error: (n: number) =>
      replies.filter((reply) => reply.id === requestId(n)).at(-1)?.error?.message,
  };
}

test("a rate-limited schedule stays rejected past the install window and worker exit", async () => {
  const f = fixture();
  for (let i = 0; i < 30; ++i) f.send(i, 4000, "test@local", "list");
  await settled();
  expect(f.replies.filter((reply) => Array.isArray(reply.result))).toHaveLength(30);
  f.at(9000);
  f.send(30, 12000);
  f.send(31, 12000, "other@local", "list");
  await settled();
  expect(f.error(30)).toBe("RATE_LIMITED");
  expect(f.calls.at(-1)).toBe(requestId(31));
  f.route.workerExited();
  f.at(10001);
  f.send(30, 12000);
  await settled();
  expect(f.writes).toEqual([]);
  expect(f.error(30)).toBe("CANCELLED");
  ++f.state.generation;
  f.send(30, 12000);
  f.send(32, 12000);
  await settled();
  expect(f.error(30)).toBe("CANCELLED");
  expect(f.writes).toEqual([requestId(32)]);
  f.at(12000);
  f.send(30, 12000);
  f.send(33, 16001);
  expect(f.error(30)).toBe("TIMEOUT");
  expect(f.error(33)).toBe("INVALID_ARGUMENT");
});

test("overflow cannot evict active or withdrawn schedules or replay after a slot opens", async () => {
  const f = fixture();
  const hold = Promise.withResolvers<void>();
  f.state.wait = hold.promise;
  f.send(0, 4000);
  f.send(1, 4000);
  await settled();
  f.cancel(1);
  f.state.granted = false;
  for (let i = 2; i < 512; ++i) f.send(i, 1000);
  await settled();
  expect(f.replies.filter((r) => r.error?.message === "PERMISSION_DENIED")).toHaveLength(510);
  f.state.granted = true;
  f.send(512, 4000);
  f.send(513, 3000);
  expect(f.error(512)).toBe("RATE_LIMITED");
  expect(f.error(513)).toBe("RATE_LIMITED");
  f.send(0, 4000);
  f.send(1, 4000);
  expect(f.error(1)).toBe("CANCELLED");
  f.at(1000);
  f.send(512, 4000);
  f.send(513, 3000);
  f.send(514, 4000);
  hold.resolve();
  await settled();
  expect(f.calls).toEqual([requestId(0), requestId(1), requestId(514)]);
  expect(f.writes).toEqual([requestId(0), requestId(514)]);
  expect(f.error(512)).toBe("RATE_LIMITED");
  expect(f.error(513)).toBe("RATE_LIMITED");
  f.at(4000);
  f.send(512, 4000);
  expect(f.error(512)).toBe("TIMEOUT");
  f.send(515, 8000);
  await settled();
  expect(f.writes.at(-1)).toBe(requestId(515));
});

test("concurrent duplicates share dispatch and successful replay still checks authority", async () => {
  const f = fixture();
  f.send(1, 4000);
  f.send(1, 4000);
  f.send(2, 4000);
  await settled();
  expect(f.calls).toEqual([requestId(1), requestId(2)]);
  f.send(1, 4000);
  await settled();
  expect(f.calls).toHaveLength(3);
  expect(f.replies.at(-1)?.result).toEqual({ id: requestId(1) });
  f.state.granted = false;
  f.send(1, 4000);
  await settled();
  expect(f.error(1)).toBe("PERMISSION_DENIED");
  f.state.granted = true;
  f.send(1, 4000);
  await settled();
  expect(f.error(1)).toBe("CANCELLED");
  expect(f.calls).toHaveLength(3);
  expect(f.writes).toEqual([requestId(1), requestId(2)]);
});

test("a disconnected call and a withdrawn call stay failed after worker replacement", async () => {
  const f = fixture();
  f.state.connected = false;
  f.send(1, 4000);
  await settled();
  expect(f.error(1)).toBe("OPERATION_FAILED");
  f.state.connected = true;
  const hold = Promise.withResolvers<void>();
  f.state.wait = hold.promise;
  f.send(2, 4000);
  await settled();
  f.route.workerExited();
  ++f.state.generation;
  hold.resolve();
  await settled();
  expect(f.replies).toHaveLength(1);
  f.send(1, 4000);
  f.send(2, 4000);
  f.send(3, 4000);
  await settled();
  expect(f.error(1)).toBe("CANCELLED");
  expect(f.error(2)).toBe("CANCELLED");
  expect(f.writes).toEqual([requestId(3)]);
});

test("a burst of overflow replays does not shut down new schedules after release", async () => {
  const f = fixture();
  f.state.granted = false;
  for (let n = 0; n < 512; n++) f.send(n, 1000);
  await settled();
  f.state.granted = true;
  for (let n = 512; n < 1024; n++) f.send(n, 3000);
  expect(f.replies.filter((r) => r.error?.message === "RATE_LIMITED")).toHaveLength(512);
  f.at(1000);
  f.route.workerExited();
  ++f.state.generation;
  for (let n = 512; n < 1024; n++) f.send(n, 3000);
  f.send(1024, 3000);
  f.send(1025, 5000);
  await settled();
  expect(f.calls).toEqual([requestId(1024), requestId(1025)]);
  expect(f.writes).toEqual([requestId(1024), requestId(1025)]);
  expect(f.replies.filter((r) => r.error?.message === "RATE_LIMITED")).toHaveLength(1024);
});

test("a released table admits a full window of distinct frames with the same deadline", async () => {
  const f = fixture();
  f.state.granted = false;
  for (let n = 0; n < 512; n++) f.send(n, 1000);
  await settled();
  for (let n = 512; n < 1024; n++) f.send(n, 3000);
  f.state.granted = true;
  f.at(1000);
  // Each installation stays below its own 30-call window.
  for (let n = 1024; n < 1536; n++) f.send(n, 3000, "fixture-" + (n % 32));
  await settled();
  expect(f.writes).toHaveLength(512);
  f.send(512, 3000);
  expect(f.error(512)).toBe("RATE_LIMITED");
});

test("overflow keeps the longest live deadline in each second without sliding on retry", async () => {
  const f = fixture();
  f.at(900);
  f.state.granted = false;
  for (let n = 0; n < 512; n++) f.send(n, 950);
  await settled();
  f.state.granted = true;
  const deadlines = [999, 1999, 1001, 2999, 3999, 4900];
  deadlines.forEach((deadline, i) => f.send(512 + i, deadline));
  f.at(975);
  deadlines.forEach((deadline, i) => f.send(512 + i, deadline));
  await settled();
  expect(f.calls).toEqual([]);
  f.at(1100);
  deadlines.forEach((deadline, i) => {
    f.send(512 + i, deadline);
    expect(f.error(512 + i)).toBe(deadline <= 1100 ? "TIMEOUT" : "RATE_LIMITED");
  });
  f.send(600, 5100);
  await settled();
  expect(f.writes).toEqual([requestId(600)]);
  f.at(4900);
  f.send(517, 4900);
  expect(f.error(517)).toBe("TIMEOUT");
  f.send(601, 8900);
  await settled();
  expect(f.writes.at(-1)).toBe(requestId(601));
});
