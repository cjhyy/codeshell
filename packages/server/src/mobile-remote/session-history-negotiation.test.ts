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
const changes = "session-v2/sessions/changes";
const history = [open, turns, items, read, changes] as const;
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

async function listen(
  service: NonNullable<RemoteHostManagerOptions["sessionRead"]>["read"],
  directorySnapshot?: NonNullable<RemoteHostManagerOptions["sessionRead"]>["directorySnapshot"],
  currentHost = async () => hostId,
) {
  const dir = mkdtempSync(join(tmpdir(), "session-negotiation-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devices = new TrustedDeviceStore(join(dir, "devices.json"));
  const phone = devices.addDevice({ name: "phone", secretHash: "synthetic" });
  const host = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw new Error("Unexpected fallback");
    },
    sessionRead: { hostId: currentHost, read: service, directorySnapshot },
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
    return { auth, init, call, send, next, frames, closed: once(socket, "close") };
  }
  return { connect, devices, phone, host };
}

test("worker replies stay on desktop while notifications and phone replies still arrive", async () => {
  const { host, connect, phone } = await listen(async () => ({ result: offer(projects) }));
  const client = await connect();
  await client.init();
  const start = client.frames.length;
  const notice = { jsonrpc: "2.0", method: "mimi/chat.changed", params: { id: 2, result: "ok" } };
  const approval = { jsonrpc: "2.0", method: "agent/approvalRequest", id: 3, params: {} };
  const typed = { type: "composer.result", id: "phone", result: {} };
  host.broadcastRaw(JSON.stringify({ jsonrpc: "2.0", id: 0, result: "x".repeat(199_014) }));
  host.sendRawToDevice(phone.id, JSON.stringify({ id: "local", error: { code: -32603 } }));
  for (const frame of [notice, approval, typed]) host.broadcastRaw(JSON.stringify(frame));
  // The next negotiated reply is also a barrier for everything sent before it.
  client.send("initialize", { sessionVersions: [3] });
  while (!client.frames.slice(start).some((frame) => frame.type === "session.v2.reply"))
    await client.next();
  expect(client.frames.slice(start, -1)).toEqual([notice, approval, typed]);
});

test("an older phone is not sent the model of a turn, a newer one on the same Host is", async () => {
  const turn = {
    turnId: "t",
    ordinal: 1,
    updatedOrdinal: 1,
    status: "completed",
    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
    model: { id: "answered", effort: "high" },
  };
  const { connect } = await listen(async ({ method, params }) => {
    if (method !== "initialize") return { result: { data: [turn] } };
    const sessionVersion = Math.max(...(params as { sessionVersions: number[] }).sessionVersions);
    return { result: { ...offer(turns), sessionVersion } };
  });
  for (const version of [3, 4]) {
    const phone = await connect();
    expect((await phone.init(version)).result).toMatchObject({ sessionVersion: version });
    const { model, ...plain } = turn;
    expect((await phone.call(turns)).result).toEqual({
      data: [version === 4 ? { ...plain, model } : plain],
    });
  }
});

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

test("a phone that knows another id of the Session Host starts over with the right one", async () => {
  // The Host could not be asked when phone access started.
  let current: string | undefined;
  const { connect } = await listen(
    async ({ method, params }) => {
      if (method === "initialize") return { result: { ...offer(projects), hostId: current } };
      return (params as { hostId: string }).hostId === current
        ? { result: { hostId: current, projects: [] } }
        : { error: { code: -32010, message: "revoked" } };
    },
    undefined,
    async () => {
      if (!current) throw Error("Session v2 Host identity unavailable");
      return current;
    },
  );
  const early = await connect();
  expect(early.frames[0]).not.toHaveProperty("sessionReadHostId");
  current = "first";
  // Every phone that authenticates asks again.
  await (await connect()).closed;
  await early.closed;
  const phone = await connect();
  expect(phone.frames[0]).toMatchObject({ sessionReadHostId: "first" });
  await phone.init();
  expect((await phone.call(projects, { hostId: "first" })).result).toEqual({
    hostId: "first",
    projects: [],
  });
  // The Host restarted with a new directory while this phone stayed connected.
  current = "second";
  expect((await phone.call(projects, { hostId: "first" })).error?.code).toBe(-32010);
  await phone.closed;
  const again = await connect();
  expect(again.frames[0]).toMatchObject({ sessionReadHostId: "second" });
  expect((await again.init()).result).toMatchObject({ hostId: "second" });
  expect((await again.call(projects, { hostId: "second" })).error).toBeUndefined();
});

