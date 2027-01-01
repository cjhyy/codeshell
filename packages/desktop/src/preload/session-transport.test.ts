import { createHash } from "node:crypto";
import { readRunDelivery } from "../shared/agent-delivery.js";
import { afterEach, expect, test } from "bun:test";
import {
  sessionHostInitialize,
  sessionHistoryReadMethods,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DesktopSessionEvent,
  SessionRequest,
  SessionsRestored,
} from "../shared/session-transport.js";
import { DesktopHostClient } from "./desktop-host-client.js";
import { memorySessionInputAttempts } from "./session-input-attempts.js";
import { installDesktopSessions } from "../renderer/session-connection.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});
const hostId = "host";
const hello = {
  sessionVersions: [4, 3], inputReceipts: true, ordinaryInput: true,
} satisfies SessionV3Params<"initialize">;
const address = { hostId, sessionId: "session" };
const scope = { ...address, projectId: "project" };
const key = { ...scope, inputId: "entry", operationId: "entry" };
const input = { ...key, channel: "native" as const, input: { task: "sample" } };
const opened: SessionV3Result<"session-v2/sessions/open"> = {
  session: {
    ...scope,
    kind: "work",
    source: { runtime: "native", origin: "desktop" },
    title: "first",
    titleSource: "custom",
    createdAt: 1,
    lastActivityAt: 1,
    runState: "idle",
    settings: {},
    effective: {},
    pendingApprovals: 0,
    pendingQuestions: 0,
  },
  incarnation: "stream",
  watermark: 1,
  turns: [],
  pending: { questions: [], approvals: [] },
};
const open = "session-v2/sessions/open",
  list = "session-v2/sessions/list",
  sub = "session-v2/sessions/subscribe",
  directory = "session-v2/sessions/subscribeDirectory",
  changes = "session-v2/sessions/changes",
  receipt = "session-v2/sessions/getInputReceipt",
  submit = "session-v2/sessions/submitInput";
const full = () =>
  sessionHostInitialize(3, hostId, hello, sessionHistoryReadMethods, { push: true }, true);
type Frame = { method: string; params: Record<string, unknown>; id?: number };
type Handler = (params: Frame["params"], req: Frame) => unknown;
const pause = Symbol();
function setup(attempts = memorySessionInputAttempts()) {
  const host = new DesktopHostClient(2500, undefined, attempts);
  cleanup.push(() => host.disconnect("unavailable"));
  const page = Object.assign(new EventTarget(), { hidden: false });
  const install = () => {
    const owner = installDesktopSessions(host.sessionV3, page);
    cleanup.push(owner.dispose);
    return owner;
  };
  const attach = async (handlers: Record<string, Handler> = {}, generation = 1) => {
    const { port1, port2 } = new MessageChannel();
    const calls: Frame[] = [];
    cleanup.push(() => port2.close());
    const push = (method: string, params: object, epoch?: string) =>
      port2.postMessage({ jsonrpc: "2.0", method, params, ...(epoch && { epoch }) });
    const reply = (req: Frame, result: unknown) =>
      port2.postMessage({ jsonrpc: "2.0", id: req.id, result });
    const fail = (req: Frame, code: number) =>
      port2.postMessage({
        jsonrpc: "2.0",
        id: req.id,
        error: { code, message: "private", data: { private: true } },
      });
    let next = 0;
    const defaults: Record<string, Handler> = {
      initialize: full,
      "session-v2/sessions/inputCapabilities": () => ({ hostId, drafts: true, goals: true, quickChat: false }),
      "session-v2/sessions/prepareDraft": (params) => ({ ...params, draftId: "host-draft" }),
      [open]: () => opened,
      [sub]: () => ({ subscriptionId: "watch" + ++next, epoch: "epoch", watermark: 5 }),
      [directory]: () => ({ subscriptionId: "dir" + ++next, epoch: "epoch", directoryVersion: 1 }),
      [list]: () => ({
        hostId,
        projectId: scope.projectId,
        directoryVersion: 1,
        sessions: [opened.session],
      }),
      [changes]: () => ({ reset: false, turns: [], items: [], removed: [], more: false, next: 2 }),
      [receipt]: () => ({ ...key, status: "missing" }),
      [submit]: () => ({ receipt: { ...key, status: "accepted", turnId: "t" } }),
    };
    port2.onmessage = ({ data: req }: MessageEvent<Frame>) => {
      calls.push(req);
      if (req.id === undefined) return;
      const result =
        req.method === "initialize" && req.params.protocolVersions
          ? {
              protocolVersion: "2.0",
              host: { kind: "electron", version: "test" },
              methods: ["links/listLocalProviders", "agent/run", "external/start"],
            }
          : ((handlers[req.method] ?? defaults[req.method])?.(req.params, req) ?? {});
      if (result !== pause) reply(req, result);
    };
    await host.attach(port1, generation);
    return {
      calls,
      push,
      reply,
      fail,
      port1,
      port2,
      requests: (method: string) => calls.filter((r) => r.method === method),
    };
  };
  return { host, attach, install, page, attempts };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}
function capture(host: DesktopHostClient) {
  let send!: SessionRequest;
  const events: DesktopSessionEvent[] = [];
  const off = host.sessionV3.listen((e) => {
    events.push(e);
    if (e.type === "ready") send = e.request;
  });
  cleanup.push(off);
  return { send, events, off };
}

test("a directory sample shares the installed reader without renegotiating or replacing a watch", async () => {
  const { host, attach, install } = setup();
  const port = await attach();
  const read = () => host.sessionV3.listProject(scope.projectId, 20);
  expect(await read()).toBeUndefined();
  const owner = install();
  await owner.ready();
  await owner.client.open(scope.sessionId);
  const before = port.calls.length;
  expect((await read())?.sessions).toEqual([opened.session]);
  expect(port.calls.slice(before)).toEqual([
    expect.objectContaining({
      method: list,
      params: { hostId, projectId: scope.projectId, limit: 20 },
    }),
  ]);
});

test("only an installed reader negotiates, once, after the port hello, with no v2 downgrade", async () => {
  const { host, install, attach } = setup();
  const p = await attach();
  expect(p.calls.map((r) => r.params)).toEqual([{ protocolVersions: ["2.0"], streamAck: true }]);
  const a = install(),
    b = install();
  expect(a.client).toBe(b.client);
  await a.ready();
  a.dispose();
  a.dispose();
  expect(b.client.hello?.hostId).toBe(hostId);
  expect(() => host.sessionReadTransport()).toThrow();
  expect(p.calls.map((r) => r.params)).toEqual([
    { protocolVersions: ["2.0"], streamAck: true },
    hello,
  ]);
  b.dispose();
  expect(a.client.hello).toBeUndefined();
  const next = await attach();
  expect(next.calls).toHaveLength(1);
  await install().ready();
  expect(next.calls).toHaveLength(2);
});

test("a bound transport cannot be taken over by another reader", async () => {
  const { host, attach, install } = setup();
  const p = await attach();
  await host.sessionReadTransport()("initialize", hello);
  await expect(install().ready()).rejects.toThrow();
  expect(p.calls).toHaveLength(2);
});

test("session bridge rejects unbound, inherited, unadvertised, malformed and cross-host calls", async () => {
  const { host, attach } = setup();
  const p = await attach({
    initialize: () => sessionHostInitialize(3, hostId, {}, ["session-v2/sessions/open"]),
    [open]: () => ({ ...opened, private: true }),
  });
  const { send, off } = capture(host);
  const raw = send as (method: string, params: unknown) => Promise<unknown>;
  for (const [name, params] of [
    [open, address],
    ["initialize", { sessionVersions: [2, 3] }],
    ["initialize", { sessionVersions: [2] }],
    ["agent/run", {}],
    ["toString", {}],
    ["__proto__", {}],
  ] as const)
    expect(await raw(name, params)).toMatchObject({ ok: false });
  expect(p.calls).toHaveLength(1);
  expect(await send("initialize", { ...hello, sessionVersions: [3] })).toMatchObject({ ok: true });
  for (const [name, params] of [
    [list, scope],
    ["session-v2/sessions/openLinked", { ...address, turnId: "t", itemId: "i" }],
    [sub, address],
    [submit, input],
    [receipt, key],
    [open, { ...address, hostId: "another" }],
    [open, { ...address, extra: true }],
  ] as const)
    expect(await raw(name, params)).toMatchObject({ ok: false });
  expect(p.calls).toHaveLength(2);
  const invalid = await send(open, address);
  expect(invalid).toMatchObject({ ok: false, code: -32603 });
  expect(JSON.stringify(invalid)).not.toContain("private");
  off();
  expect(await send(open, address)).toMatchObject({ ok: false });
  expect(p.calls).toHaveLength(3);
});

test("early sync, epoch gap, directory and session resync share one port and ACK budget", async () => {
  const { install, attach } = setup();
  const owner = install(),
    ready = owner.ready();
  let n = 0;
  const p = await attach({
    [sub]: () => {
      const subscriptionId = "watch" + ++n;
      p.push("session-v2/synchronized", { subscriptionId, n: 1, watermark: 5 }, "epoch");
      return { subscriptionId, epoch: "epoch", watermark: 5 };
    },
    [changes]: () => ({ reset: false, turns: [], items: [], removed: [], more: false, next: 5 }),
    [list]: () => ({
      hostId,
      projectId: scope.projectId,
      directoryVersion: 1,
      sessions: [opened.session],
    }),
  });
  await ready;
  const view = await owner.client.open(address.sessionId);
  await until(() => view.state.watermark === 5);
  const dir = await owner.client.directory([scope.projectId]);
  p.push("session-v2/session/upserted", {
    subscriptionId: "dir1",
    n: 1,
    session: { ...opened.session, title: "new" },
    directoryVersion: 2,
  });
  await until(() => dir.rows(scope.projectId)[0]?.title === "new");
  p.push("session-v2/synchronized", { subscriptionId: "watch1", n: 2, watermark: 99 }, "wrong");
  await until(() => n === 2);
  expect(p.requests(changes)[0]?.params).toMatchObject({ since: 5, incarnation: "stream" });
  p.push("host/streamResync", { sessionIds: [] });
  await until(() => n === 3 && p.requests(directory).length === 2);
  expect(p.requests("initialize")).toHaveLength(2);
  for (let i = 0; i < 4096; i++)
    p.push("session-v2/synchronized", { subscriptionId: "retired", n: i + 1, watermark: 100 });
  await until(
    () =>
      p.requests("host/streamAck").reduce((sum, f) => sum + Number(f.params.received), 0) >= 4101,
  );
  expect(view.state.watermark).toBe(5);
  p.push("session-v2/accessRevoked", { sessionId: address.sessionId });
  await until(() => !owner.client.current);
  expect(dir.rows(scope.projectId)).toEqual([]);
});

