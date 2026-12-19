import { afterEach, expect, test } from "bun:test";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
} from "@cjhyy/code-shell-core/session-v2";
import {
  desktopSessionAttachmentBytes,
  desktopSessionAttachmentMethod,
  type DesktopSessionEvent,
} from "../shared/session-transport.js";
import { DesktopHostErrors } from "../shared/desktop-host-protocol.js";
import { DesktopHostClient } from "./desktop-host-client.js";
import { memorySessionInputAttempts } from "./session-input-attempts.js";
import { sessionAttachmentSaveBridge } from "./session-attachment-save.js";
import { installDesktopSessions, readWorkbenchAttachment } from "../renderer/session-connection.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});
const hostId = "host";
const attachmentId = "att_0123456789abcdef_01234567-89ab-cdef-0123-456789abcdef";
const address = { hostId, sessionId: "s-a", turnId: "t", itemId: "i", attachmentId };
const ok = { status: "ok", name: "同名.png", mime: "image/png", bytes: new Uint8Array([1, 2, 3]) };
type Frame = { id?: number; method: string; params: Record<string, unknown> };
const pause = Symbol();

async function setup(options: { advertise?: boolean; read?: (req: Frame) => unknown } = {}) {
  const host = new DesktopHostClient(2500, undefined, memorySessionInputAttempts());
  cleanup.push(() => host.disconnect("unavailable"));
  const { port1, port2 } = new MessageChannel();
  cleanup.push(() => port2.close());
  const calls: Frame[] = [];
  const reply = (req: Frame, result: unknown) =>
    port2.postMessage({ jsonrpc: "2.0", id: req.id, result });
  const fail = (req: Frame, code: number) =>
    port2.postMessage({ jsonrpc: "2.0", id: req.id, error: { code, message: "private" } });
  port2.onmessage = ({ data: req }: MessageEvent<Frame>) => {
    calls.push(req);
    if (req.id === undefined) return;
    if (req.method === "initialize")
      return reply(
        req,
        req.params.protocolVersions
          ? {
              protocolVersion: "2.0",
              host: { kind: "electron", version: "test" },
              methods: [
                "links/listLocalProviders",
                ...(options.advertise === false ? [] : [desktopSessionAttachmentMethod]),
              ],
            }
          : sessionHostInitialize(3, hostId, req.params, sessionHistoryReadMethods),
      );
    if (req.method === desktopSessionAttachmentMethod) {
      const result = (options.read ?? (() => ok))(req);
      if (result !== pause) reply(req, result);
      return;
    }
    reply(req, {});
  };
  await host.attach(port1, 1);
  const events: DesktopSessionEvent[] = [];
  const off = host.sessionV3.listen((event) => events.push(event));
  cleanup.push(off);
  const ready = events.find((e) => e.type === "ready") as Extract<
    DesktopSessionEvent,
    { type: "ready" }
  >;
  await ready.request("initialize", { sessionVersions: [3] });
  const reads = () => calls.filter((r) => r.method === desktopSessionAttachmentMethod);
  return { host, ready, calls, reads, reply, fail, port2 };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

test("只有 Host 公布时才提供按五元组的原件读取，请求不带额外字段", async () => {
  const none = await setup({ advertise: false });
  expect(none.ready.readAttachment).toBeUndefined();
  const f = await setup();
  expect(await f.ready.readAttachment!(address)).toEqual(ok);
  expect(f.reads().map((r) => r.params)).toEqual([address]);
});

test("错误地址、跨 Host 与已撤权会话不发请求", async () => {
  const f = await setup();
  const read = f.ready.readAttachment! as (value: unknown) => Promise<unknown>;
  for (const bad of [
    { ...address, cwd: "/private" },
    { ...address, attachmentId: "../leaf" },
    { hostId, sessionId: "s-a", attachmentId },
    "string",
  ])
    expect(await read(bad)).toEqual({ status: "unavailable" });
  expect(await read({ ...address, hostId: "other" })).toEqual({ status: "denied" });
  f.port2.postMessage({
    jsonrpc: "2.0",
    method: "session-v2/accessRevoked",
    params: { sessionId: "s-a" },
  });
  await Bun.sleep(5);
  expect(await read(address)).toEqual({ status: "denied" });
  expect(f.reads()).toHaveLength(0);
});

test("回包形状、额外字段、未知状态与超出单帧上限一律不交付", async () => {
  const replies: unknown[] = [
    { ...ok, leaf: "private" },
    { ...ok, bytes: "AQID" },
    { status: "expired" },
    { status: "missing", reason: "private" },
    { ...ok, bytes: new Uint8Array(desktopSessionAttachmentBytes + 1) },
    [ok],
    null,
  ];
  let next = 0;
  const f = await setup({ read: () => replies[next++] });
  for (const _ of replies)
    expect(await f.ready.readAttachment!(address)).toEqual({ status: "unavailable" });
  let edge = 0;
  const g = await setup({
    read: () =>
      [
        { status: "missing" },
        { status: "denied" },
        { ...ok, bytes: new Uint8Array(desktopSessionAttachmentBytes) },
      ][edge++],
  });
  expect(await g.ready.readAttachment!(address)).toEqual({ status: "missing" });
  expect(await g.ready.readAttachment!(address)).toEqual({ status: "denied" });
  const full = await g.ready.readAttachment!(address);
  expect(full.status === "ok" && full.bytes.byteLength).toBe(desktopSessionAttachmentBytes);
});

test("Host 撤权码归为拒绝，其他错误不透出原因", async () => {
  const f = await setup({ read: () => pause });
  const pending = f.ready.readAttachment!(address);
  await until(() => f.reads().length === 1);
  f.fail(f.reads()[0], DesktopHostErrors.revoked);
  expect(await pending).toEqual({ status: "denied" });
  const other = f.ready.readAttachment!(address);
  await until(() => f.reads().length === 2);
  f.fail(f.reads()[1], -32603);
  expect(JSON.stringify(await other)).toBe(JSON.stringify({ status: "unavailable" }));
});

test("断线、会话退役或撤权后在途回包被丢弃；同一端口最多两个在途读取", async () => {
  const f = await setup({ read: () => pause });
  const first = f.ready.readAttachment!(address);
  const second = f.ready.readAttachment!({ ...address, sessionId: "s-b" });
  expect(await f.ready.readAttachment!(address)).toEqual({ status: "unavailable" });
  await until(() => f.reads().length === 2);
  f.ready.retireSession("s-a");
  f.reply(f.reads()[0], ok);
  expect(await first).toEqual({ status: "unavailable" });
  f.port2.postMessage({
    jsonrpc: "2.0",
    method: "session-v2/accessRevoked",
    params: { sessionId: "s-b" },
  });
  await Bun.sleep(5);
  f.reply(f.reads()[1], ok);
  expect(await second).toEqual({ status: "denied" });
  const third = f.ready.readAttachment!({ ...address, sessionId: "s-c" });
  await until(() => f.reads().length === 3);
  f.host.disconnect("reconnecting");
  expect(await third).toEqual({ status: "unavailable" });
  expect(f.reads()).toHaveLength(3);
});

test("渲染层只能经当前连接身份读取，换连接后旧身份读不到", async () => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  const g = new DesktopHostClient(2500, undefined, memorySessionInputAttempts());
  cleanup.push(() => g.disconnect("unavailable"));
  const { port1, port2 } = new MessageChannel();
  cleanup.push(() => port2.close());
  port2.onmessage = ({ data: req }: MessageEvent<Frame>) => {
    if (req.id === undefined) return;
    const result =
      req.method === "initialize"
        ? req.params.protocolVersions
          ? {
              protocolVersion: "2.0",
              host: { kind: "electron", version: "t" },
              methods: ["links/listLocalProviders", desktopSessionAttachmentMethod],
            }
          : sessionHostInitialize(3, hostId, req.params, sessionHistoryReadMethods)
        : req.method === desktopSessionAttachmentMethod
          ? ok
          : {};
    port2.postMessage({ jsonrpc: "2.0", id: req.id, result });
  };
  await g.attach(port1, 1);
  const owner = installDesktopSessions(g.sessionV3, page);
  cleanup.push(owner.dispose);
  const hello = await owner.ready();
  expect(await readWorkbenchAttachment(hello, address, g.sessionV3)).toEqual(ok);
  expect(await readWorkbenchAttachment({ ...hello }, address, g.sessionV3)).toEqual({
    status: "unavailable",
  });
  g.disconnect("reconnecting");
  expect(await readWorkbenchAttachment(hello, address, g.sessionV3)).toEqual({
    status: "unavailable",
  });
});

test("另存为桥只走一条固定通道，只传五元组或票据，不传路径和字节", async () => {
  const sent: unknown[][] = [];
  const bridge = sessionAttachmentSaveBridge({
    invoke: async (...args: unknown[]) => {
      sent.push(args);
      return { status: "cancelled" };
    },
  } as never);
  const address = { hostId, sessionId: "s", turnId: "t", itemId: "i", attachmentId: "a" };
  await bridge.pick(address);
  await bridge.commit("ticket");
  await bridge.release("ticket");
  expect(sent).toEqual([
    ["sessionAttachments:save", "pick", address],
    ["sessionAttachments:save", "commit", "ticket"],
    ["sessionAttachments:save", "release", "ticket"],
  ]);
});