test("all five history methods validate successful replies, while v2 and other v3 calls stay separate", async () => {
  const calls: string[] = [];
  let result: unknown;
  const { connect } = await listen(async ({ method }) => {
    if (method !== "initialize") calls.push(method);
    return { result };
  });
  const peer = await connect();
  result = { ...offer(), sessionVersion: 2 };
  expect((await peer.init(2)).error).toBeDefined();
  for (const method of history) expect((await peer.call(method)).error).toBeDefined();
  const nonDirectory = sessionV3ReadMethods.filter(
    (name) =>
      ![
        "session-v2/sessions/list",
        "session-v2/sessions/updateMeta",
        "session-v2/sessions/updateSettings",
      ].includes(name),
  );
  result = offer(...nonDirectory);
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
    [changes]: { reset: false, turns: [], items: [], removed: [], next: 0, more: false },
  } satisfies { [M in SessionHistoryReadMethod]: SessionV3Result<M> };
  for (const method of history) {
    const params =
      method === changes
        ? { ...address, incarnation: "first", since: 0 }
        : method === read
          ? { ...address, turnId: "t", itemIds: ["i"] }
          : address;
    result = pages[method];
    expect((await peer.call(method, params)).result).toEqual(result);
    result = { ...pages[method], private: "hidden" };
    const invalid = await peer.call(method, params);
    expect(invalid.error?.code).toBe(-32603);
    expect(invalid).not.toHaveProperty("result");
  }
  expect(calls).toEqual(history.flatMap((method) => [method, method]));
});

test("Quick Chat commands require a v3 history grant and stay on their authenticated viewer", async () => {
  const scope = { ...address, projectId: "p" };
  const view = { ...scope, kind: "open", childSessionId: "qchat-host-test", ref: "fork", viewId: "view" };
  const viewers = new Set<string>();
  const { connect } = await listen(async ({ method, viewerId }) => {
    if (method === "initialize") return { result: offer(...history) };
    viewers.add(viewerId);
    if (method === "session-v2/sessions/inputCapabilities")
      return { result: { hostId, drafts: false, goals: true, quickChat: true } };
    if (method === "session-v2/sessions/openQuickChat") return { result: view };
    if (method === "session-v2/sessions/closeQuickChat") return { result: { closed: true } };
    if (method === "session-v2/sessions/stop") return { result: { stopped: true } };
    throw Error("Unexpected method");
  });
  for (const peer of [await connect(), await connect()]) {
    await peer.init();
    expect((await peer.call("session-v2/sessions/prepareDraft", scope)).error?.code).toBe(-32601);
    expect((await peer.call("session-v2/sessions/discardDraft", {
      ...scope, draftId: "forged",
    })).error?.code).toBe(-32601);
    expect((await peer.call("session-v2/sessions/inputCapabilities", { hostId })).result)
      .toMatchObject({ quickChat: true, drafts: false });
    expect((await peer.call("session-v2/sessions/openQuickChat", scope)).result).toEqual(view);
    expect((await peer.call("session-v2/sessions/stop", {
      ...scope, sessionId: view.childSessionId, target: { kind: "quickChat", ref: view.ref }, expectedRunId: "run",
    })).result).toEqual({ stopped: true });
    expect((await peer.call("session-v2/sessions/closeQuickChat", {
      ...scope, viewId: view.viewId, ref: view.ref,
    })).result).toEqual({ closed: true });
  }
  expect(viewers.size).toBe(2);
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
  for (const method of [projects, ...history, "session-v2/sessions/prepareDraft", "session-v2/sessions/discardDraft",
    "session-v2/sessions/openQuickChat", "session-v2/sessions/closeQuickChat",
    "session-v2/sessions/runtimeCapabilities", "session-v2/sessions/control",
    "session-v2/sessions/stop", "session-v2/sessions/inputCapabilities"] as const)
    expect((await peer.call(method)).error?.code).toBe(-32601);
  expect((await peer.call(submit, { ...key, channel: "mobile", input: {} })).result).toEqual({
    receipt,
  });
  expect((await peer.call(lookup, key)).result).toEqual(receipt);
  expect((await peer.call(mobilePrepareInputAttachments, {})).error?.code).toBe(-32602);
  expect((await peer.call(mobileReadWorkspaceFile, {})).error?.code).toBe(-32601);
  expect(calls).toEqual([submit, lookup, mobilePrepareInputAttachments]);
});