test("queued reads and writes retire with the original generation; late replies have no authority", async () => {
  const { host, attach } = setup();
  const p = await attach({ [open]: () => pause });
  const { send } = capture(host);
  await send("initialize", { sessionVersions: [3] });
  const reads = Array.from({ length: 40 }, () => send(open, address));
  const edit = send("session-v2/sessions/updateMeta", {
    ...address,
    pinned: true,
    operationId: "write",
  });
  await until(() => p.requests(open).length === 32);
  const next = await attach();
  for (const req of p.requests(open)) p.reply(req, opened);
  for (const result of await Promise.all([...reads, edit]))
    expect(result).toMatchObject({ ok: false });
  expect(next.calls).toHaveLength(1);
  expect(p.requests("session-v2/sessions/updateMeta")).toHaveLength(0);
});

test("ordinary inputs use a proven row, one durable claim, and digest-scoped receipt recovery across windows", async () => {
  const a = setup(),
    b = setup(a.attempts);
  const owner = a.install(),
    other = b.install();
  const p = await a.attach({ [submit]: () => pause });
  const q = await b.attach();
  await Promise.all([owner.ready(), other.ready()]);
  const { client } = owner;
  const pending = client.submitInput(input).catch((e) => e);
  expect(await pending).toMatchObject({ delivery: "not_sent" });
  expect(p.requests(submit)).toHaveLength(0);
  await client.open(address.sessionId);
  await other.client.open(address.sessionId);
  const sent = client.submitInput(input).catch((e) => e);
  await until(() => p.requests(submit).length === 1);
  const slot = JSON.stringify([key.sessionId, key.inputId]);
  const prior = await a.attempts.get(slot);
  expect(prior?.key).toEqual(key);
  expect(p.requests(receipt).at(-1)?.params.inputDigest).toBe(prior!.digest);
  expect(await other.client.submitInput(input).catch((e) => e)).toMatchObject({
    delivery: "unknown",
  });
  expect(q.requests(submit)).toHaveLength(0);
  a.host.disconnect("reconnecting");
  expect(await sent).toMatchObject({ delivery: "unknown" });
  expect(await a.attempts.get(slot)).toEqual(prior);
  const reopened = setup(a.attempts);
  const fresh = reopened.install();
  const r = await reopened.attach({
    [receipt]: () => ({ ...key, status: "accepted", turnId: "t" }),
  });
  await fresh.ready();
  expect(
    await fresh.client.submitInput({ ...input, input: { task: "changed" } }).catch((e) => e),
  ).toMatchObject({ code: -32022 });
  expect(await fresh.client.getInputReceipt(key)).toMatchObject({ status: "accepted" });
  expect(r.requests(receipt)[0]?.params).toEqual({ ...key, inputDigest: prior!.digest });
  expect(r.requests(submit)).toHaveLength(0);
});

test("receipt capability alone never permits submit or forged scope, even with a hand-crafted request", async () => {
  const { host, attach } = setup();
  const p = await attach({
    initialize: () =>
      sessionHostInitialize(3, hostId, { inputReceipts: true }, ["session-v2/sessions/open"]),
  });
  const { send } = capture(host);
  await send("initialize", { sessionVersions: [3], inputReceipts: true, ordinaryInput: true });
  await send(open, address);
  expect(await send(submit, input)).toMatchObject({ ok: false, code: -32601 });
  expect(await send(receipt, { ...key, projectId: "elsewhere" })).toMatchObject({ ok: false });
  expect(await send(receipt, key)).toMatchObject({ ok: true, result: { status: "missing" } });
  expect(p.requests(submit)).toHaveLength(0);
  expect(p.requests(receipt)).toHaveLength(1);
});

test("input preflight cannot follow a replacement port or release a foreign claim", async () => {
  const { host, attach, install, attempts } = setup();
  const owner = install();
  const p = await attach({ [receipt]: () => pause });
  await owner.ready();
  await owner.client.open(address.sessionId);
  const sent = owner.client.submitInput(input).catch((e) => e);
  await until(() => p.requests(receipt).length === 1);
  const q = await attach();
  await owner.ready();
  expect(await sent).toMatchObject({ delivery: "not_sent" });
  expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
  expect(q.requests(submit)).toHaveLength(0);
  expect(p.requests(submit)).toHaveLength(0);
  expect(await host.submitWorkInput(
    "native",
    { sessionId: key.sessionId, clientMessageId: "special", goal: "goal" },
  ).catch((error) => error)).toBeInstanceOf(Error);
  for (const invalid of [
    { task: "first" },
    { task: "goal", goal: "plan", injected: false },
    { task: "hi", ephemeral: true, sessionId: key.sessionId, clientMessageId: "child" },
    { task: "hi", quickChatClaimId: "stale", sessionId: key.sessionId, clientMessageId: "old" },
    { task: "hi", behaviorMode: "quickChatRestricted", sessionId: key.sessionId, clientMessageId: "side" },
  ]) {
    const error = await host.submitWorkInput("native", invalid).catch((e) => e);
    expect(error).toMatchObject({ cause: { code: -32602 } });
    expect(readRunDelivery(new Error(error.message), key.inputId)).toBe("not_sent");
  }
});

test.each([
  { code: -32603, data: { delivery: "not_sent" }, record: "missing", delivery: "not_sent" },
  { code: -32010, data: { delivery: "not_sent" }, record: "missing", delivery: "not_sent" },
  { code: -32602, data: undefined, record: "missing", delivery: "not_sent" },
  { code: -32602, data: undefined, record: "unknown", delivery: "unknown" },
  { code: -32602, data: undefined, record: "unreadable", delivery: "unknown" },
  // Without the Host's word a missing receipt is not enough for any other failure.
  { code: -32603, data: undefined, record: "missing", delivery: "unknown" },
])("a Host failure releases the input only when proven ($code, $data, $record)", async (c) => {
  const { host, attach, install, attempts } = setup();
  const owner = install();
  let failing = true;
  const p = await attach({
    [receipt]: (_params, req) => {
      if (!p.requests(submit).length || c.record === "missing") return { ...key, status: "missing" };
      if (c.record === "unknown") return { ...key, status: "unknown" };
      p.fail(req, -32603);
      return pause;
    },
    [submit]: (_params, req) => {
      if (!failing) return { receipt: { ...key, status: "accepted", turnId: "t" } };
      p.port2.postMessage({
        jsonrpc: "2.0", id: req.id, error: { code: c.code, message: "private", data: c.data },
      });
      return pause;
    },
  });
  await owner.ready();
  await owner.client.open(address.sessionId);
  const slot = JSON.stringify([key.sessionId, key.inputId]);
  const send = () => host.submitWorkInput("native", {
    task: "hi", sessionId: key.sessionId, projectId: key.projectId, clientMessageId: key.inputId,
  });
  const error = await send().catch((e) => e);
  expect(readRunDelivery(new Error(error.message), key.inputId) ?? "unknown").toBe(c.delivery);
  expect(!!(await attempts.get(slot))).toBe(c.delivery === "unknown");
  expect(p.requests(submit)).toHaveLength(1);
  if (c.delivery === "unknown" || c.code === -32010) return;
  failing = false;
  expect(await send()).toMatchObject({ accepted: true });
  expect(p.requests(submit).map((r) => r.params.inputId)).toEqual([key.inputId, key.inputId]);
});

test("a draft Goal and a continuation use one capability probe and distinct receipt keys", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  const p = await attach({
    [open]: ({ sessionId }) => ({ ...opened, session: { ...opened.session, sessionId } }),
    [receipt]: ({ inputDigest: _, ...params }) => ({ ...params, status: "missing" }),
    [submit]: ({ channel: _, input: _body, ...params }) => ({
      receipt: { ...params, status: "accepted", turnId: "turn" },
    }),
  });
  await owner.ready();
  const sessionId = host.sessionV3.createDraftId("project");
  const run = (clientMessageId: string, intent: object) => host.submitWorkInput("native", {
    projectId: "project", sessionId, clientMessageId, task: "hi", ...intent,
  });
  expect(await run("one", { goal: "finish" })).toMatchObject({ accepted: true });
  const version = { goalId: "g", revision: 7 };
  expect(await run("two", { goalContinuation: version })).toMatchObject({ accepted: true });
  const questionKey = JSON.stringify(["g", 7, "which?"]);
  expect(await run("answer", { goalContinuation: { ...version, questionKey } })).toMatchObject({ accepted: true });
  expect(p.requests(submit).map((req) => req.params.input)).toEqual([
    { projectId: "project", task: "hi", target: { kind: "draft", draftId: "host-draft" },
      action: { kind: "startGoal", objective: "finish", expected: null } },
    { projectId: "project", task: "hi", action: { kind: "continueGoal", ...version } },
    { projectId: "project", task: "hi", action: { kind: "answerGoal", ...version, questionKey } },
  ]);
  expect(p.requests(receipt).map((req) => req.params.inputId)).toEqual(["one", "two", "answer"]);
  expect(p.requests("session-v2/sessions/inputCapabilities")).toHaveLength(1);
});

test.each(["settled", "busy", "denied", "replaced", "stopped", "older stop"])(
  "an immediate follow-up only retries the preflight read on its original port (%s)",
  async (outcome) => {
    const { host, install, attach } = setup();
    const owner = install();
    const p = await attach({ [open]: () => pause });
    await owner.ready();
    const pending = host.submitWorkInput("native", {
      task: "follow up",
      sessionId: key.sessionId,
      projectId: key.projectId,
      clientMessageId: key.inputId,
    }).catch((error) => error);
    await until(() => p.requests(open).length === 1);
    const initial = p.requests(open)[0]!;
    p.fail(initial, outcome === "denied" ? -32010 : -32012);
    if (outcome === "denied") {
      expect(await pending).toMatchObject({ cause: { code: -32010 } });
      expect(p.requests(open)).toHaveLength(1);
    } else {
      await until(() => p.requests(open).length === 2);
      expect(p.requests(receipt)).toHaveLength(0);
      expect(p.requests(submit)).toHaveLength(0);
      if (outcome === "replaced") {
        const next = await attach();
        await owner.ready();
        expect(await pending).toBeInstanceOf(Error);
        expect(next.requests(open)).toHaveLength(0);
        expect(next.requests(submit)).toHaveLength(0);
      } else if (outcome === "busy") {
        for (let n = 2; n <= 4; n++) {
          await until(() => p.requests(open).length === n);
          p.fail(p.requests(open)[n - 1]!, -32012);
        }
        expect(await pending).toMatchObject({ cause: { code: -32012 } });
        expect(p.requests(open)).toHaveLength(4);
      } else {
        if (outcome === "stopped" || outcome === "older stop")
          host.cancelWorkPreflight(key.sessionId, outcome === "older stop" ? "previous" : undefined);
        p.reply(p.requests(open)[1]!, opened);
        const result = await pending;
        if (outcome !== "stopped") {
          expect(result).toMatchObject({ accepted: true, turnId: "t" });
          expect(p.requests(receipt)).toHaveLength(1);
          expect(p.requests(submit)).toHaveLength(1);
          expect(p.requests(submit)[0]?.params).toMatchObject(key);
          return;
        }
        expect(readRunDelivery(new Error(result.message), key.inputId)).toBe("not_sent");
      }
    }
    expect(p.requests(submit)).toHaveLength(0);
    expect(p.requests(receipt)).toHaveLength(0);
  },
);

