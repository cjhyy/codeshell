import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  mobilePrepareInputAttachments,
  mobileReadWorkspaceFile,
  sessionHostInitialize,
  sessionInputMethods,
  sessionV3ReadMethods,
  type MobileSessionReadMethod,
  type SessionHistoryReadMethod,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { RemoteHostManager, type RemoteHostManagerOptions } from "./remote-host-manager.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";

const hostId = "host";
const address = { hostId, sessionId: "s" };
const projects = "session-v2/projects/list";
const open = "session-v2/sessions/open";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
const history = [open, turns, items, read] as const;
const offer = (...methods: string[]) => ({
  sessionVersion: 3,
  hostId,
  capabilities: { methods, push: false, maxTurnsPage: 100, maxItemsPage: 200 },
});

type Reply = { type: string; requestId?: string; result?: unknown; error?: { code: number } };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(service: NonNullable<RemoteHostManagerOptions["sessionRead"]>["read"]) {
  const dir = mkdtempSync(join(tmpdir(), "session-negotiation-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devices = new TrustedDeviceStore(join(dir, "devices.json"));
  const phone = devices.addDevice({ name: "phone", secretHash: "synthetic" });
  const host = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw new Error("Unexpected fallback");
    },
    sessionRead: { hostId: async () => hostId, read: service },
  });
  const { port } = await host.start({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => host.stop());

  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => socket.terminate());
    await once(socket, "open");
    const frames: Reply[] = [];
    socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    const next = async () => {
      const index = frames.length;
      await once(socket, "message");
      return frames[index]!;
    };
    const auth = async (deviceId = phone.id) => {
      const reply = next();
      socket.send(JSON.stringify({ type: "auth.device", deviceId, secretHash: "synthetic" }));
      expect((await reply).type).toBe("auth.ok");
    };
    await auth();
    let id = 0;
    function send(method: MobileSessionReadMethod, params: object = address) {
      const requestId = String(++id);
      socket.send(JSON.stringify({ type: "session.v2.read", requestId, method, params }));
      return requestId;
    }
    async function call(method: MobileSessionReadMethod, params?: object) {
      const reply = next();
      const requestId = send(method, params);
      const frame = await reply;
      expect(frame).toMatchObject({ type: "session.v2.reply", requestId });
      return frame;
    }
    const init = (version = 3) => call("initialize", { sessionVersions: [version] });
    return { auth, init, call, send, next, frames };
  }
  return { connect, devices, phone };
}

test("two sockets of the same phone apply separate subsets before calling the Host", async () => {
  const calls: string[] = [];
  let hello = offer(projects);
  const { connect } = await listen(async ({ method }) => {
    if (method === "initialize") return { result: hello };
    calls.push(method);
    return { result: method === projects ? { hostId, projects: [] } : { data: [] } };
  });
  const a = await connect();
  const b = await connect();
  expect((await a.init()).result).toEqual(hello);
  hello = offer(turns, items, read);
  expect((await b.init()).result).toEqual(hello);
  const answers = [
    await a.call(projects, { hostId }),
    await b.call(projects, { hostId }),
    await a.call(turns),
    await b.call(turns),
  ];
  expect(answers.map((reply) => reply.error?.code ?? reply.result)).toEqual([
    { hostId, projects: [] },
    -32601,
    -32601,
    { data: [] },
  ]);
  expect(calls).toEqual([projects, turns]);
});

test("all four history methods validate successful replies, while v2 and other v3 calls stay separate", async () => {
  const calls: string[] = [];
  let result: unknown;
  const { connect } = await listen(async ({ method }) => {
    if (method !== "initialize") calls.push(method);
    return { result };
  });
  const peer = await connect();
  result = sessionHostInitialize(2, hostId, {});
  expect((await peer.init(2)).result).toEqual(result);
  for (const method of history) expect((await peer.call(method)).error?.code).toBe(-32601);
  result = offer(...sessionV3ReadMethods);
  expect((await peer.init()).result).toEqual(result);
  for (const method of sessionV3ReadMethods) {
    if (!history.some((name) => name === method))
      expect((await peer.call(method)).error?.code).toBe(-32601);
  }
  expect(calls).toEqual([]);
  const pages = {
    [open]: {
      session: {
        ...address,
        projectId: "p",
        kind: "work",
        source: { runtime: "native", origin: "mobile" },
        title: "test",
        titleSource: "generated",
        createdAt: 1,
        lastActivityAt: 1,
        runState: "idle",
        settings: {},
        effective: {},
        pendingQuestions: 0,
        pendingApprovals: 0,
      },
      incarnation: "first",
      turns: [],
      watermark: 0,
      pending: { questions: [], approvals: [] },
    },
    [turns]: { data: [], nextCursor: "next" },
    [items]: { data: [], backwardsCursor: "back" },
    [read]: { data: [], missing: ["i"] },
  } satisfies { [M in SessionHistoryReadMethod]: SessionV3Result<M> };
  for (const method of history) {
    const params = method === read ? { ...address, turnId: "t", itemIds: ["i"] } : address;
    result = pages[method];
    expect((await peer.call(method, params)).result).toEqual(result);
    result = { ...pages[method], private: "hidden" };
    const invalid = await peer.call(method, params);
    expect(invalid.error?.code).toBe(-32603);
    expect(invalid).not.toHaveProperty("result");
  }
  expect(calls).toEqual(history.flatMap((method) => [method, method]));
});

