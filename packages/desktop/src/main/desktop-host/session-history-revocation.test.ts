import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { expect, test } from "bun:test";
import {
  negotiateSessionVersion,
  type SessionHistoryReadMethod,
  sessionHistoryReadMethods,
  sessionHistorySizeError,
  sessionHostInitialize,
  sessionV2,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";
import type { RpcNotification, RpcResponse } from "../../shared/desktop-host-protocol.js";
import { DesktopHostServer, type DesktopHostMethod } from "./server.js";

const hostId = "host";
const output = "session-v2/sessions/readOutput";
const legacyItem = "session-v2/sessions/readItem";
const changes = "session-v2/sessions/changes";
const open = "session-v2/sessions/open";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
type Read = SessionHistoryReadMethod | typeof output | typeof legacyItem;
const history = [output, ...sessionHistoryReadMethods] satisfies Read[];

function page(method: Read, sessionId: string) {
  const scope = { hostId, sessionId, projectId: "project" };
  if (method === output)
    return sessionV2[method].result.parse({
      ...scope,
      state: { stateVersion: 1, status: { kind: "paused" } },
      journal: {
        status: "ok",
        from: "a",
        through: "b",
        next: "c",
        complete: true,
        historicalGap: false,
      },
      turns: [],
      items: [],
    });
  if (method === legacyItem)
    return sessionV2[method].result.parse({ ...scope, itemId: "i", status: "missing" });
  if (method === changes)
    return { reset: false, turns: [], items: [], removed: [], next: 0, more: false };
  if (method === open)
    return {
      session: {
        ...scope,
        kind: "work",
        source: { runtime: "native", origin: "desktop" },
        title: "合成会话",
        titleSource: "custom",
        createdAt: 1,
        lastActivityAt: 2,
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
    };
  return method === read ? { data: [], missing: ["i"] } : { data: [] };
}

function setup(result: (method: Read, sessionId: string) => unknown = page) {
  const reads = new Map<string, DesktopHostMethod>();
  for (const method of [...history, legacyItem] as const) {
    const schema =
      method === output || method === legacyItem ? sessionV2[method] : sessionV3[method];
    reads.set(method, {
      historyRead: "session-v2",
      sessionId: (params) => schema.params.parse(params).sessionId,
      run: (_, params) => result(method, schema.params.parse(params).sessionId),
    });
  }
  return new DesktopHostServer("test", new Map(), undefined, {
    initialize: {
      run(_, params) {
        const { sessionVersions } = sessionV2.initialize.params.parse(params);
        const version = negotiateSessionVersion(sessionVersions);
        if (!version) throw new Error("Unsupported session version");
        return sessionHostInitialize(version, hostId, {}, sessionHistoryReadMethods);
      },
    },
    reads,
  });
}

class TestPort extends EventEmitter {
  responses: RpcResponse[] = [];
  notifications: RpcNotification[] = [];
  failNextResult = false;

  start() {}
  close() {
    this.emit("close");
  }
  postMessage(message: RpcResponse | RpcNotification) {
    if (this.failNextResult && "result" in message) {
      this.failNextResult = false;
      throw new Error("模拟成功回包发送失败");
    }
    if ("id" in message) this.responses.push(message);
    else this.notifications.push(message);
  }
  request(id: number | string, method: string, params: Record<string, unknown>) {
    this.emit("message", { data: { jsonrpc: "2.0", id, method, params }, ports: [] });
  }
  async initialize(version: 2 | 3) {
    this.request(1, "initialize", { sessionVersions: [version] });
    await setImmediate();
    const reply = this.responses.pop();
    expect(reply?.result).toEqual(
      sessionHostInitialize(version, hostId, {}, sessionHistoryReadMethods),
    );
    if (version === 3) expect(reply?.result).toHaveProperty("capabilities.push", false);
  }
  read(method: Read, sessionId: string, id: number | string = 2) {
    const address = { hostId, sessionId };
    if (method === output || method === legacyItem)
      this.request(id, method, {
        ...address,
        projectId: "project",
        ...(method === legacyItem && { after: "a", itemId: "i" }),
      });
    else
      this.request(
        id,
        method,
        method === changes
          ? { ...address, incarnation: "first", since: 0 }
          : method === read
            ? { ...address, turnId: "t", itemIds: ["i"] }
            : address,
      );
  }
  async success(method: Read, sessionId: string) {
    this.read(method, sessionId);
    await setImmediate();
    expect(this.responses.splice(0)).toEqual([
      { jsonrpc: "2.0", id: 2, result: page(method, sessionId) },
    ]);
  }
}

async function connect(server: DesktopHostServer, webContentsId: number, version: 2 | 3 = 3) {
  const port = new TestPort();
  server.bind(
    {
      webContentsId,
      frameGeneration: 1,
      frameToken: `frame-${webContentsId}`,
      windowKind: "workbench",
    },
    port,
  );
  port.request(0, "initialize", { protocolVersions: ["2.0"] });
  expect(port.responses.pop()?.result).toHaveProperty("protocolVersion", "2.0");
  await port.initialize(version);
  return port;
}

function revoked(sessionId: string): RpcNotification {
  return { jsonrpc: "2.0", method: "session-v2/accessRevoked", params: { sessionId } };
}

for (const [change, revoke] of [
  ["切换工作区", (server: DesktopHostServer, id: string) => server.sessionV2WorkspaceChanged(id)],
  ["删除会话", (server: DesktopHostServer, id: string) => server.setDeleting(id, true)],
] as const) {
  test.each(history)(`%s 成功后${change}，仅通知读过该会话的端口一次`, async (method) => {
    const server = setup();
    const version = method === output ? 2 : 3;
    const a = await connect(server, 1, version);
    const b = await connect(server, 2, version);
    await a.success(method, "a");
    await b.success(method, "b");
    revoke(server, "a");
    revoke(server, "a");
    expect(a.notifications).toEqual([revoked("a")]);
    expect(b.notifications).toEqual([]);
    revoke(server, "b");
    expect(a.notifications).toEqual([revoked("a")]);
    expect(b.notifications).toEqual([revoked("b")]);
  });

  test.each(history)(
    `%s 在途时${change}，立即且仅返回一次 -32010，迟到结果不登记`,
    async (method) => {
      const pending = Promise.withResolvers<unknown>();
      const server = setup(() => pending.promise);
      const port = await connect(server, 1, method === output ? 2 : 3);
      port.read(method, "s");
      expect(port.responses).toEqual([]);
      revoke(server, "s");
      expect(port.responses.map((r) => r.error?.code)).toEqual([-32010]);
      server.setDeleting("s", false);
      pending.resolve(page(method, "s"));
      await setImmediate();
      server.sessionV2WorkspaceChanged("s");
      expect(port.responses.map((r) => [r.id, r.error?.code])).toEqual([[2, -32010]]);
      expect(port.notifications).toEqual([]);
    },
  );
}

test("同一会话的多次读取去重，失去共享访问权只通知失权端口，再读后可再次撤权", async () => {
  const server = setup();
  const owner = await connect(server, 1);
  const viewer = await connect(server, 2);
  server.setOwner("s", 1);
  server.setStreamView("s", true);
  await owner.success(open, "s");
  await viewer.success(turns, "s");
  await viewer.success(items, "s");
  await viewer.success(read, "s");
  server.setStreamView("s", false);
  expect(owner.notifications).toEqual([]);
  expect(viewer.notifications).toEqual([revoked("s")]);
  viewer.read(turns, "s");
  await setImmediate();
  expect(viewer.responses.pop()?.error?.code).toBe(-32010);
  server.sessionV2WorkspaceChanged("s");
  expect(owner.notifications).toEqual([revoked("s")]);
  expect(viewer.notifications).toEqual([revoked("s")]);
  server.setStreamView("s", true);
  await viewer.success(read, "s");
  server.setDeleting("s", true);
  expect(viewer.notifications).toEqual([revoked("s"), revoked("s")]);
});

test("v2 仅 readOutput 登记，未协商的读取与重握手前的迟到响应不登记", async () => {
  const pending = Promise.withResolvers<unknown>();
  const server = setup((method, id) => (method === turns ? pending.promise : page(method, id)));
  const port = await connect(server, 1);
  port.read(turns, "pending", 4);
  await port.initialize(2);
  port.read(items, "unavailable", 3);
  expect(port.responses.pop()?.error?.code).toBe(-32601);
  await port.success(legacyItem, "legacy");
  await port.initialize(3);
  pending.resolve(page(turns, "pending"));
  await setImmediate();
  expect(port.responses.map((r) => [r.id, r.error?.code])).toEqual([[4, -32601]]);
  server.sessionV2WorkspaceChanged();
  expect(port.notifications).toEqual([]);
});

test("处理器异常、非法结果和整包超限都不登记，也不清除已成功读取的会话", async () => {
  const server = setup((method, id) => {
    if (id === "failed") throw new Error("合成读取失败");
    if (id === "invalid") return { data: [], private: true };
    return page(method, id);
  });
  const port = await connect(server, 1);
  await port.success(turns, "ok");
  port.read(items, "failed", 3);
  port.read(turns, "invalid", 4);
  // 错误信封放得下，带合法会话记录的成功信封会超过摘要上限。
  const longId = "x".repeat(100 * 1024 - 256);
  port.read(open, "large", longId);
  await setImmediate();
  expect(port.responses.find((r) => r.id === 3)?.error?.code).toBe(-32603);
  expect(port.responses.find((r) => r.id === 4)?.error?.code).toBe(-32603);
  expect(port.responses.find((r) => r.id === longId)?.error).toEqual(sessionHistorySizeError);
  for (const id of ["failed", "invalid", "large", "ok"]) server.sessionV2WorkspaceChanged(id);
  expect(port.notifications).toEqual([revoked("ok")]);
});

test.each([output, turns] as const)("%s 成功结果未能发出时不登记", async (method) => {
  const server = setup();
  const port = await connect(server, 1, method === output ? 2 : 3);
  port.failNextResult = true;
  port.read(method, "s");
  await setImmediate();
  expect(port.responses.map((r) => r.error?.code)).toEqual([-32603]);
  server.sessionV2WorkspaceChanged("s");
  expect(port.notifications).toEqual([]);
});

test("同一端口的 v2 和 v3 共用 128 个名额，重复读取刷新淘汰顺序", async () => {
  const server = setup();
  const port = await connect(server, 1, 2);
  const ids = Array.from({ length: 129 }, (_, i) => `s${i}`);
  for (const id of ids.slice(0, 3)) await port.success(output, id);
  await port.initialize(3);
  for (const id of ids.slice(3, 128)) await port.success(turns, id);
  await port.success(items, "s0");
  await port.success(read, "s128");
  for (const id of ids) server.sessionV2WorkspaceChanged(id);
  expect(port.notifications).toEqual(ids.filter((id) => id !== "s1").map(revoked));
});