test.each(["before", "after"])("Session Stop %s posting preserves the actual handoff result", async (when) => {
  const { host, install, attach, attempts } = setup();
  const owner = install();
  const p = await attach({
    [receipt]: () => pause,
    [submit]: () => pause,
  });
  await owner.ready();
  const send = () => host.submitWorkInput("native", {
    task: "follow up", sessionId: key.sessionId, clientMessageId: key.inputId,
  }).catch((error) => error);
  const pending = send();
  await until(() => p.requests(receipt).length === 1);
  if (when === "before") host.cancelWorkPreflight(key.sessionId);
  p.reply(p.requests(receipt)[0]!, { ...key, status: "missing" });
  if (when === "before") {
    const error = await pending;
    expect(readRunDelivery(new Error(error.message), key.inputId)).toBe("not_sent");
    expect(p.requests(submit)).toHaveLength(0);
    expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
  } else {
    await until(() => p.requests(submit).length === 1);
    host.cancelWorkPreflight(key.sessionId);
    p.reply(p.requests(submit)[0]!, { receipt: { ...key, status: "accepted", turnId: "t" } });
    expect(await pending).toMatchObject({ accepted: true, turnId: "t" });
    expect(p.requests(submit)).toHaveLength(1);
  }
});

test("native first turns require a fresh draft, never a failed read or a caller-supplied flag", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  const p = await attach({
    [open]: (_params, req) => {
      p.fail(req, -32012);
      return pause;
    },
    [receipt]: ({ inputDigest: _, ...params }) => ({ ...params, status: "missing" }),
    [submit]: ({ channel: _, input: _body, ...params }) => ({
      receipt: { ...params, status: "accepted", turnId: "first-turn" },
    }),
  });
  await owner.ready();
  const run = (sessionId: string) =>
    host.submitWorkInput(
      "native",
      { sessionId, clientMessageId: "first", task: "sample" },
    );
  await owner.client.open(address.sessionId).catch(() => {});
  expect(await run(address.sessionId).catch((e) => e)).toMatchObject({ cause: { code: -32012 } });
  const id = host.sessionV3.createDraftId();
  await run(id);
  expect(await run(id).catch((e) => e)).toMatchObject({ cause: { code: -32012 } });
  expect(p.requests(submit)).toHaveLength(1);
  expect(p.requests(submit)[0]?.params.input).toEqual({
    task: "sample", target: { kind: "draft", draftId: "host-draft" },
  });
});

test("a denied project, wrong channel, changed operation or special payload cannot submit through v3", async () => {
  const { host, attach, attempts } = setup();
  const p = await attach();
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  await send(open, address);
  for (const patch of [
    { projectId: "other" },
    { hostId: "other" },
    { channel: "mobile" },
    { input: { goal: "special" } },
    { input: { task: "x", projectId: "other" } },
  ])
    expect(await send(submit, { ...input, ...patch } as typeof input)).toMatchObject({
      ok: false,
      delivery: "not_sent",
    });
  const slot = JSON.stringify([key.sessionId, key.inputId]);
  await attempts.claim(slot, { key, digest: "a".repeat(64) });
  expect(await send(submit, { ...input, operationId: "other" })).toMatchObject({
    ok: false,
    delivery: "not_sent",
  });
  expect((await attempts.get(slot))?.key).toEqual(key);
  expect(p.requests(receipt)).toHaveLength(0);
  expect(p.requests(submit)).toHaveLength(0);
});

test("foreground renews the watch, pagehide closes it and throwing out an old generation cannot replace its successor", async () => {
  const { install, attach, page } = setup();
  const owner = install();
  const p = await attach({}, 2);
  await owner.ready();
  await owner.client.open(address.sessionId);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  await until(() => p.requests(sub).length === 2);
  expect(p.requests(changes)).toHaveLength(1);
  const stale = await attach({}, 1);
  expect(stale.calls).toHaveLength(0);
  expect(owner.client.current).toBeDefined();
  page.dispatchEvent(new Event("pagehide"));
  expect(owner.client.hello).toBeUndefined();
  const next = await attach({}, 3);
  expect(next.calls).toHaveLength(1);
});

test("same-port detach retires queued metadata writes before they start", async () => {
  const { host, attach } = setup();
  const p = await attach({ [open]: () => pause });
  const { send, off } = capture(host);
  await send("initialize", { sessionVersions: [3] });
  const reads = Array.from({ length: 32 }, () => send(open, address));
  const edit = send("session-v2/sessions/updateMeta", {
    ...address,
    pinned: true,
    operationId: "write",
  });
  await until(() => p.requests(open).length === 32);
  off();
  for (const req of p.requests(open)) p.reply(req, opened);
  for (const result of await Promise.all([...reads, edit]))
    expect(result).toMatchObject({ ok: false });
  expect(p.requests("session-v2/sessions/updateMeta")).toHaveLength(0);
});

test("when a queued preflight is revoked the original claim is released without sending", async () => {
  const { host, attach, attempts } = setup();
  const p = await attach({ [receipt]: () => pause });
  const { send, events } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  await send(open, address);
  const pending = send(submit, input);
  await until(() => p.requests(receipt).length === 1);
  p.push("session-v2/accessRevoked", { sessionId: address.sessionId });
  await until(() => events.length === 2);
  p.reply(p.requests(receipt)[0]!, { ...key, status: "missing" });
  expect(await pending).toMatchObject({ ok: false, code: -32010, delivery: "not_sent" });
  expect(p.requests(submit)).toHaveLength(0);
  expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
});

test("a second hello on a bound transport cannot retire live subscriptions or enable openLinked", async () => {
  const { host, attach } = setup();
  const p = await attach({
    initialize: () => {
      const reply = full();
      if (reply.sessionVersion === 3)
        reply.capabilities.methods.push("session-v2/sessions/openLinked");
      return reply;
    },
  });
  const { send } = capture(host);
  const init = await send("initialize", { sessionVersions: [3] });
  expect(init.ok && init.result.capabilities.methods).not.toContain(
    "session-v2/sessions/openLinked",
  );
  expect(
    await send("session-v2/sessions/openLinked", { ...address, turnId: "turn", itemId: "item" }),
  ).toMatchObject({ ok: false });
  expect(await send("initialize", { sessionVersions: [3] })).toMatchObject({ ok: false });
  expect(p.calls).toHaveLength(2);
});

test("the workbench submit path uses the open row and can confirm a prior claim on a receipt-only port", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  const p = await attach({ [submit]: () => pause });
  await owner.ready();
  await owner.client.open(address.sessionId);
  const send = () =>
    host.submitWorkInput(
      "native",
      { sessionId: key.sessionId, clientMessageId: key.inputId, ...input.input },
    );
  const pending = send().catch((e) => e);
  await until(() => p.requests(submit).length === 1);
  host.disconnect("reconnecting");
  expect(await pending).toMatchObject({ delivery: "unknown" });
  const q = await attach({
    initialize: () => sessionHostInitialize(3, hostId, { inputReceipts: true }),
    [receipt]: () => ({ ...key, status: "accepted", turnId: "committed" }),
  });
  await owner.ready();
  expect(await send()).toMatchObject({ receipt: { status: "accepted", turnId: "committed" } });
  expect(q.requests(receipt)[0]?.params.inputDigest).toHaveLength(64);
  expect(q.requests(submit)).toHaveLength(0);
  expect(q.requests("initialize")).toHaveLength(2);
});

test("late subscription results are released only on the originating port; unknown pushes never cross the bridge", async () => {
  const { host, attach } = setup();
  const p = await attach({ [sub]: () => pause });
  const { send, events, off } = capture(host);
  await send("initialize", { sessionVersions: [3] });
  p.push("session-v2/synchronized", { subscriptionId: "foreign", n: 1, watermark: 8 });
  await until(() => p.requests("host/streamAck").length === 1);
  expect(events).toHaveLength(1);
  const pending = send(sub, { ...address, incarnation: "inc", since: 0 });
  await until(() => p.requests(sub).length === 1);
  off();
  p.reply(p.requests(sub)[0]!, { subscriptionId: "late", epoch: "e", watermark: 2 });
  expect(await pending).toMatchObject({ ok: false });
  await until(() => p.requests("session-v2/sessions/unsubscribe").length === 1);
  expect(p.requests("session-v2/sessions/unsubscribe")[0]?.params).toEqual({
    hostId,
    subscriptionId: "late",
  });
});

test("invalid ordinary messages and mismatched receipts never cause a post", async () => {
  const { host, attach } = setup();
  const p = await attach({
    [receipt]: () => ({ ...key, status: "missing", sessionId: "another" }),
  });
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  await send(open, address);
  for (const task of [null, " ", 1, "a".repeat(512 * 1024 + 1)])
    expect(await send(submit, { ...input, input: { task } })).toMatchObject({
      ok: false,
      code: -32602,
      delivery: "not_sent",
    });
  expect(p.requests(receipt)).toHaveLength(0);
  expect(await send(submit, input)).toMatchObject({
    ok: false,
    code: -32010,
    delivery: "not_sent",
  });
  expect(p.requests(submit)).toHaveLength(0);
});

test("a closed port during the v3 hello cannot finish a replacement connection", async () => {
  const { install, attach } = setup();
  const owner = install();
  const ready = owner.ready().catch((e) => e);
  const p = await attach({ initialize: () => pause });
  await until(() => p.requests("initialize").length === 2);
  p.port2.close();
  expect(await ready).toBeInstanceOf(Error);
  const q = await attach();
  expect((await owner.ready()).hostId).toBe(hostId);
  expect(q.calls).toHaveLength(2);
});