test("an empty read offer still routes input, receipts and both mobile-only methods", async () => {
  const key = { ...address, projectId: "p", operationId: "o", inputId: "i" };
  const receipt = { ...key, status: "missing" };
  const [submit, lookup] = sessionInputMethods;
  const calls: string[] = [];
  const { connect } = await listen(async ({ method }) => {
    if (method === "initialize") return { result: offer() };
    calls.push(method);
    if (method === submit) return { result: { receipt } };
    if (method === lookup) return { result: receipt };
    return { error: { code: -32602, message: "Invalid parameters" } };
  });
  const peer = await connect();
  expect((await peer.init()).result).toEqual(offer());
  for (const method of [projects, ...history] as const)
    expect((await peer.call(method)).error?.code).toBe(-32601);
  expect((await peer.call(submit, { ...key, channel: "mobile", input: {} })).result).toEqual({
    receipt,
  });
  expect((await peer.call(lookup, key)).result).toEqual(receipt);
  for (const method of [mobilePrepareInputAttachments, mobileReadWorkspaceFile] as const)
    expect((await peer.call(method, {})).error?.code).toBe(-32602);
  expect(calls).toEqual([submit, lookup, mobilePrepareInputAttachments, mobileReadWorkspaceFile]);
});

test.each(["withdraw", "version", "failed hello", "revoked"] as const)(
  "pending socket results respect the current grant (%s)",
  async (change) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let hello: unknown = offer(turns);
    const { connect, devices, phone } = await listen(async ({ method }) => {
      if (method === "initialize") return { result: hello };
      entered.resolve();
      await resume.promise;
      return { result: { data: [] } };
    });
    const peer = await connect();
    expect((await peer.init()).result).toEqual(hello);
    const requestId = peer.send(turns);
    await entered.promise;
    if (change === "revoked") {
      devices.revoke(phone.id);
    } else if (change === "failed hello") {
      hello = { ...offer(items), hostId: "other" };
      expect((await peer.init()).error?.code).toBe(-32603);
    } else {
      const version = change === "version" ? 2 : 3;
      hello = sessionHostInitialize(version, hostId, {});
      expect((await peer.init(version)).result).toEqual(hello);
      if (version === 2) {
        hello = offer(turns);
        expect((await peer.init()).result).toEqual(hello);
      }
    }
    const next = peer.next();
    resume.resolve();
    const reply = await next;
    expect(reply.requestId).toBe(requestId);
    if (change === "failed hello") expect(reply.result).toEqual({ data: [] });
    else {
      expect(reply.error?.code).toBe(change === "revoked" ? -32010 : -32601);
      expect(reply).not.toHaveProperty("result");
    }
  },
);

test("a socket counts only dispatched requests and releases slots after invalid results", async () => {
  const blocked = Array.from({ length: 8 }, () => Promise.withResolvers<void>());
  let calls = 0;
  const { connect } = await listen(async ({ method }) => {
    if (method === "initialize") return { result: offer(items) };
    const pending = blocked[calls++];
    if (!pending) return { result: { data: [] } };
    await pending.promise;
    return { result: { data: [], extra: true } };
  });
  const peer = await connect();
  expect((await peer.init()).result).toEqual(offer(items));
  expect((await peer.call(turns)).error?.code).toBe(-32601);
  const ids = blocked.map(() => peer.send(items));
  expect((await peer.call(items)).error?.code).toBe(-32012);
  expect(calls).toBe(8);
  for (const [i, pending] of blocked.entries()) {
    const next = peer.next();
    pending.resolve();
    expect(await next).toMatchObject({ requestId: ids[i], error: { code: -32603 } });
  }
  expect((await peer.call(items)).result).toEqual({ data: [] });
  expect(calls).toBe(9);
});

test.each(["same", "different"] as const)(
  "authentication of the %s device retires a pending read and requires a new hello",
  async (identity) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    const { connect, devices, phone } = await listen(async ({ method }, signal) => {
      if (method === "initialize") return { result: offer(items) };
      entered.resolve(signal);
      await resume.promise;
      return { result: { data: [] } };
    });
    const nextDevice =
      identity === "same" ? phone : devices.addDevice({ name: "second", secretHash: "synthetic" });
    const peer = await connect();
    expect((await peer.init()).result).toEqual(offer(items));
    const old = peer.send(items);
    const signal = await entered.promise;
    await peer.auth(nextDevice.id);
    expect(signal.aborted).toBe(true);
    resume.resolve();
    expect((await peer.call(items)).error?.code).toBe(-32600);
    expect((await peer.init()).result).toEqual(offer(items));
    expect((await peer.call(items)).result).toEqual({ data: [] });
    expect(peer.frames.filter((frame) => frame.requestId === old)).toEqual([]);
  },
);
