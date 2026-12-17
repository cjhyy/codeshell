import { expect, test } from "bun:test";
import { SessionNoticeFlow } from "./session-notice-flow.js";
test("4096 shared writes pause exactly once until drained and permit a fresh watch", () => {
  const completed: (() => void)[] = [];
  const frames: string[] = [];
  let stops = 0;
  const flow = new SessionNoticeFlow({
    current: () => true,
    backlogged: () => false,
    retire: () => stops++,
    write(line, drained) {
      frames.push(JSON.parse(line).method);
      completed.push(drained);
      return true;
    },
  });
  const send = (n: number) =>
    flow.send(
      n % 2
        ? { method: "session-v2/synchronized", params: { subscriptionId: "s", n, watermark: 7 } }
        : {
            method: "session-v2/session/removed",
            params: { subscriptionId: "d", n, hostId: "h", sessionId: "s", directoryVersion: n },
          },
    );
  for (let n = 1; n <= 4096; n++) expect(send(n)).toBe(true);
  expect(send(4097)).toBe(false);
  expect(send(4098)).toBe(false);
  for (const f of completed.splice(1)) f();
  expect(frames).toHaveLength(4096);
  completed.shift()!();
  expect(frames.at(-1)).toBe("host/streamResync");
  expect(stops).toBe(1);
  expect(send(1)).toBe(true);
  flow.close();
  expect(send(2)).toBe(false);
});

test("mobile push rejects a gap or stale physical peer before any payload escapes", async () => {
  const { SessionNegotiation, sessionHostInitialize } =
    await import("@cjhyy/code-shell-core/session-v2");
  const { MobileSessionStream } = await import("./mobile-remote/session-live-reader.js");
  const session = new SessionNegotiation(),
    sub = "session-v2/sessions/subscribe";
  session.begin({ sessionVersions: [3] })(
    sessionHostInitialize(3, "host", {}, [], undefined, true),
  );
  const packets: string[] = [];
  const callbacks: Array<(n: number) => boolean> = [];
  let closed = 0;
  const stream = new MobileSessionStream({
    session,
    identity: { deviceId: "device", viewerId: "viewer", hostId: "host" },
    current: () => true,
    backlogged: () => false,
    retireDirectory() {},
    write: (line, done) => {
      packets.push(JSON.parse(line).method);
      done();
      return true;
    },
    open(_identity, send) {
      const subscriptionId = String(callbacks.length);
      callbacks.push((n) =>
        send({ method: "session-v2/synchronized", params: { subscriptionId, n, watermark: 1 } }),
      );
      return {
        async request() {
          return {
            result: { subscriptionId, watermark: 1, epoch: "host" },
            assertCurrent() {},
            cancel() {},
            delivered() {},
          };
        },
        close() {
          closed++;
        },
      };
    },
  });
  const watch = (accept = true) =>
    stream.handle(
      sub,
      { hostId: "host", sessionId: "s", incarnation: "i", since: 0 },
      () => accept,
    );
  const hidden = (frame: object) => stream.hidesLegacy(JSON.stringify(frame));
  const legacy = { type: "session.stream", sessionId: "s" };
  const rejected = watch(false);
  expect(hidden(legacy)).toBe(true);
  expect(hidden({ type: "session.snapshot", sessionId: "s" })).toBe(true);
  expect(hidden({ ...legacy, sessionId: "other" })).toBe(false);
  expect(hidden({ type: "permission.mode", sessionId: "s", event: legacy })).toBe(false);
  expect(hidden({ jsonrpc: "2.0", id: 1, method: "agent/streamEvent", params: legacy })).toBe(
    false,
  );
  expect(hidden({ jsonrpc: "2.0", id: 2, result: legacy })).toBe(false);
  await rejected;
  expect(hidden(legacy)).toBe(false);
  await watch();
  expect(hidden(legacy)).toBe(true);
  expect(callbacks[0]!(1)).toBe(true);
  expect(callbacks[0]!(3)).toBe(false);
  expect(closed).toBe(1);
  expect(hidden(legacy)).toBe(false);
  await watch();
  expect(callbacks[0]!(2)).toBe(false);
  expect(hidden(legacy)).toBe(true);
  expect(callbacks[1]!(1)).toBe(true);
  expect(packets).toEqual([
    "session-v2/synchronized",
    "host/streamResync",
    "session-v2/synchronized",
  ]);
  stream.close();
});