test.each(["recover", "busy", "denied", "revoke", "control"] as const)(
  "only a transient capability read on the same grant may retry (%s)",
  async (mode) => {
    const { host, attach } = setup();
    const method = "session-v2/sessions/runtimeCapabilities";
    const control = "session-v2/sessions/control";
    const p = await attach({ [method]: () => pause, [control]: () => pause });
    const { send } = capture(host);
    await send("initialize", { ...hello, sessionVersions: [3] });
    const ask = mode === "control" ? control : method;
    const result = mode === "control"
      ? send(control, { ...address, action: { kind: "stop" } })
      : send(method, { hostId, target: { sessionId: address.sessionId }, model: null });
    await until(() => p.requests(ask).length === 1);
    p.fail(p.requests(ask)[0]!, mode === "denied" ? -32010 : -32012);
    if (mode === "denied" || mode === "control") {
      expect(await result).toMatchObject({ ok: false, code: mode === "denied" ? -32010 : -32012 });
      expect(p.requests(ask)).toHaveLength(1);
      return;
    }
    await until(() => p.requests(method).length === 2);
    if (mode === "recover") {
      p.reply(p.requests(method)[1]!, { hostId, capabilities: null });
      expect(await result).toEqual({ ok: true, result: { hostId, capabilities: null } });
      expect(p.requests(method)).toHaveLength(2);
      return;
    }
    p.fail(p.requests(method)[1]!, -32001);
    if (mode === "revoke") {
      p.push("session-v2/accessRevoked", { sessionId: address.sessionId });
      expect(await result).toMatchObject({ ok: false, code: -32010 });
      expect(p.requests(method)).toHaveLength(2);
      return;
    }
    for (const n of [3, 4]) {
      await until(() => p.requests(method).length === n);
      p.fail(p.requests(method)[n - 1]!, -32012);
    }
    expect(await result).toMatchObject({ ok: false, code: -32012 });
    expect(p.requests(method)).toHaveLength(4);
  },
);

test("a legacy control denial is not a session revocation, but accessRevoked still is", async () => {
  const { host, attach } = setup();
  const method = "session-v2/sessions/control";
  const p = await attach({ [method]: () => pause });
  const { send, events } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  expect(await send(open, address)).toMatchObject({ ok: true });
  const stop = send(method, { ...address, action: { kind: "stop" } });
  await until(() => p.requests(method).length === 1);
  p.fail(p.requests(method)[0]!, -32010);
  expect(await stop).toMatchObject({ ok: false, code: -32010 });
  expect(await send(open, address)).toMatchObject({ ok: true });
  p.push("session-v2/accessRevoked", { sessionId: address.sessionId });
  await until(() => events.some(e => e.type === "notice" && e.notice.method === "session-v2/accessRevoked"));
  expect(await send(open, address)).toMatchObject({ ok: false, code: -32010 });
});

test("an authoritative write denial invalidates open input proof even without a push", async () => {
  const { host, attach } = setup();
  const p = await attach({
    "session-v2/sessions/updateMeta": (_params, req) => {
      p.fail(req, -32010);
      return pause;
    },
  });
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  expect(await send(open, address)).toMatchObject({ ok: true });
  expect(
    await send("session-v2/sessions/updateMeta", { ...address, operationId: "edit", pinned: true }),
  ).toEqual({ ok: false, code: -32010 });
  expect(await send(submit, input)).toMatchObject({
    ok: false,
    code: -32010,
    delivery: "not_sent",
  });
  expect(p.requests(receipt)).toHaveLength(0);
  expect(p.requests(submit)).toHaveLength(0);
});

test("postMessage throwing releases only the unsent operation and never tries a second route", async () => {
  const { host, attach, attempts } = setup();
  const p = await attach();
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  await send(open, address);
  const post = p.port1.postMessage.bind(p.port1);
  p.port1.postMessage = (data: Frame) => {
    if (data.method === submit) throw new Error("local failure");
    post(data);
  };
  expect(await send(submit, input)).toMatchObject({ ok: false, delivery: "not_sent" });
  expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
  expect(p.requests(receipt)).toHaveLength(1);
  expect(p.requests(submit)).toHaveLength(0);
});

test("changing Host clears the open scope and cannot adopt an unsettled operation", async () => {
  const { host, attach, install, attempts } = setup();
  const owner = install();
  const p = await attach({ [submit]: () => pause });
  await owner.ready();
  await owner.client.open(address.sessionId);
  const pending = owner.client.submitInput(input).catch((e) => e);
  await until(() => p.requests(submit).length === 1);
  host.disconnect("reconnecting");
  expect(await pending).toMatchObject({ delivery: "unknown" });
  const q = await attach({ initialize: () => ({ ...full(), hostId: "new" }) });
  expect((await owner.ready()).hostId).toBe("new");
  expect(owner.client.current).toBeUndefined();
  expect(
    await owner.client.getInputReceipt({ ...key, hostId: "new" }).catch((e) => e),
  ).toMatchObject({ code: -32010 });
  expect((await attempts.get(JSON.stringify([key.sessionId, key.inputId])))?.key).toEqual(key);
  expect(q.requests(receipt)).toHaveLength(0);
  expect(q.requests(submit)).toHaveLength(0);
});

test("directory and history replies must match the requested identity and range", async () => {
  const { host, attach } = setup();
  const p = await attach({
    [list]: () => ({ hostId, projectId: "other", directoryVersion: 1, sessions: [] }),
    [open]: () => ({ ...opened, session: { ...opened.session, sessionId: "other" } }),
    "session-v2/items/read": () => ({ data: [], missing: ["other"] }),
  });
  const { send } = capture(host);
  await send("initialize", { sessionVersions: [3] });
  expect(await send(open, address)).toEqual({ ok: false, code: -32603 });
  expect(await send(list, { hostId, projectId: "project" })).toEqual({ ok: false, code: -32603 });
  expect(
    await send("session-v2/items/read", {
      ...address,
      turnId: "t",
      itemIds: ["i"],
      range: { field: "text", offset: 0, length: 1 },
    }),
  ).toEqual({ ok: false, code: -32603 });
  expect(p.calls).toHaveLength(5);
});

test("disabled push, smaller pages and unrequested input capabilities override a broad method list", async () => {
  const { host, attach } = setup();
  const p = await attach({
    initialize: () => {
      const r = full();
      return {
        ...r,
        capabilities: { ...r.capabilities, push: false, maxTurnsPage: 1, maxItemsPage: 1 },
      };
    },
  });
  const { send } = capture(host);
  const h = await send("initialize", { sessionVersions: [3] });
  expect(h.ok).toBe(true);
  if (!h.ok) throw Error("missing hello");
  expect(h.result.capabilities.inputReceipts).toBeUndefined();
  expect(h.result.capabilities.ordinaryInput).toBeUndefined();
  expect(h.result.capabilities.methods).not.toContain(sub);
  expect(h.result.capabilities.methods).not.toContain(directory);
  expect(await send(sub, { ...address, since: 0, incarnation: "stream" })).toMatchObject({
    ok: false,
  });
  expect(await send(directory, { hostId })).toMatchObject({ ok: false });
  expect(await send(open, { ...address, initialTurnsPage: { limit: 2 } })).toMatchObject({
    ok: false,
  });
  expect(await send("session-v2/items/list", { ...address, limit: 2 })).toMatchObject({
    ok: false,
  });
  expect(await send("session-v2/turns/list", { ...address, limit: 2 })).toMatchObject({
    ok: false,
  });
  expect(p.calls).toHaveLength(2);
});

test("a restarted workbench verifies the two original ids and refuses a substituted operation before lookup", async () => {
  const first = setup();
  const { host } = first;
  const original = { ...key, operationId: "separate" };
  const p = await first.attach({
    [submit]: () => pause,
    [receipt]: () => ({ ...original, status: "missing" }),
  });
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  await send(open, address);
  const pending = send(submit, { ...input, ...original });
  await until(() => p.requests(submit).length === 1);
  expect(p.requests(submit)[0]?.params).toMatchObject(original);
  host.disconnect("unavailable");
  expect(await pending).toMatchObject({ ok: false, delivery: "unknown" });
  const second = setup(first.attempts);
  const q = await second.attach({
    initialize: () => sessionHostInitialize(3, hostId, { inputReceipts: true }),
    [receipt]: () => ({ ...original, status: "accepted", turnId: "t" }),
  });
  const owner = second.install();
  await owner.ready();
  expect(await owner.client.getInputReceipt(key).catch((e) => e)).toMatchObject({ code: -32010 });
  expect(q.requests(receipt)).toHaveLength(0);
  const result = await second.host.submitWorkInput(
    "native",
    { ...input.input, sessionId: key.sessionId, clientMessageId: key.inputId },
  );
  expect(result).toMatchObject({ receipt: { ...original, status: "accepted" } });
  expect(q.requests(receipt)[0]?.params).toMatchObject(original);
  expect(q.requests(receipt)[0]?.params.inputDigest).toHaveLength(64);
  expect(q.requests(submit)).toHaveLength(0);
});

const meta = "session-v2/sessions/updateMeta";
const detail = "session-v2/items/read";
const archived = { ...opened.session, archivedAt: 42 };
const rename = { ...address, operationId: "title", customTitle: "renamed" };

test.each(["first open", "archived open", "details", "verification", "subscription"])(
  "a retired %s cannot replace the input proof of a later view on this port",
  async (kind) => {
    const { install, attach } = setup();
    const owner = install();
    let opens = 0,
      watches = 0;
    const renamed = { ...opened.session, title: "renamed" };
    const p = await attach({
      [open]: () => {
        opens++;
        if (kind === "verification")
          return opens === 1 ? opened : opens === 2 ? pause : { ...opened, session: renamed };
        return kind.endsWith("open") && opens === 1 ? pause : opened;
      },
      [sub]: () =>
        ++watches === 1 && kind === "subscription"
          ? pause
          : { subscriptionId: "s" + watches, epoch: "e", watermark: 2 },
      [detail]: () => pause,
      [meta]: () => ({ session: renamed, directoryVersion: 2 }),
    });
    await owner.ready();
    const { client } = owner;
    const id = key.sessionId;
    const old = async () => {
      const view = await client.open(id);
      if (kind === "details") return view.readItems({ turnId: "turn", itemIds: ["item"] });
      if (kind === "verification") return client.updateMeta(rename);
    };
    const pending = old().catch((e) => e);
    const method = kind === "details" ? detail : kind === "subscription" ? sub : open;
    await until(() => p.requests(method).length === (kind === "verification" ? 2 : 1));
    const first = p.requests(method).at(-1)!;
    client.close(id);
    const current = await client.open(id);
    p.push("session-v2/synchronized", { subscriptionId: "s" + watches, n: 1, watermark: 2 });
    if (kind === "verification") await until(() => current.state.session?.title === "renamed");
    if (kind === "archived open") p.reply(first, { ...opened, session: archived });
    else p.fail(first, -32010);
    await pending;
    expect(client.current).toBe(current);
    expect(current.state.session?.archivedAt).toBeUndefined();
    if (kind === "details") expect(opens).toBe(1);
    expect((await client.submitInput(input)).receipt.status).toBe("accepted");
    expect(p.requests(submit)).toHaveLength(1);
  },
);