test.each(["withdraw", "restore", "failed hello", "revoked"] as const)(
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
      hello = sessionHostInitialize(3, hostId, {});
      expect((await peer.init()).result).toEqual(hello);
      if (change === "restore") {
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

test("同设备两条连接独立选择同名目录，只有已订阅的 viewer 接收通知，降级终止推送", async () => {
  const list = "session-v2/sessions/list",
    subscribe = "session-v2/sessions/subscribeDirectory";
  const project = { hostId, projectId: "p" };
  const row = {
    ...address,
    projectId: "p",
    title: "before",
    titleSource: "custom" as const,
    kind: "work" as const,
    createdAt: 1,
    lastActivityAt: 1,
    runState: "idle" as const,
    source: { origin: "mobile" as const, runtime: "native" as const },
    pendingQuestions: 0,
    pendingApprovals: 0,
    settings: {},
    effective: {},
  };
  let version = 1;
  const { connect } = await listen(
    async ({ method, push, params }) => {
      if (
        method === "initialize" &&
        (params as { sessionVersions: number[] }).sessionVersions[0] !== 3
      )
        return { error: { code: -32020, message: "upgrade" } };
      if (method === "initialize")
        return {
          result: sessionHostInitialize(3, hostId, {}, [], { push: !!push }),
        };
      if (method === list)
        return {
          result: {
            ...project,
            directoryVersion: version,
            sessions: [row],
          },
        };
      return { error: { code: -32601, message: "unknown" } };
    },
    async ({ viewerId }) => ({
      hostId,
      scope: viewerId,
      epoch: "host-epoch",
      versions: { p: version },
      sequence: version,
      sessions: [{ ...row }],
    }),
  );
  const a = await connect(),
    b = await connect();
  await Promise.all([a.init(2), b.init(3)]);
  const [two, three] = await Promise.all([a.call(list, project), b.call(list, project)]);
  expect(two.error).toBeDefined();
  expect(three.result).toMatchObject({ sessions: [row] });
  expect((await a.call(subscribe, project)).error).toBeDefined();
  const sub = (await b.call(subscribe, project)).result as { subscriptionId: string };
  const notice = b.next();
  row.title = "after";
  version++;
  expect(await notice).toMatchObject({
    type: "session.v2.notification",
    method: "session-v2/session/upserted",
    params: { subscriptionId: sub.subscriptionId, n: 1, directoryVersion: version, session: row },
  });
  expect((await b.init(2)).error?.code).toBe(-32020);
  await b.call("session-v2/sessions/unsubscribeDirectory", {
    hostId,
    subscriptionId: sub.subscriptionId,
  });
  row.title = "later";
  version++;
  await Bun.sleep(550);
  expect(a.frames.filter((f) => f.type === "session.v2.notification")).toHaveLength(0);
  expect(b.frames.filter((f) => f.type === "session.v2.notification")).toHaveLength(1);
});

test("手机写入的 operationId 原样透传，同连接收回能力撤销在途写权", async () => {
  const meta = "session-v2/sessions/updateMeta";
  const entered = Promise.withResolvers<AbortSignal>(),
    resume = Promise.withResolvers<void>();
  const payload = { ...address, operationId: "same-id", pinned: true };
  let writable = true;
  const { connect } = await listen(async ({ method, params }, signal) => {
    if (method === "initialize")
      return {
        result: sessionHostInitialize(3, hostId, {}, [], writable ? { push: false } : undefined),
      };
    expect(params).toEqual(payload);
    entered.resolve(signal);
    await resume.promise;
    return { error: { code: -32010, message: "revoked" } };
  });
  const viewer = await connect();
  await viewer.init();
  viewer.send(meta, payload);
  const signal = await entered.promise;
  expect(signal.aborted).toBe(false);
  writable = false;
  await viewer.init();
  expect(signal.aborted).toBe(true);
  const completed = viewer.next();
  resume.resolve();
  expect((await completed).error?.code).toBe(-32601);
  expect((await viewer.call(meta, payload)).error?.code).toBe(-32601);
});

test("同设备迟到页只向发起读取的原订阅补移除，另一个 viewer 的重订不继承 id", async () => {
  const list = "session-v2/sessions/list",
    subscribe = "session-v2/sessions/subscribeDirectory",
    meta = "session-v2/sessions/updateMeta";
  const project = { hostId, projectId: "p" };
  const row = {
    ...project,
    sessionId: "public",
    title: "one",
    titleSource: "custom" as const,
    kind: "work" as const,
    createdAt: 1,
    lastActivityAt: 1,
    runState: "idle" as const,
    source: { origin: "mobile" as const, runtime: "native" as const },
    pendingQuestions: 0,
    pendingApprovals: 0,
    settings: {},
    effective: {},
  };
  let version = 1;
  const rows = () => (version === 1 ? [{ ...row, sessionId: "secret" }, { ...row }] : [{ ...row }]);
  const waiting = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let reads = 0;
  const { connect } = await listen(
    async ({ method }) => {
      if (method === "initialize")
        return { result: sessionHostInitialize(3, hostId, {}, [], { push: true }) };
      if (method === list) {
        const result = { ...project, directoryVersion: version, sessions: rows() };
        if (++reads === 2) waiting.resolve();
        await release.promise;
        return { result };
      }
      if (method !== meta) return { error: { code: -32601, message: "unknown" } };
      row.title = String(++version);
      return { result: { directoryVersion: version, session: { ...row } } };
    },
    async ({ viewerId }) => ({
      hostId,
      scope: viewerId,
      epoch: "e",
      versions: { p: version },
      sequence: version,
      sessions: rows(),
    }),
  );
  const a = await connect(),
    b = await connect(),
    writer = await connect();
  await Promise.all([a.init(), b.init(), writer.init()]);
  const watch = async (peer: typeof a) =>
    ((await peer.call(subscribe, project)).result as { subscriptionId: string }).subscriptionId;
  const original = await watch(a);
  await watch(b);
  const first = a.next(),
    second = b.next();
  const lateA = a.send(list, project),
    lateB = b.send(list, project);
  await waiting.promise;
  const change = () =>
    writer.call(meta, {
      hostId,
      sessionId: "public",
      operationId: String(version),
      customTitle: String(version + 1),
    });
  expect((await change()).error).toBeUndefined();
  for (const frame of await Promise.all([first, second]))
    expect(frame).toMatchObject({
      method: "session-v2/session/upserted",
      params: { n: 1, directoryVersion: 2, session: { title: "2" } },
    });
  const replacement = await watch(b);
  const replies = Promise.all([a.next(), b.next()]);
  release.resolve();
  expect((await replies).map((r) => r.requestId)).toEqual([lateA, lateB]);
  expect(await a.next()).toMatchObject({
    method: "session-v2/session/removed",
    params: { sessionId: "secret", subscriptionId: original, n: 2, directoryVersion: 2 },
  });
  const next = b.next();
  await change();
  expect(await next).toMatchObject({
    method: "session-v2/session/upserted",
    params: { subscriptionId: replacement, n: 1, directoryVersion: 3 },
  });
  expect(b.frames.filter((frame) => frame.type === "session.v2.notification")).toHaveLength(2);
});