test.each(["denial", "notice"])(
  "a current %s wins over delayed successes from both generations",
  async (kind) => {
    const { install, attach, host } = setup();
    const owner = install();
    const p = await attach({ [open]: () => pause, [detail]: () => pause });
    await owner.ready();
    const { client } = owner;
    const old = client.open(key.sessionId).catch((e) => e);
    await until(() => p.requests(open).length === 1);
    client.close(key.sessionId);
    const next = client.open(key.sessionId);
    await until(() => p.requests(open).length === 2);
    p.reply(p.requests(open)[1]!, opened);
    const view = await next;
    const reads = ["one", "two"].map((itemId) =>
      view.readItems({ turnId: "turn", itemIds: [itemId] }).catch((e) => e),
    );
    await until(() => p.requests(detail).length === 2);
    if (kind === "denial") p.fail(p.requests(detail)[0]!, -32010);
    else p.push("session-v2/accessRevoked", { sessionId: key.sessionId });
    await until(() => !client.current);
    if (kind === "notice") p.reply(p.requests(detail)[0]!, { data: [], missing: ["one"] });
    p.reply(p.requests(detail)[1]!, { data: [], missing: ["two"] });
    p.reply(p.requests(open)[0]!, opened);
    await Promise.all([old, ...reads]);
    await expect(client.submitInput(input)).rejects.toThrow();
    await expect(
      host.submitWorkInput(
        "native",
        { ...input.input, sessionId: key.sessionId, clientMessageId: key.inputId },
      ),
    ).rejects.toThrow();
    expect(client.current).toBeUndefined();
    expect(p.requests(submit)).toHaveLength(0);
  },
);

test("only an opened project can resume from a confirmed directory restore; replayed receipts do not rewind it", async () => {
  const { install, attach } = setup();
  const owner = install();
  const p = await attach({
    [meta]: ({ operationId }) =>
      operationId === "restore"
        ? { session: opened.session, directoryVersion: 3 }
        : { session: archived, directoryVersion: 2 },
  });
  await owner.ready();
  const { client } = owner;
  const dir = await client.directory([scope.projectId], { includeArchived: true });
  const send = (id: string) =>
    client.submitInput({ ...input, operationId: id, inputId: id }).catch((e) => e);
  expect(await send("unopened")).toMatchObject({ delivery: "not_sent" });
  await client.open(key.sessionId);
  const change = (n: number, directoryVersion: number, session: object) =>
    p.push("session-v2/session/upserted", { subscriptionId: "dir1", n, directoryVersion, session });
  change(1, 2, archived);
  await until(() => client.current?.state.session?.archivedAt === 42);
  expect(await send("archived")).toMatchObject({ delivery: "not_sent" });
  client.close(key.sessionId);
  change(2, 3, opened.session);
  await until(() => dir.rows(scope.projectId)[0]?.archivedAt === undefined);
  const view = await client.open(key.sessionId);
  expect(p.requests(open)).toHaveLength(1);
  expect(p.requests(changes)).toHaveLength(1);
  const archive = { ...address, operationId: "archive", archived: true };
  const restore = { ...address, operationId: "restore", archived: false };
  await client.updateMeta(archive);
  change(3, 2, archived);
  await client.updateMeta(restore);
  expect(view.state.session?.archivedAt).toBeUndefined();
  expect(await send(key.inputId)).toMatchObject({ receipt: { status: "accepted" } });
  change(4, 4, archived);
  await until(() => view.state.session?.archivedAt === 42);
  await client.updateMeta(restore);
  expect(await send("stale")).toMatchObject({ delivery: "not_sent" });
  expect(p.requests(receipt)).toHaveLength(1);
  expect(p.requests(submit)).toHaveLength(1);
});

test.each([
  { parentSessionId: "parent" },
  { link: "observing" },
  { link: "occupied" },
  { archivedAt: 1 },
])("an ineligible open cannot grant a new input for %j", async (patch) => {
  const { host, attach } = setup();
  const p = await attach({
    [open]: () => ({ ...opened, session: { ...opened.session, ...patch } }),
  });
  const { send } = capture(host);
  await send("initialize", { ...hello, sessionVersions: [3] });
  expect(await send(open, address)).toMatchObject({ ok: true });
  expect(await send(submit, input)).toMatchObject({ ok: false, delivery: "not_sent" });
  expect(p.requests(receipt)).toHaveLength(0);
  expect(p.requests(submit)).toHaveLength(0);
});

test("a local submit exception clears both the optimistic entry and claim before an explicit edit", async () => {
  const { install, attach, attempts } = setup();
  const owner = install();
  const p = await attach();
  await owner.ready();
  const view = await owner.client.open(address.sessionId);
  const post = p.port1.postMessage.bind(p.port1);
  p.port1.postMessage = (m: Frame) => {
    if (m.method === submit) throw Error("local");
    post(m);
  };
  expect(await owner.client.submitInput(input).catch((e) => e)).toMatchObject({
    delivery: "not_sent",
  });
  expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
  expect(view.state.optimistic).toEqual([]);
  expect(p.requests(submit)).toHaveLength(0);
  p.port1.postMessage = post;
  expect(
    (await owner.client.submitInput({ ...input, input: { task: "edited" } })).receipt.status,
  ).toBe("accepted");
  expect(p.requests(submit)).toHaveLength(1);
  expect(p.requests(submit)[0]?.params.input).toEqual({ task: "edited" });
});

test.each(["receipt", "removal", "global receipt", "polling receipt"])(
  "a project page fences a late %s from before the open",
  async (kind) => {
    const { install, attach } = setup();
    const owner = install();
    const p = await attach({
      initialize: () =>
        kind === "polling receipt"
          ? sessionHostInitialize(
              3,
              hostId,
              hello,
              sessionHistoryReadMethods,
              { push: false },
              true,
            )
          : full(),
      [list]: () => ({
        hostId,
        projectId: scope.projectId,
        directoryVersion: 6,
        sessions: [opened.session],
      }),
      [meta]: () => ({ session: archived, directoryVersion: 4 }),
    });
    await owner.ready();
    const { client } = owner;
    const dir = await client.directory([scope.projectId], {
      includeArchived: true,
      global: kind === "global receipt",
    });
    const view = await client.open(key.sessionId);
    if (kind === "removal") {
      p.push("session-v2/session/removed", {
        ...address,
        subscriptionId: "dir1",
        n: 1,
        directoryVersion: 5,
      });
      p.push("session-v2/synchronized", { subscriptionId: "watch2", n: 1, watermark: 5 });
      await until(() => view.state.watermark === 5);
    } else await client.updateMeta({ ...address, operationId: "earlier", archived: true });
    expect(dir.rows(scope.projectId)).toHaveLength(1);
    expect(client.current).toBe(view);
    expect(view.state.session?.archivedAt).toBeUndefined();
    expect((await client.submitInput(input)).receipt.status).toBe("accepted");
    expect(p.requests(submit)).toHaveLength(1);
  },
);

test("a late positive watch acknowledgement releases just the retired subscription", async () => {
  const { install, attach } = setup();
  const owner = install();
  let started = false;
  const p = await attach({
    [sub]: () => (started ? { subscriptionId: "new", epoch: "live", watermark: 2 } : pause),
  });
  await owner.ready();
  const { client } = owner;
  const previous = client.open(key.sessionId).catch((e) => e);
  await until(() => p.requests(sub).length === 1);
  started = true;
  client.close(key.sessionId);
  const current = await client.open(key.sessionId);
  p.reply(p.requests(sub)[0]!, { subscriptionId: "old", epoch: "retired", watermark: 1 });
  await previous;
  const released = () =>
    p.requests("session-v2/sessions/unsubscribe").map((r) => r.params.subscriptionId);
  await until(() => released().length === 1);
  expect(released()).toEqual(["old"]);
  p.push("session-v2/session/unsubscribed", {
    sessionId: key.sessionId,
    subscriptionId: "old",
    n: 1,
    reason: "revoked",
  });
  expect((await client.submitInput(input)).receipt.status).toBe("accepted");
  expect(client.current).toBe(current);
  client.close(key.sessionId);
  await until(() => released().length === 2);
  expect(released()).toEqual(["old", "new"]);
});

test("a lost reply leaves one optimistic input until the replacement port confirms its two ids", async () => {
  const { install, attach, host, attempts } = setup();
  const owner = install();
  const distinct = { ...key, operationId: "different" };
  const p = await attach({
    [submit]: () => pause,
    [receipt]: () => ({ ...distinct, status: "missing" }),
  });
  await owner.ready();
  const { client } = owner;
  const view = await client.open(key.sessionId);
  const claim = JSON.stringify([key.sessionId, key.inputId]);
  const sent = client.submitInput({ ...input, ...distinct }).catch((e) => e);
  await until(() => p.requests(submit).length === 1);
  const saved = await attempts.get(claim);
  expect(saved?.key).toEqual(distinct);
  host.disconnect("reconnecting");
  expect(await sent).toMatchObject({ delivery: "unknown" });
  expect(view.state.optimistic.map((i) => i.status)).toEqual(["unknown"]);
  expect(await attempts.get(claim)).toEqual(saved);
  const q = await attach({
    [receipt]: () => ({ ...distinct, status: "accepted", turnId: "turn" }),
  });
  await owner.ready();
  expect(q.requests(receipt).map((r) => r.params)).toEqual([
    { ...distinct, inputDigest: saved!.digest },
  ]);
  expect(view.state.optimistic.map((i) => i.status)).toEqual(["accepted"]);
  expect(await attempts.get(claim)).toBeUndefined();
  expect(q.requests(submit)).toHaveLength(0);
});

test("an occupied work Session offers retry and fork without submitting the failed input", async () => {
  const { install, attach } = setup();
  const owner = install();
  const resolve = "session-v2/sessions/resolveWriter";
  let occupied = true;
  const p = await attach({
    [open]: () => occupied ? { ...opened, session: { ...opened.session, link: "occupied" } } : opened,
    [resolve]: ({ action }) => ({
      ...address,
      outcome: action === "fork" ? { kind: "forked", sessionId: "child" }
        : { kind: occupied ? "occupied" : "available" },
    }),
  });
  await owner.ready();
  const client = owner.client;
  await client.open(address.sessionId);
  const source = client.occupiedSession(address.sessionId)!;
  expect(source.sessionId).toBe(address.sessionId);
  expect((await client.resolveWriter(source, "retry")).kind).toBe("occupied");
  expect(await client.resolveWriter(source, "fork")).toEqual({ kind: "forked", sessionId: "child" });
  expect(client.occupiedSession(address.sessionId)).toBeDefined();
  occupied = false;
  expect((await client.resolveWriter(source, "retry")).kind).toBe("available");
  expect(client.occupiedSession(address.sessionId)).toBeUndefined();
  expect(p.requests(resolve)).toHaveLength(3);
  expect(p.requests(submit)).toHaveLength(0);
  expect((await client.submitInput(input)).receipt.status).toBe("accepted");
});

test("an open desktop port unlocks on the phone's successful writer check", async () => {
  const { install, attach } = setup();
  const owner = install();
  const p = await attach({
    [open]: () => ({ ...opened, session: { ...opened.session, link: "occupied" } }),
    [sub]: () => ({ subscriptionId: "live", watermark: 1, epoch: "epoch" }),
  });
  await owner.ready();
  const { client } = owner;
  const view = await client.open(key.sessionId);
  expect(client.occupiedSession(key.sessionId)).toBeDefined();
  expect(await client.submitInput(input).catch(e => e)).toMatchObject({ delivery: "not_sent" });
  p.push("session-v2/session/status", {
    subscriptionId: "live", n: 1,
    status: { sessionId: key.sessionId, runState: "idle", pending: opened.pending },
  }, "epoch");
  await until(() => view.state.status?.runState === "idle");
  expect(client.occupiedSession(key.sessionId)).toBeUndefined();
  expect((await client.submitInput(input)).receipt.status).toBe("accepted");
  expect(p.requests(submit)).toHaveLength(1);
});

test.each(["occupied", "observing"])(
  "a live %s restriction is effective even when status arrives before the watch ACK",
  async (link) => {
    const { install, attach } = setup();
    const owner = install();
    const status = (link: string, n: number) => ({
      subscriptionId: "early",
      n,
      status: { sessionId: key.sessionId, runState: "idle", pending: opened.pending, link },
    });
    const p = await attach({
      [sub]: () => {
        p.push("session-v2/session/status", status(link, 1), "epoch");
        return { subscriptionId: "early", watermark: 1, epoch: "epoch" };
      },
    });
    await owner.ready();
    const { client } = owner;
    const view = await client.open(key.sessionId);
    expect(view.state.status?.link).toBe(link);
    expect(await client.submitInput(input).catch((e) => e)).toMatchObject({ delivery: "not_sent" });
    expect(p.requests(receipt)).toHaveLength(0);
    expect(p.requests(submit)).toHaveLength(0);
    p.push("session-v2/session/status", status("controlled", 2), "epoch");
    await until(() => view.state.status?.link === "controlled");
    expect((await client.submitInput(input)).receipt.status).toBe("accepted");
    expect(p.requests(submit)).toHaveLength(1);
  },
);

test("workbench creates once, then opens before the next input and after a port change", async () => {
  const { host, install, attach } = setup();
  const root = install();
  const handlers: Record<string, Handler> = {
    [open]: ({ sessionId }) => ({ ...opened, session: { ...opened.session, sessionId } }),
    [receipt]: ({ inputDigest: _, ...params }) => ({ ...params, status: "missing" }),
    [submit]: ({ channel: _, input: _body, ...params }) => ({
      receipt: { ...params, status: "accepted", turnId: "t" },
    }),
  };
  const p = await attach(handlers);
  await root.ready();
  const history = install();
  history.dispose();
  const id = host.sessionV3.createDraftId("project");
  const run = (clientMessageId: string, projectId = "project") =>
    host.submitWorkInput(
      "native",
      { sessionId: id, clientMessageId, task: "text", projectId },
    );
  await run("first");
  expect(p.requests(open)).toHaveLength(0);
  expect(await run("next")).toMatchObject({ ok: true, accepted: true, turnId: "t" });
  expect(await run("foreign", "other").catch((e) => e)).toBeInstanceOf(Error);
  expect(p.requests(submit)).toHaveLength(2);
  expect(p.requests(receipt)[1]?.params).toMatchObject({
    inputId: "next",
    operationId: "next",
    sessionId: id,
  });
  await root.client.open(id);
  const detail = install();
  const reader = detail.client.inspect(id, "project");
  const active = root.client.current;
  await reader.view.refresh();
  reader.close();
  detail.dispose();
  expect(root.client.current).toBe(active);
  expect(p.requests(sub)).toHaveLength(1);
  const q = await attach(handlers);
  await root.ready();
  await run("again");
  expect(q.requests(open).length).toBeGreaterThan(0);
  expect(q.requests(submit)).toHaveLength(1);
  expect(p.requests("session-v2/sessions/prepareDraft")).toHaveLength(1);
  for (const wire of [p, q]) {
    expect(wire.requests("initialize").filter((r) => r.params.sessionVersions)).toHaveLength(1);
  }
});

const prepareDraft = "session-v2/sessions/prepareDraft";
const openQuick = "session-v2/sessions/openQuickChat";
const discardDraft = "session-v2/sessions/discardDraft";
function draftHandlers(proof: string): Record<string, Handler> {
  return {
    "session-v2/sessions/inputCapabilities": () => ({ hostId, drafts: true, goals: true, quickChat: true }),
    [prepareDraft]: ({ hostId, projectId, sessionId }) => ({ hostId, projectId, sessionId, draftId: proof }),
    [openQuick]: ({ hostId, projectId, sessionId }) => ({
      kind: "open", hostId, projectId, sessionId, childSessionId: "qchat-private",
      ref: "original", viewId: "view-" + proof,
    }),
    [discardDraft]: () => ({ discarded: true }),
    "session-v2/sessions/closeQuickChat": () => ({ closed: true }),
    [open]: ({ sessionId }) => ({ ...opened, session: { ...opened.session, sessionId } }),
    [receipt]: ({ inputDigest: _, ...lookup }) => ({ ...lookup, status: "missing" }),
    [submit]: ({ input: _, channel: _channel, ...lookup }) => ({
      receipt: { ...lookup, status: "accepted", turnId: "accepted" },
    }),
  };
}

test("same document reconnect renews the draft grant and reattaches the original Quick Chat", async () => {
  const { host, attach, install } = setup();
  const owner = install();
  const first = await attach(draftHandlers("original-proof"));
  await owner.ready();
  const projectId = scope.projectId;
  const sessionId = host.sessionV3.createDraftId(projectId);
  const draft = { hostId, projectId, sessionId };
  let model = "one";
  const view = await owner.client.openQuickChat({
    projectId, sessionId, draftSettings: () => ({ model, permission: "plan" }),
  });
  if (view.kind !== "open") throw Error("expected a view");
  await view.watch();
  host.disconnect("reconnecting");
  model = "two";
  const next = await attach(draftHandlers("reissued"));
  await owner.ready();
  expect(view.connected()).toBe(true);
  expect(next.requests(prepareDraft).map((r) => r.params)).toEqual([
    draft, { ...draft, draftId: "reissued", settings: { model, permission: "plan" } },
  ]);
  expect(next.requests(openQuick).map((r) => r.params)).toEqual([
    { ...draft, draftId: "reissued", ref: "original" },
  ]);
  expect((await view.submit({ inputId: "q", operationId: "q", text: "private" })).receipt.status)
    .toBe("accepted");
  expect(await host.submitWorkInput("native", {
    sessionId, projectId, clientMessageId: "first", task: "main",
  })).toMatchObject({ accepted: true });
  expect(next.requests(submit).map((r) => r.params.sessionId)).toEqual(["qchat-private", sessionId]);
  expect(next.requests(submit)[1]?.params.input).toMatchObject({ target: { draftId: "reissued" } });
  expect(first.requests(submit)).toEqual([]);
  await view.close();
  expect(next.requests("session-v2/sessions/closeQuickChat")[0]?.params.viewId).toBe("view-reissued");
});

test("reconnecting before preparation retains only a local draft on the same Host", async () => {
  for (const changed of [false, true]) {
    const { host, attach, install } = setup();
    const owner = install();
    await attach();
    await owner.ready();
    const sessionId = host.sessionV3.createDraftId(scope.projectId);
    host.disconnect("reconnecting");
    const next = await attach({
      ...draftHandlers("next"),
      initialize: () => ({ ...full(), hostId: changed ? "elsewhere" : hostId }),
    });
    await owner.ready();
    const attempt = host.submitWorkInput("native", {
      sessionId, projectId: scope.projectId, task: "first", clientMessageId: "first",
    });
    if (changed) await expect(attempt).rejects.toThrow();
    else expect(await attempt).toMatchObject({ accepted: true });
    expect(next.requests(prepareDraft)).toHaveLength(changed ? 0 : 1);
    expect(next.requests(submit)).toHaveLength(changed ? 0 : 1);
  }
});

test("explicit revocation removes the draft address before a later reconnect", async () => {
  const { host, attach, install } = setup();
  const owner = install();
  const old = await attach(draftHandlers("old"));
  await owner.ready();
  const sessionId = host.sessionV3.createDraftId(scope.projectId);
  const view = await owner.client.openQuickChat({ sessionId, projectId: scope.projectId });
  if (view.kind !== "open") throw Error("missing view");
  old.push("session-v2/accessRevoked", { sessionId });
  await until(() => !view.connected());
  const next = await attach(draftHandlers("new"));
  await owner.ready();
  await expect(host.sessionV3.discardDraft(sessionId)).rejects.toThrow();
  expect(next.requests(prepareDraft)).toHaveLength(0);
  expect(next.requests(openQuick)).toHaveLength(0);
});

test("a list answered after a refusal leaves out that Session alone, a later one gives it back", async () => {
  const { attach, install } = setup();
  const owner = install();
  const other = { ...opened.session, sessionId: "other" };
  let sessions = [opened.session, other];
  const p = await attach({
    [list]: () => pause,
    [open]: ({ sessionId }) => ({ ...opened, session: { ...opened.session, sessionId } }),
  });
  await owner.ready();
  const { client } = owner;
  const view = client.createDirectory([scope.projectId]);
  const answer = async (n: number) => {
    const read = view.refresh();
    await until(() => p.requests(list).length === n);
    return { read, reply: () => p.reply(p.requests(list)[n - 1]!, {
      hostId, projectId: scope.projectId, directoryVersion: n, sessions,
    }) };
  };
  const first = await answer(1);
  p.push("session-v2/accessRevoked", { sessionId: address.sessionId });
  await until(() => client.isRevoked(address.sessionId));
  first.reply();
  await first.read;
  const rows = () => view.rows(scope.projectId).map((r) => r.sessionId).sort();
  expect(rows()).toEqual(["other"]);
  await expect(client.open(address.sessionId)).rejects.toThrow();
  expect((await client.open("other")).state.session?.sessionId).toBe("other");
  const second = await answer(2);
  second.reply();
  await second.read;
  expect(rows()).toEqual(["other", address.sessionId]);
  const back = await client.open(address.sessionId);
  expect(back.state.session?.sessionId).toBe(address.sessionId);
  sessions = [other];
  const third = await answer(3);
  third.reply();
  await third.read;
  expect(rows()).toEqual(["other"]);
});

test("a refused Quick Chat opens again with the parent a later list names", async () => {
  const { attach, install } = setup();
  const owner = install();
  const p = await attach(draftHandlers("chat"));
  await owner.ready();
  const { client } = owner;
  const view = await client.directory([scope.projectId]);
  const parent = { sessionId: address.sessionId, projectId: scope.projectId };
  await client.open(parent.sessionId);
  const chat = await client.openQuickChat(parent);
  if (chat.kind !== "open") throw Error("missing view");
  await chat.watch();
  p.push("session-v2/accessRevoked", { sessionId: "qchat-private" });
  p.push("session-v2/accessRevoked", { sessionId: parent.sessionId });
  await until(() => !chat.connected() && client.isRevoked(parent.sessionId));
  await expect(client.openQuickChat(parent)).rejects.toThrow();
  await view.refresh();
  await client.open(parent.sessionId);
  const again = await client.openQuickChat(parent);
  if (again.kind !== "open") throw Error("missing view");
  expect((await again.watch()).state.session?.sessionId).toBe("qchat-private");
  expect((await again.submit({ inputId: "q", operationId: "q", text: "sample" })).receipt.status)
    .toBe("accepted");
});

test("discard after reconnect obtains a fresh proof even before the next send", async () => {
  const { host, attach, install } = setup();
  const owner = install();
  await attach(draftHandlers("old"));
  await owner.ready();
  const sessionId = host.sessionV3.createDraftId(scope.projectId);
  await owner.client.openQuickChat({ projectId: scope.projectId, sessionId });
  host.disconnect("reconnecting");
  const next = await attach({
    ...draftHandlers("fresh"),
    "session-v2/sessions/inputCapabilities": () => ({ hostId, drafts: true, goals: true, quickChat: false }),
  });
  await owner.ready();
  await host.sessionV3.discardDraft(sessionId);
  expect(next.requests(discardDraft)[0]?.params).toEqual({ ...scope, sessionId, draftId: "fresh" });
});

test("an in-flight first send keeps its receipt when discard is refused", async () => {
  const { host, attach, install } = setup();
  const owner = install();
  const wire = await attach({ ...draftHandlers("first"), [submit]: () => pause, [discardDraft]: () => pause });
  await owner.ready();
  const sessionId = host.sessionV3.createDraftId(scope.projectId);
  const sent = host.submitWorkInput("native", {
    sessionId, projectId: scope.projectId, task: "first", clientMessageId: "first",
  });
  await until(() => wire.requests(submit).length === 1);
  const discarded = host.sessionV3.discardDraft(sessionId).catch((e) => e);
  await until(() => wire.requests(discardDraft).length === 1);
  wire.fail(wire.requests(discardDraft)[0]!, -32010);
  expect(await discarded).toBeInstanceOf(Error);
  wire.reply(wire.requests(submit)[0]!, {
    receipt: { ...scope, sessionId, inputId: "first", operationId: "first", status: "accepted", turnId: "t" },
  });
  expect(await sent).toMatchObject({ accepted: true, turnId: "t" });
  expect(wire.requests(submit)).toHaveLength(1);
  await owner.client.open(sessionId);
});

test("a settings refusal overtaken by registration does not revoke the main Session", async () => {
  const { host, attach, install } = setup();
  const owner = install();
  const handlers = draftHandlers("proof");
  let registering = false;
  const wire = await attach({
    ...handlers,
    [prepareDraft]: (p, r) => registering && p.settings ? pause : handlers[prepareDraft]!(p, r),
  });
  await owner.ready();
  const projectId = scope.projectId;
  const sessionId = host.sessionV3.createDraftId(projectId);
  const view = await owner.client.openQuickChat({
    sessionId, projectId, draftSettings: () => ({ model: "chosen" }),
  });
  if (view.kind !== "open") throw Error("missing Quick Chat");
  registering = true;
  const question = view.submit({ text: "question", inputId: "q", operationId: "q" }).catch((e) => e);
  await until(() => wire.requests(prepareDraft).length === 3);
  await owner.client.open(sessionId);
  wire.fail(wire.requests(prepareDraft)[2]!, -32010);
  expect(await question).toMatchObject({ delivery: "not_sent" });
  expect(wire.requests(submit)).toHaveLength(0);
  expect(await host.submitWorkInput("native", {
    sessionId, projectId, task: "continue", clientMessageId: "next",
  })).toMatchObject({ accepted: true });
  expect(wire.requests(submit)).toHaveLength(1);
  await view.close();
});

test("lost first reply survives reconnect with its original draft digest and no second creation", async () => {
  const { host, install, attach, attempts } = setup();
  const root = install();
  const p = await attach({
    [receipt]: ({ inputDigest: _, ...lookup }) => ({ ...lookup, status: "missing" }),
    [submit]: () => pause,
  });
  await root.ready();
  const sessionId = host.sessionV3.createDraftId("project");
  const run = () => host.submitWorkInput("native", {
    sessionId, projectId: "project", task: "first", clientMessageId: "input", cwd: "/not-authority",
    model: "model", permissionMode: "default", profileChoice: { kind: "none" },
  }).catch((e) => e);
  const pending = run();
  await until(() => p.requests(submit).length === 1);
  host.disconnect("reconnecting");
  expect(await pending).toMatchObject({ delivery: "unknown" });
  const slot = JSON.stringify([sessionId, "input"]);
  const original = await attempts.get(slot);
  expect(original?.draftId).toBe("host-draft");
  expect(p.requests(submit)[0]?.params.input).not.toHaveProperty("cwd");
  const q = await attach({
    [receipt]: ({ inputDigest: _, ...lookup }) => ({ ...lookup, status: "accepted", turnId: "turn" }),
  });
  await root.ready();
  expect(await run()).toMatchObject({ accepted: true, turnId: "turn" });
  expect(q.requests(receipt).map((r) => r.params)).toEqual([
    { ...original!.key, inputDigest: original!.digest },
  ]);
  for (const method of [open, submit, "session-v2/sessions/prepareDraft"])
    expect(q.requests(method)).toHaveLength(0);
  expect(await attempts.get(slot)).toBeUndefined();
});

test("old Hosts never receive a draft through a fallback command", async () => {
  const { host, install, attach } = setup();
  const root = install();
  const method = "session-v2/sessions/inputCapabilities";
  const p = await attach({ [method]: (_params, req) => { p.fail(req, -32601); return pause; } });
  await root.ready();
  const sessionId = host.sessionV3.createDraftId("project");
  for (const clientMessageId of ["one", "two"])
    expect(await host.submitWorkInput("native", { sessionId, projectId: "project", clientMessageId,
      task: "first" }).catch((e) => e)).toMatchObject({
        cause: { message: "Host upgrade required for Session drafts" },
      });
  expect(p.requests(method)).toHaveLength(1);
  expect(p.requests(submit)).toHaveLength(0);
  // Capability negotiation failed before the Host ever saw the local draft.
  await host.sessionV3.discardDraft(sessionId);
  expect(p.requests(discardDraft)).toHaveLength(0);
});

test("external first input pins startup to a draft without a separate start or open", async () => {
  const { host, install, attach } = setup();
  const root = install();
  const p = await attach({
    [receipt]: ({ inputDigest: _, ...key }) => ({ ...key, status: "missing" }),
    [submit]: ({ input: _, channel: __, ...key }) => ({ receipt: { ...key, status: "accepted", turnId: "t" } }),
  });
  await root.ready();
  const sessionId = host.sessionV3.createDraftId("project");
  const startup = { modelKey: "codex/test", sessionBrief: "brief", profileChoice: { kind: "none" } };
  expect(await host.submitWorkInput("external", {
    sessionId, projectId: "project", clientMessageId: "first", text: "first", startup,
  })).toMatchObject({ accepted: true });
  expect(p.requests(open)).toHaveLength(0);
  expect(p.requests("external/start")).toHaveLength(0);
  expect(p.requests(submit)[0].params.input).toEqual({
    text: "first", target: { kind: "draft", draftId: "host-draft" }, startup,
  });
});

test("workbench external start must register before send, including follow-ups", async () => {
  const { host, install, attach } = setup();
  const root = install();
  let registered = false;
  const p = await attach({
    "external/start": () => {
      registered = true;
      return { submissionTarget: "target" };
    },
    [open]: ({ sessionId }, req) => {
      if (registered)
        return {
          ...opened,
          session: {
            ...opened.session,
            sessionId,
            source: { runtime: "codex", origin: "desktop" },
          },
        };
      p.fail(req, -32012);
      return pause;
    },
    [receipt]: ({ inputDigest: _, ...params }) => ({ ...params, status: "missing" }),
    [submit]: ({ channel: _, input: _body, ...params }) => ({
      receipt: { ...params, status: "accepted", turnId: "turn" },
    }),
  });
  await root.ready();
  const id = host.sessionV3.createDraftId("project");
  const send = (clientMessageId: string) =>
    host.submitWorkInput(
      "external",
      {
        sessionId: id,
        clientMessageId,
        projectId: "project",
        text: "sample",
        submissionTarget: "target",
      },
    );
  expect(await send("absent").catch((e) => e)).toBeInstanceOf(Error);
  await host.externalRuntime("external/start", { sessionId: id }, async () => {
    throw Error("legacy");
  });
  expect(p.requests("external/start")).toHaveLength(1);
  await send("first");
  await send("second");
  expect(p.requests(submit).map((r) => r.params.channel)).toEqual(["external", "external"]);
  expect(p.requests(open).length).toBeGreaterThanOrEqual(2);
});

test("workbench does not reuse a stale writable open, changed project draft, or disconnected draft", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  let row: object = {};
  const p = await attach({ [open]: () => ({ ...opened, session: { ...opened.session, ...row } }) });
  await owner.ready();
  const run = (sessionId: string) =>
    host.submitWorkInput(
      "native",
      { sessionId, projectId: "project", clientMessageId: key.inputId, task: "test" },
    );
  for (const target of [
    { archivedAt: 2 },
    { link: "observing" },
    { link: "occupied" },
    { projectId: "other" },
    { hostId: "other" },
  ]) {
    row = {};
    await owner.client.open(address.sessionId);
    row = target;
    expect(await run(key.sessionId).catch((e) => e)).toBeInstanceOf(Error);
  }
  expect(await run(host.sessionV3.createDraftId("other")).catch((e) => e)).toBeInstanceOf(Error);
  const retired = host.sessionV3.createDraftId("project");
  host.disconnect("reconnecting");
  expect(await run(retired).catch((e) => e)).toBeInstanceOf(Error);
  const q = await attach({}, 2);
  await owner.ready();
  expect(await run(retired).catch((e) => e)).toBeInstanceOf(Error);
  expect(q.requests(prepareDraft)).toHaveLength(0);
  for (const wire of [p, q]) expect(wire.requests(submit)).toHaveLength(0);
});

test("late workbench opens cannot route a turn across a new port or Host", async () => {
  const { host, install, attach } = setup();
  const root = install();
  const p = await attach({ [open]: () => pause });
  await root.ready();
  const run = () =>
    host
      .submitWorkInput(
        "native",
        {
          sessionId: key.sessionId,
          projectId: key.projectId,
          clientMessageId: key.inputId,
          task: "test",
        },
      )
      .catch((e) => e);
  const waiting = run();
  await until(() => p.requests(open).length === 1);
  const other = "second-host";
  const q = await attach({
    initialize: () =>
      sessionHostInitialize(3, other, hello, sessionHistoryReadMethods, { push: true }, true),
    [open]: () => ({ ...opened, session: { ...opened.session, hostId: other } }),
  });
  await root.ready();
  p.reply(p.requests(open)[0]!, opened);
  expect(await waiting).toBeInstanceOf(Error);
  expect(await run()).toBeInstanceOf(Error);
  for (const wire of [p, q]) {
    expect(wire.requests(receipt)).toHaveLength(0);
    expect(wire.requests(submit)).toHaveLength(0);
  }
});

test("workbench preserves an unknown delivery until an explicit retry confirms the original input", async () => {
  const { host, install, attach, attempts } = setup();
  const owner = install();
  const p = await attach({ [submit]: () => pause });
  await owner.ready();
  const run = () =>
    host
      .submitWorkInput(
        "native",
        {
          sessionId: key.sessionId,
          projectId: key.projectId,
          clientMessageId: key.inputId,
          task: "sample",
        },
      )
      .catch((e) => e);
  const pending = run();
  await until(() => p.requests(submit).length === 1);
  host.disconnect("reconnecting");
  expect(await pending).toMatchObject({ delivery: "unknown" });
  const slot = JSON.stringify([key.sessionId, key.inputId]);
  const original = await attempts.get(slot);
  expect(original?.key).toEqual(key);
  const accepted = { ...key, status: "accepted", turnId: "turn" };
  const q = await attach({ [receipt]: () => accepted });
  await owner.ready();
  expect(q.requests(submit)).toHaveLength(0);
  expect(q.requests(receipt)).toHaveLength(0);
  expect(await run()).toMatchObject({ receipt: accepted });
  expect(q.requests(receipt).map((r) => r.params)).toEqual([
    { ...key, inputDigest: original!.digest },
  ]);
  expect(q.requests(submit)).toHaveLength(0);
  expect(await attempts.get(slot)).toBeUndefined();
});

test("revocation invalidates its draft, and releasing the last owner never renegotiates a port", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  const p = await attach();
  await owner.ready();
  const id = host.sessionV3.createDraftId();
  p.push("session-v2/accessRevoked", { sessionId: id });
  await until(() => owner.client.isRevoked(id));
  const failed = await host
    .submitWorkInput(
      "native",
      { sessionId: id, task: "sample", clientMessageId: "a" },
    )
    .catch((e) => e);
  expect(failed).toBeInstanceOf(Error);
  expect(p.requests(submit)).toHaveLength(0);
  owner.dispose();
  const q = await attach();
  const next = install();
  await next.ready();
  next.dispose();
  expect(
    await install()
      .ready()
      .catch((e) => e),
  ).toBeInstanceOf(Error);
  expect(q.requests("initialize").filter((r) => r.params.sessionVersions)).toHaveLength(1);
});

test("a replacement advertising v2 cannot inherit a workbench draft or accept its input", async () => {
  const { host, install, attach } = setup();
  const owner = install();
  await attach();
  await owner.ready();
  const sessionId = host.sessionV3.createDraftId();
  const p = await attach({ initialize: () => ({ ...full(), sessionVersion: 2 }) });
  expect(await owner.ready().catch((e) => e)).toBeInstanceOf(Error);
  expect(() => host.sessionV3.createDraftId()).toThrow();
  const send = () =>
    host
      .submitWorkInput(
        "native",
        { sessionId, task: "sample", clientMessageId: key.inputId },
      )
      .catch((e) => e);
  expect(await send()).toBeInstanceOf(Error);
  expect(p.calls.map((r) => r.params.sessionVersions)).toEqual([undefined, [4, 3]]);
  const q = await attach();
  await owner.ready();
  expect(await send()).toBeInstanceOf(Error);
  expect(q.requests(submit)).toHaveLength(0);
});

test.each(["native", "external"] as const)(
  "workbench preflight preserves confirmed non-delivery across the %s context bridge",
  async (channel) => {
    const { host, install, attach, attempts } = setup();
    const root = install();
    const p = await attach({ [receipt]: () => pause });
    await root.ready();
    const body = channel === "native" ? { task: "sample" } : { text: "sample" };
    const pending = host
      .submitWorkInput(
        channel,
        {
          ...body,
          sessionId: key.sessionId,
          projectId: key.projectId,
          clientMessageId: key.inputId,
        },
      )
      .catch((e) => e);
    await until(() => p.requests(receipt).length === 1);
    p.fail(p.requests(receipt)[0]!, -32012);
    const error = await pending;
    expect(p.requests(submit)).toHaveLength(0);
    expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
    expect(readRunDelivery(new Error(error.message), key.inputId)).toBe("not_sent");
  },
);
const changedWorkInputs: Record<string, object> = {
  task: { task: "different" },
  attachments: { attachments: [{ name: "other" }] },
  model: { model: "other" },
  permission: { permissionMode: "acceptEdits" },
  effort: { effort: "high" },
  goal: { action: { kind: "startGoal", objective: "do more", expected: null } },
};
test.each([
  "same window", "reload", "Host restart", "accepted", "unknown", "retired port",
  "old digest", "old handoff digest", "paged history", "accepted after paging", ...Object.keys(changedWorkInputs),
])(
  "workbench claimed queue retry only posts an unchanged missing input once (%s)", async scenario => {
    let page = setup();
    let owner = page.install();
    const attempts = page.attempts;
    const slot = JSON.stringify([key.sessionId, key.inputId]);
    const draft = { id: "draft", inputId: key.inputId, text: "sample", mine: true, createdAt: 1 };
    const queue = "session-v2/sessions/queue";
    let version = 0;
    let proof = "missing";
    let posts = 0;
    const routes: Record<string, Handler> = {
      [queue]: ({ action }) => {
        const claim = (action as { kind: string }).kind === "claim";
        return { ...address, generation: "g", version: ++version, paused: false,
          ...(claim && { token: "held" }), items: [{ ...draft, status: claim ? "unconfirmed" : "queued" }] };
      },
      [receipt]: () => ({ ...key, status: proof, ...(proof === "accepted" && { turnId: "late" }) }),
      [submit]: () => ({ receipt: ++posts === 1 ? { ...key, status: "unknown" } :
        { ...key, status: "accepted", turnId: "retry" } }),
    };
    await page.attach(routes);
    await owner.ready();
    const self = { sessionId: key.sessionId, title: "Current", workspaceRoot: "/workspace" };
    const peer = { ...self, sessionId: "peer", title: "Peer" };
    let sessionMessageTargets = [self, peer];
    const external = ["paged history", "accepted after paging", "old handoff digest"].includes(scenario);
    const handoff = { model: "claude-code/sonnet", initialContext: "recent" };
    const run = (extra = {}) => page.host.submitWorkInput("work", {
      ...(external ? handoff : { sessionMessageTargets }),
      sessionId: key.sessionId, clientMessageId: key.inputId, task: draft.text, projectId: scope.projectId, ...extra,
    });
    const stage = () => owner.client.stageInput({ ...key, channel: "work", input: { text: draft.text } });
    const first = stage();
    first.posted();
    expect(await run().catch(e => e)).toBeInstanceOf(Error);
    expect(posts).toBe(1);
    first.unknown();
    expect((await owner.client.getInputReceipt(key)).status).toBe("missing");
    const original = await attempts.get(slot);
    expect(original?.key).toEqual(key);
    if (scenario === "old digest" || scenario === "old handoff digest") {
      // The old writer included the generated field. Preserve that exact
      // fingerprint on upgrade, even after the current view has changed.
      const fields = external
        ? { initialContext: handoff.initialContext, model: handoff.model, projectId: scope.projectId, task: draft.text }
        : { projectId: scope.projectId, sessionMessageTargets, task: draft.text };
      const old = JSON.stringify(["work", fields]);
      await attempts.forget(slot, original!);
      await attempts.claim(slot, { key, digest: createHash("sha256").update(old).digest("hex") });
    }
    handoff.initialContext = "earlier and recent";
    sessionMessageTargets = scenario === "same window" ? [peer, self]
      : scenario === "reload" ? [self, { ...peer, title: "Renamed" }]
      : [{ ...peer, sessionId: "added" }, self, peer];
    if (scenario === "reload" || scenario === "Host restart") {
      page.host.disconnect("reconnecting");
      if (scenario === "reload") {
        owner.dispose();
        page = setup(attempts);
        owner = page.install();
      }
      await page.attach(routes);
      await owner.ready();
    }
    const fence = { generation: "g", id: draft.id, expected: version };
    await owner.client.queue(address.sessionId, { kind: "retry", ...fence });
    expect(await run().catch(e => e)).toBeInstanceOf(Error);
    expect(posts).toBe(1);
    if (scenario === "same window") expect(stage).toThrow();
    await owner.client.queue(address.sessionId, { kind: "claim", mode: "send", ...fence, expected: version });
    if (scenario === "retired port") {
      page.host.disconnect("reconnecting");
      await page.attach(routes);
      await owner.ready();
      expect(await run().catch(e => e)).toBeInstanceOf(Error);
    } else {
      const next = stage();
      next.posted();
      if (scenario === "accepted" || scenario === "accepted after paging") proof = "accepted";
      if (scenario === "unknown") proof = "unknown";
      if (scenario.endsWith("digest") || Object.hasOwn(changedWorkInputs, scenario)) {
        const changes = changedWorkInputs[scenario];
        expect(await run(changes).catch(e => e)).toMatchObject({
          message: scenario === "task" ? "Input identity conflict" : "Input operation conflicts with a previous submission",
        });
        expect(await attempts.get(slot)).toBeDefined();
      } else if (proof === "unknown") {
        expect(await run().catch(e => e)).toBeInstanceOf(Error);
        proof = "missing";
        expect(await run().catch(e => e)).toBeInstanceOf(Error);
      } else {
        expect(await run()).toMatchObject({ accepted: true, turnId: proof === "accepted" ? "late" : "retry" });
        expect(await attempts.get(slot)).toBeUndefined();
      }
    }
    expect(posts).toBe(["same window", "reload", "Host restart", "paged history"].includes(scenario) ? 2 : 1);
  },
);

test("a notice about restored Sessions reaches the window whose port is ready", async () => {
  const { host, attach } = setup();
  const { events } = capture(host);
  const p = await attach();
  const progress: SessionsRestored = {
    restored: 2,
    refused: [{ sessionId: "session", reason: "moved" }],
    legacy: 0,
    replaced: true,
    first: true,
    more: false,
  };
  p.push("host/sessionsRestored", progress);
  await until(() => events.some((event) => event.type === "restored"));
  expect(events.at(-1)).toEqual({ type: "restored", progress });
});
