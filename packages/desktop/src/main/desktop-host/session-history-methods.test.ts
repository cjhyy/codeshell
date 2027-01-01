import { bindMobileLive, connectMobileLive } from "./mobile-session-live.js";
import { expect, test } from "bun:test";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome, type StreamEvent } from "@cjhyy/code-shell-core";
import { once } from "node:events";
import { WebSocket } from "ws";
import {
  AccessPasscode,
  RemoteHostManager,
  TrustedDeviceStore,
} from "@cjhyy/code-shell-server/mobile-remote";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  type MobileHostReadMethod,
  sessionHistoryEnvelopeBytes,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";
import { randomUUID } from "node:crypto";
import { parseWorkerLine } from "../worker-line.js";
import { HostApprovalState } from "./approval-state.js";
import {
  externalApprovalCapture,
  withExternalPrompt,
  withExternalProviderTurn,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { ExternalRuntimeApprovals } from "../external-runtime-approvals.js";
import { externalDecisionMirror } from "../../shared/pending-approvals.js";
import { decisionEventPublisher, runProofAutoApproves } from "@cjhyy/code-shell-host/session-v2";
import { HostRevokedError } from "./authority.js";
import { captureSessionWorkspace } from "./session-workspace-capture.js";
import { MAX_UNACKED_STREAM_FRAMES } from "./server.js";
import { historyPorts, hello, result, failure } from "./session-history-ports.fixture.js";

const projects = "session-v2/projects/list";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
const changes = "session-v2/sessions/changes";
const history = [turns, items, read] as const;
const { fixture, cleanup, connect, storage } = historyPorts();
test("未接首屏的桌面端口和手机独立公布已接通的历史读，旧端口必须升级", async () => {
  const f = await fixture();
  const v2 = connect(f.server, 2);
  failure(await v2("initialize", { sessionVersions: [2] }), -32020);
  for (const call of [f.desktop, f.mobile]) {
    const selected = sessionV3.initialize.result.parse(result(await call("initialize", hello)));
    expect(selected).toEqual({
      sessionVersion: 3,
      hostId: f.address.hostId,
      capabilities: {
        methods: [projects, ...history, changes],
        push: false,
        maxTurnsPage: 100,
        maxItemsPage: 200,
        inputReceipts: true,
        ordinaryInput: true,
      },
    });
  }
  for (const method of [...history, changes]) failure(await v2(method, f.address), -32600);
  for (const method of [
    "sessions/open",
    "sessions/list",
    "sessions/subscribe",
    "sessions/subscribeDirectory",
  ])
    failure(await f.desktop("session-v2/" + method, f.address), -32601);
  failure(await f.mobile("session-v2/sessions/open", f.address), -32601);
});

for (const [side, label] of [
  ["desktop", "桌面"],
  ["mobile", "手机"],
] as const) {
  test(label + "经登记与生产存储线程按轮、条目、UTF-8 字节范围读取", async () => {
    const f = await fixture();
    f.turn("first", "第一轮");
    const prefix = "甲".repeat(21846);
    const text = prefix + "🍐乙";
    f.turn("last", text);
    const call = f[side];
    result(await call("initialize", hello));
    const at = { ...f.address, turnId: "last" };
    const itemId = "last:agentMessage:0";
    const range = { field: "text", offset: Buffer.byteLength(prefix), length: 4 };
    const params = { ...at, itemIds: [itemId], range };
    const replies = [
      await call(turns, { ...f.address, limit: 1 }),
      await call(items, at),
      await call(read, params),
    ];
    expect(replies.map((reply) => ("error" in reply ? reply.error.code : "ok"))).toEqual([
      "ok",
      "ok",
      "ok",
    ]);
    const page = sessionV3[turns].result.parse(result(replies[0]));
    expect(page.data).toMatchObject([{ turnId: "last", itemsView: "summary" }]);
    expect(page.nextCursor).toBeTruthy();
    const earlier = result(await call(turns, { ...f.address, cursor: page.nextCursor }));
    expect(earlier).toMatchObject({ data: [{ turnId: "first" }] });
    const list = sessionV3[items].result.parse(result(replies[1]));
    expect(list.data.map((item) => item.itemId)).toEqual(["ask-last", itemId]);
    expect(list.data[1]).toMatchObject({ text: { truncated: true } });
    expect(result(replies[2])).toEqual({
      data: [list.data[1]],
      missing: [],
      range: {
        field: "text",
        offset: range.offset,
        status: "ok",
        text: "🍐",
        totalLength: Buffer.byteLength(text),
        end: false,
      },
    });
    failure(await call(read, { ...params, range: { ...range, offset: range.offset + 1 } }), -32602);
    expect(f.commands.map((c) => c.read)).toEqual([
      "turns/list",
      "items/list",
      "items/read",
      "turns/list",
      "items/read",
    ]);
    const expectedCoverageIdentity = await f.adapter.historyIdentity(f.scope, [f.rootId], f.main);
    if (!expectedCoverageIdentity) throw new Error("缺少登记身份");
    for (const command of f.commands) {
      expect(command.context).toStrictEqual({
        ...f.address,
        expectedCoverageIdentity,
        access: expect.any(String),
        ...(side === "desktop" && { historyEnvelopeBytes: sessionHistoryEnvelopeBytes(2) }),
      });
    }
  });
}

test("缺任一读取能力时只报项目并拒绝方法，工作区能力按入口分别判断", async () => {
  const f = await fixture();
  const noWorkspace = f.endpoints(f.adapter, false);
  for (const pair of [
    f.endpoints({ ...f.adapter, readHistory: undefined }),
    f.endpoints({ ...f.adapter, historyIdentity: undefined }),
    noWorkspace,
  ]) {
    for (const call of [pair.desktop, pair.mobile]) {
      expect(result(await call("initialize", hello))).toMatchObject({
        capabilities: { methods: [projects], push: false },
      });
      for (const method of [...history, changes]) failure(await call(method, f.address), -32601);
    }
  }
  const mobileOnly = await noWorkspace.mobile("initialize", hello, f.phone());
  expect(result(mobileOnly)).toMatchObject({
    capabilities: { methods: [projects, ...history, changes] },
  });
  expect(result(await noWorkspace.mobile(turns, f.address, f.phone()))).toEqual({ data: [] });
  failure(await f.mobile(turns, f.address, noWorkspace.phone()), -32601);
  expect(f.commands).toHaveLength(1);
});

test("非法参数和伪造的可信字段在查询登记或读取存储前被拒绝", async () => {
  const f = await fixture();
  const cases: [MobileHostReadMethod, object][] = [
    [changes, { since: 0 }],
    [turns, { limit: 101 }],
    [items, { cursor: "a".repeat(1025) }],
    [read, { turnId: "t", itemIds: [] }],
    [read, { turnId: "t", itemIds: ["a", "b"], range: { field: "text", offset: 0, length: 1 } }],
  ];
  for (const method of history) {
    const valid = method === read ? { turnId: "t", itemIds: ["i"] } : {};
    for (const key of [
      "access",
      "expectedCoverageIdentity",
      "projectId",
      "cwd",
      "historyEnvelopeBytes",
    ])
      cases.push([method, { ...valid, [key]: key === "historyEnvelopeBytes" ? 1 : "fake" }]);
  }
  for (const call of [f.desktop, f.mobile]) {
    result(await call("initialize", hello));
    for (const [method, params] of cases)
      failure(await call(method, { ...f.address, ...params }), -32602);
  }
  expect(f.calls.registrations).toBe(0);
  expect(f.commands).toEqual([]);
});

test("未登记的可恢复会话不读不补，隐藏、删除中或登记失效也不读", async () => {
  const other = await fixture(false);
  other.turn("hidden", "未登记内容");
  for (const call of [other.desktop, other.mobile]) {
    result(await call("initialize", hello));
    failure(await call(turns, other.address), -32010);
  }
  expect(await other.adapter.registeredProject(other.address.sessionId)).toBeNull();
  expect(other.commands).toEqual([]);
  const f = await fixture();
  result(await f.desktop("initialize", hello));
  f.server.setDeleting(f.address.sessionId, true);
  for (const method of history) {
    const params = { ...f.address, ...(method === read && { turnId: "t", itemIds: ["i"] }) };
    failure(await f.desktop(method, params), -32010);
    failure(
      await f.mobile(method, params, { ...f.phone(), historyVisible: async () => false }),
      -32010,
    );
  }
  f.server.setDeleting(f.address.sessionId, false);
  for (const call of [f.desktop, f.mobile]) {
    failure(await call(items, { ...f.address, hostId: "other" }), -32010);
    // 第二次核对属于读前的 local.assertCurrent()。
    let checks = 0;
    const identity = f.adapter.historyIdentity;
    f.adapter.historyIdentity = async (...args) => (++checks === 1 ? identity(...args) : null);
    failure(await call(turns, f.address), -32010);
    f.adapter.historyIdentity = identity;
  }
  expect(f.commands).toEqual([]);
});

test("在途撤销后不交付生产线程已经查到的内容或错误", async () => {
  const f = await fixture();
  f.turn("turn", "私有正文");
  const readHistory = f.adapter.readHistory;
  let revoke = () => f.server.sessionV2WorkspaceChanged(f.address.sessionId);
  f.adapter.readHistory = async (command) => {
    const reply = await readHistory(command);
    revoke();
    return reply;
  };
  result(await f.desktop("initialize", hello));
  failure(await f.desktop(turns, f.address), -32010);
  let visible = true;
  const phone = { ...f.phone(), historyVisible: async () => visible };
  revoke = () => {
    visible = false;
  };
  failure(await f.mobile(items, f.address, phone), -32010);
  visible = true;
  failure(await f.mobile(items, { ...f.address, cursor: "tampered" }, phone), -32010);
  revoke = () => {
    f.adapter.historyIdentity = async () => null;
  };
  failure(await f.mobile(read, { ...f.address, turnId: "turn", itemIds: ["ask-turn"] }), -32010);
  expect(f.commands).toHaveLength(4);
});

test("两端只交付已登记空会话的空列表和有序缺项，重复与范围均保留", async () => {
  const f = await fixture();
  const itemIds = ["a", "b", "a"];
  const at = { ...f.address, turnId: "t" };
  for (const call of [f.desktop, f.mobile]) {
    result(await call("initialize", hello));
    expect(result(await call(turns, f.address))).toEqual({ data: [] });
    expect(result(await call(items, at))).toEqual({ data: [] });
    expect(result(await call(read, { ...at, itemIds }))).toEqual({ data: [], missing: itemIds });
    const range = { field: "text", offset: 0, length: 3 };
    expect(result(await call(read, { ...at, itemIds: ["a"], range }))).toEqual({
      data: [],
      missing: ["a"],
      range: { status: "missing" },
    });
    failure(await call(turns, { ...f.address, cursor: "bad" }), -32602);
  }
});

test("真实分页游标不跨方法、设备或工作树，篡改和方向冲突都拒绝", async () => {
  const f = await fixture();
  f.turn("a", "甲");
  f.turn("b", "乙");
  result(await f.desktop("initialize", hello));
  const params = { ...f.address, limit: 1 };
  const { nextCursor: cursor } = sessionV3[turns].result.parse(
    result(await f.mobile(turns, params)),
  );
  if (!cursor) throw new Error("未收到轮游标");
  const next = { ...f.address, cursor };
  const tampered = (cursor[0] === "A" ? "B" : "A") + cursor.slice(1);
  expect(result(await f.mobile(turns, next))).toMatchObject({ data: [{ turnId: "a" }] });
  failure(await f.mobile(items, next), -32602);
  failure(await f.mobile(turns, next, f.phone("b")), -32602);
  failure(await f.desktop(turns, next), -32602);
  failure(await f.mobile(turns, { ...next, sortDirection: "asc" }), -32602);
  failure(await f.mobile(turns, { ...next, cursor: tampered }), -32602);
  const page = sessionV3[items].result.parse(result(await f.desktop(items, params)));
  expect(page.nextCursor).toBeTruthy();
  const continuation = { ...params, cursor: page.nextCursor };
  expect(result(await f.desktop(items, continuation))).toMatchObject({
    data: [{ itemId: "a:agentMessage:0" }],
  });
  f.switchWorkspace();
  failure(await f.mobile(turns, next), -32602);
  failure(await f.desktop(items, continuation), -32602);
  expect(result(await f.desktop(items, params))).toMatchObject({ data: [{ itemId: "ask-a" }] });
});

test("同一登记下，桌面和手机在水位残留时拒绝读取，确认未发布后旧游标才过期", async () => {
  const f = await fixture();
  const directory = join(f.manager.getStorageDir(), f.address.sessionId);
  const park = (name: string) => renameSync(join(directory, name), join(f.base, name));
  const state = join(directory, "state.json");
  const original = readFileSync(state);
  f.turn("a", "甲");
  f.turn("b", "乙");
  result(await f.desktop("initialize", hello));
  const pages: { call: typeof f.desktop | typeof f.mobile; cursor: string | undefined }[] = [];
  for (const call of [f.desktop, f.mobile]) {
    const page = sessionV3[turns].result.parse(
      result(await call(turns, { ...f.address, limit: 1 })),
    );
    expect(page.nextCursor).toBeTruthy();
    pages.push({ call, cursor: page.nextCursor });
  }
  park("output-journal.jsonl");
  writeFileSync(state, original);
  for (const { call, cursor } of pages) {
    for (const params of [{ ...f.address, cursor }, f.address]) {
      const reply = await call(turns, params);
      failure(reply, -32603);
      const packet = JSON.stringify(reply);
      for (const text of ["甲", "乙", "问题"]) expect(packet).not.toContain(text);
    }
  }
  park("output-journal-head.json");
  for (const { call, cursor } of pages) {
    failure(await call(turns, { ...f.address, cursor }), -32021);
    expect(result(await call(turns, f.address))).toEqual({ data: [] });
  }
});

test("桌面按转义后的请求标识计算信封，手机不接受信封覆盖", async () => {
  const f = await fixture();
  const id = "\u0001".repeat(256);
  const bytes = sessionHistoryEnvelopeBytes(id);
  expect(bytes).toBeGreaterThan(1024);
  result(await f.desktop("initialize", hello));
  for (const method of history) {
    const params = method === read ? { ...f.address, turnId: "t", itemIds: ["i"] } : f.address;
    result(await f.desktop(method, params, id));
    const command = f.commands.at(-1);
    expect(command?.context.historyEnvelopeBytes).toBe(bytes);
    expect(command?.params).toEqual(params);
    result(await f.mobile(method, params));
    expect(f.commands.at(-1)?.context).not.toHaveProperty("historyEnvelopeBytes");
  }
});

test("输出记录损坏的会话打开时返回读取失败，不当作撤权，仍不能写入", async () => {
  const f = await fixture();
  f.turn("run", "答复");
  const { sessionId } = f.address;
  const directory = join(f.manager.getStorageDir(), sessionId);
  appendFileSync(join(directory, "output-journal.jsonl"), "invalid journal tail\n");
  f.manager.updateSessionState(sessionId, {
    status: "model_error",
    outputRecoveryIncomplete: true,
  });
  await storage().index.projectDirectory?.([sessionId]);
  const source = f.endpoints(f.adapter, true, true);
  result(await source.desktop("initialize", hello));
  const listed = (await source.desktop("session-v2/sessions/list", {
    hostId: f.address.hostId,
    projectId: f.scope.projectId,
  })) as { result: { sessions: { sessionId: string }[] } };
  expect(listed.result.sessions).toMatchObject([{ sessionId }]);
  failure(await source.desktop(open, f.address), -32603);
  // A read in flight when the failure lands is not a revocation either.
  const read = await captureSessionWorkspace(f.scope);
  expect(() => read.assertCurrent()).not.toThrow();
  // Writes keep refusing a Session whose record cannot be extended.
  await expect(captureSessionWorkspace(f.scope, true)).rejects.toMatchObject({
    code: -32603,
    message: "会话输出记录不完整，暂时无法继续",
  });
});

test("批读超限返回 -32023，存储不可用或异常只给短错误", async () => {
  const f = await fixture();
  f.turn("big", "大".repeat(16000));
  const itemIds = Array<string>(30).fill("big:agentMessage:0");
  const params = { ...f.address, turnId: "big", itemIds };
  const identity = await f.adapter.historyIdentity(f.scope, [f.rootId], f.main);
  if (!identity) throw new Error("缺少登记身份");
  const original = f.adapter.readHistory;
  for (const call of [f.desktop, f.mobile]) {
    result(await call("initialize", hello));
    failure(await call(read, params), -32023);
    for (const fail of [
      async () => ({ status: "unavailable" }) as const,
      async () => {
        throw new Error(f.main + identity);
      },
    ]) {
      f.adapter.readHistory = fail;
      const reply = await call(turns, f.address);
      failure(reply, -32603);
      expect(JSON.stringify(reply)).not.toContain(identity);
      expect(JSON.stringify(reply)).not.toContain(f.main);
    }
    f.adapter.readHistory = original;
  }
});

test("同 Host 桌面双端口和手机按协商读写，旁观窗口和中途撤权无写权", async () => {
  const f = await fixture();
  const list = "session-v2/sessions/list",
    meta = "session-v2/sessions/updateMeta",
    settings = "session-v2/sessions/updateSettings";
  const { server, desktop, mobile, phone } = f.endpoints(f.adapter, true, true);
  const old = connect(server, 2);
  const { projectId, hostId } = f.scope;
  const [a, b] = await Promise.all([
    desktop("initialize", hello),
    old("initialize", { sessionVersions: [2] }),
  ]);
  expect(result(a)).toMatchObject({ sessionVersion: 3, capabilities: { push: true } });
  failure(b, -32020);
  const v3 = await desktop(list, { hostId, projectId });
  failure(await old(list, { hostId, projectId }), -32600);
  expect(result(v3)).toMatchObject({
    sessions: [{ kind: "work", titleSource: "sessionId", settings: {} }],
  });
  const key = { ...f.address, operationId: "same" };
  failure(await old(meta, { ...key, pinned: true }), -32600);
  expect(await desktop("initialize", { sessionVersions: [5] })).toMatchObject({
    error: { code: -32020, data: { supportedSessionVersions: [4, 3] } },
  });
  const changed = sessionV3[meta].result.parse(
    result(await desktop(meta, { ...key, pinned: true })),
  );
  expect(changed.session.pinnedAt).toBeNumber();
  failure(await desktop(meta, { ...key, pinned: false }), -32022);
  const viewer = { ...phone(), version: 3 as const };
  expect(result(await mobile(list, { hostId, projectId }, viewer))).toMatchObject({
    sessions: [changed.session],
  });
  expect(result(await mobile(settings, { ...key, permission: "plan" }, viewer))).toMatchObject({
    settings: { permission: "plan" },
  });
  failure(await mobile(settings, { ...key, permission: "default" }, viewer), -32022);
  // A raw directory patch must never manufacture a desktop grant, including
  // by clearing a restriction and inheriting a more powerful default.
  for (const permission of ["acceptEdits", "bypassPermissions", "auto", null]) {
    failure(
      await mobile(settings, { ...key, operationId: "grant-" + permission, permission }, viewer),
      -32010,
    );
  }
  failure(
    await mobile(meta, { ...key, customTitle: "x" }, { ...viewer, writable: () => false }),
    -32010,
  );
  const capture = viewer.capture!;
  let revoked = false;
  failure(
    await mobile(
      meta,
      { ...key, customTitle: "lost" },
      {
        ...viewer,
        assertCurrent() {
          if (revoked) throw new HostRevokedError();
        },
        capture: async (scope) => {
          const value = await capture(scope);
          revoked = true;
          return value;
        },
      },
    ),
    -32010,
  );
  server.setOwner(f.address.sessionId, 2);
  server.setStreamView(f.address.sessionId, true);
  expect(
    await desktop(meta, { ...key, operationId: "new", customTitle: "observer" }),
  ).toHaveProperty("error");
  expect(result(await desktop(list, { hostId, projectId }))).toMatchObject({
    sessions: [{ title: f.address.sessionId }],
  });
  failure(await desktop("initialize", { sessionVersions: [2] }), -32020);
  expect(result(await desktop(list, { hostId, projectId }))).toMatchObject({
    sessions: [{ kind: "work" }],
  });
});

test("桌面订阅由端口持有，确认后读列表，连续握手不丢通知，失败协商不影响订阅", async () => {
  const f = await fixture();
  const { server, desktop } = f.endpoints(f.adapter, true, true);
  const notices: unknown[] = [];
  const viewer = connect(server, 2, notices);
  const list = "session-v2/sessions/list",
    meta = "session-v2/sessions/updateMeta",
    subscribe = "session-v2/sessions/subscribeDirectory";
  const { projectId, hostId } = f.scope;
  await Promise.all([viewer("initialize", hello), desktop("initialize", hello)]);
  const watch = sessionV3[subscribe].result.parse(
    result(await viewer(subscribe, { hostId, projectId })),
  );
  result(await viewer(list, { hostId, projectId }));
  result(await viewer("initialize", hello));
  const response = sessionV3[meta].result.parse(
    result(await desktop(meta, { ...f.address, operationId: "a", pinned: true })),
  );
  for (let i = 0; i < 100 && !notices.length; i++) await Bun.sleep(25);
  expect(notices).toEqual([
    {
      jsonrpc: "2.0",
      method: "session-v2/session/upserted",
      params: { subscriptionId: watch.subscriptionId, n: 1, ...response },
    },
  ]);
  failure(await viewer("initialize", { sessionVersions: [2] }), -32020);
  result(await desktop(meta, { ...f.address, operationId: "b", pinned: false }));
  for (let i = 0; i < 100 && notices.length < 2; i++) await Bun.sleep(25);
  expect(notices).toHaveLength(2);
});

for (const mode of ["withoutAck", "withAck", "mixed"] as const)
  test("同一端口目录积压后重订可继续收包 " + mode, async () => {
    const streamAck = mode !== "withoutAck";
    const f = await fixture();
    const { server, methods } = f.endpoints(f.adapter, true, true);
    const notices: unknown[] = [];
    let port!: MessagePort;
    const viewer = connect(server, 2, notices, (p) => (port = p));
    const { hostId, projectId } = f.scope;
    const scope = { hostId, projectId };
    const list = "session-v2/sessions/list",
      sub = "session-v2/sessions/subscribeDirectory";
    result(await viewer("initialize", { protocolVersions: ["2.0"], streamAck }));
    result(await viewer("initialize", hello));
    const snapshot = methods.desktopSnapshot!;
    let first!: import("@cjhyy/code-shell-host/session-v2").DirectorySnapshot;
    let manual: typeof first | undefined;
    methods.desktopSnapshot = async (ctx, id) => manual ?? (first = await snapshot(ctx, id));
    result(await viewer(sub, scope));
    result(await viewer(list, scope));
    const dir = (
      server as unknown as {
        windows: Map<number, { directory: { flush(force: boolean): Promise<void> } }>;
      }
    ).windows.get(2)!.directory;
    const row = first.sessions[0]!;
    const v = first.versions[projectId]!;
    const cap = MAX_UNACKED_STREAM_FRAMES;
    // The legacy and directory protocols share the acknowledged port's budget.
    if (mode === "mixed") {
      server.setOwner("legacy", 2);
      server.setStreamView("legacy", true);
      server.notifySession("legacy", "agent/streamEvent", { sessionId: "legacy" });
    }
    const rows = Array.from({ length: cap - Number(mode === "mixed") }, (_, i) => ({
      ...row,
      sessionId: "fixture-" + i,
    }));
    manual = { ...first, versions: { [projectId]: v + 1 }, sessions: [row, ...rows] };
    await dir.flush(true);
    result(await viewer("initialize", hello));
    result(await viewer("initialize", { protocolVersions: ["2.0"], streamAck }));
    result(await viewer(list, scope));
    expect(notices).toHaveLength(cap);
    manual.sessions.push({ ...row, sessionId: "overflow" });
    await dir.flush(true);
    await dir.flush(true);
    if (streamAck) {
      result(await viewer(list, scope));
      expect(notices).toHaveLength(cap);
      if (mode === "mixed") {
        // A legacy frame crossing its own boundary must not produce a second
        // resync for the same drained port.
        server.notifySession("legacy", "agent/streamEvent", { sessionId: "legacy" });
        server.notifySession("legacy", "agent/streamEvent", { sessionId: "legacy" });
      }
      port.postMessage({
        jsonrpc: "2.0",
        method: "host/streamAck",
        params: { received: cap + Number(mode === "mixed") },
      });
      result(await viewer(list, scope));
      await dir.flush(true);
    }
    result(await viewer(list, scope));
    expect(notices.slice(cap + Number(mode === "mixed"))).toEqual([
      expect.objectContaining({ method: "host/streamResync" }),
    ]);
    notices.length = 0;
    manual = undefined;
    const next = sessionV3[sub].result.parse(result(await viewer(sub, scope)));
    result(await viewer(list, scope));
    manual = { ...first, versions: { [projectId]: v + 2 }, sessions: [{ ...row, title: "after" }] };
    await dir.flush(true);
    await dir.flush(true);
    result(await viewer(list, scope));
    expect(notices).toEqual([
      expect.objectContaining({
        method: "session-v2/session/upserted",
        params: expect.objectContaining({
          subscriptionId: next.subscriptionId,
          n: 1,
          session: manual.sessions[0],
        }),
      }),
    ]);
    result(
      await viewer("session-v2/sessions/unsubscribeDirectory", {
        hostId,
        subscriptionId: next.subscriptionId,
      }),
    );
    manual.sessions = [];
    await dir.flush(true);
    result(await viewer(list, scope));
    expect(notices).toHaveLength(1);
  });

const open = "session-v2/sessions/open";
test("MessagePort 首屏核对审批碰撞、同名子代理和仍在等待的异步问题", async () => {
  const f = await fixture();
  const { desktop, server } = f.endpoints(f.adapter, true, true);
  const old = connect(server, 3);
  const { sessionId } = f.address;
  await Promise.all([desktop("initialize", hello), old("initialize", { sessionVersions: [2] })]);
  failure(await old(open, f.address), -32600);
  const runId = "r";
  f.manager.startSessionRun(f.state, runId);
  const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
  const append = (event: object) => journal.append({ ...event, runId } as StreamEvent);
  append({ type: "session_started", sessionId, promptTokens: 0 });
  append({ type: "tool_use_start", toolCall: { id: "clash", toolName: "Tool", args: {} } });
  append({ type: "approval_requested", requestId: "clash", toolName: "Tool", action: "demo" });
  const native = new HostApprovalState(() => true, Date.now, {
    decisions: f.decisions,
    publish: () => true,
  });
  const announce = (params: object, method = "agent/approvalRequest") =>
    native.observe(
      parseWorkerLine(
        JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId, runId, ...params } }),
      ),
    );
  announce({
    requestId: "clash",
    request: { toolName: "Tool", args: {}, description: "demo" },
    recorded: true,
    item: { turnId: runId, itemId: "clash" },
  });
  for (const agentId of ["a", "b"]) {
    append({
      type: "agent_start",
      agentId,
      description: "demo",
      ...(agentId === "b" && { parentAgentId: "a" }),
    });
    append({
      type: "tool_use_start",
      agentId,
      toolCall: { id: "ask", toolName: "Ask", presentation: "question", args: { question: "?" } },
    });
    const child = { agentId, sourceSessionId: "resumed-" + agentId };
    announce({
      ...child,
      requestId: "q-" + agentId,
      request: { toolName: "__ask_user__", args: { toolCallId: "ask", question: "?" } },
    });
  }
  append({
    type: "tool_use_start",
    toolCall: { id: "async", toolName: "Ask", presentation: "question", args: { question: "?" } },
  });
  append({
    type: "tool_result",
    result: {
      id: "async",
      toolName: "Ask",
      result: "",
      question: { status: "asked", requestId: "later" },
    },
  });
  const get = async () => sessionV3[open].result.parse(result(await desktop(open, f.address)));
  const first = await get();
  expect(first.pending).toEqual({
    questions: ["a", "b"].map((id) => ({
      requestId: "q-" + id,
      turnId: runId,
      itemId: id + ":ask",
    })),
    approvals: [{ requestId: "clash", turnId: runId, itemId: "r:approval:0" }],
  });
  expect(first.session).toMatchObject({ pendingQuestions: 2, pendingApprovals: 1 });
  for (const id of ["a", "b"])
    expect(first.turns[0]?.items).toContainEqual(
      expect.objectContaining({ type: "question", itemId: id + ":ask", status: "inProgress" }),
    );
  const full = sessionV3[open].result.parse(
    result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView: "full" } })),
  );
  expect(full.pending).toEqual(first.pending);
  const read = f.adapter.readHistory;
  f.adapter.readHistory = async (command) => {
    const reply = await read(command);
    if (reply.status !== "ok") throw Error("fixture");
    const page = sessionV3[open].result.parse(reply.result);
    page.turns[0]!.items!.find((item) => item.itemId === "a:ask")!.parentItemId = "b";
    return {
      ...reply,
      result: page,
      bytes: Buffer.byteLength(JSON.stringify(page)),
    } as typeof reply;
  };
  failure(await desktop(open, f.address), -32603);
  f.adapter.readHistory = read;
  const statuses: { method: string; params: { status?: { pending: typeof first.pending } } }[] = [];
  const watch = connect(server, 9, statuses);
  result(await watch("initialize", hello));
  result(
    await watch("session-v2/sessions/subscribe", {
      ...f.address,
      incarnation: first.incarnation,
      since: first.watermark,
      view: "summary",
    }),
  );
  await watch(changes, { ...f.address, incarnation: first.incarnation, since: first.watermark });
  const latest = () =>
    statuses.filter((n) => n.method === "session-v2/session/status").at(-1)?.params.status?.pending;
  expect(latest()).toEqual(first.pending);
  announce({
    requestId: "later",
    request: {
      toolName: "__ask_user__",
      args: { toolCallId: "async", question: "?", asynchronous: true },
    },
  });
  expect((await get()).pending.questions.at(-1)).toEqual({
    requestId: "later",
    turnId: runId,
    itemId: "async",
  });
  for (let i = 0; i < 100 && latest()?.questions.length !== 3; i++) await Bun.sleep(20);
  expect(latest()?.questions.at(-1)).toEqual({
    requestId: "later",
    turnId: runId,
    itemId: "async",
  });
  announce({ requestId: "later" }, "agent/approvalResolved");
  for (let i = 0; i < 100 && latest()?.questions.length !== 2; i++) await Bun.sleep(20);
  expect(latest()).toEqual(first.pending);
  failure(await watch("initialize", { sessionVersions: [2] }), -32020);
  f.decisions.open({
    sessionId,
    generation: 1,
    runId,
    requestId: "unknown",
    kind: "question",
    toolCallId: "missing",
  });
  // 找不到条目的请求只少了自己：会话照常打开，其他请求仍可回答，目录计数保留它。
  const partial = await get();
  expect(partial.pending).toEqual(first.pending);
  expect(partial.session).toMatchObject({ pendingQuestions: 3, pendingApprovals: 1 });
});
test("首写更换流身份，默认 25 轮，长转义信封及跨页排重", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  await desktop("initialize", hello);
  const get = async (params: object = {}, id?: string) =>
    sessionV3[open].result.parse(result(await desktop(open, { ...f.address, ...params }, id)));
  const empty = await get();
  expect(empty.watermark).toBe(0);
  expect(empty.turns).toEqual([]);
  const sinceEmpty = { ...f.address, incarnation: empty.incarnation, since: 0 };
  expect(result(await desktop(changes, sinceEmpty))).toEqual({
    reset: false,
    more: false,
    next: 0,
    turns: [],
    items: [],
    removed: [],
  });
  failure(await desktop(changes, { ...sinceEmpty, since: "forged" }), -32602);
  expect((await get()).incarnation).toBe(empty.incarnation);
  for (let i = 0; i < 27; i++) f.turn("run-" + i, "文".repeat(1024));
  const first = await get();
  expect(first.incarnation).not.toBe(empty.incarnation);
  failure(await desktop(changes, sinceEmpty), -32021);
  const request = { ...sinceEmpty, incarnation: first.incarnation };
  const longId = "\u0001".repeat(162000);
  const response = await desktop(changes, request, longId);
  const delta = sessionV3[changes].result.parse(result(response));
  expect(delta).toMatchObject({ reset: false, more: true });
  const changesBytes = Buffer.byteLength(
    JSON.stringify({ jsonrpc: "2.0", id: longId, result: delta }),
  );
  console.log(JSON.stringify({ mode: "desktop", changesBytes }));
  expect(changesBytes).toBeLessThanOrEqual(1024 * 1024);
  if (!delta.reset)
    expect(result(await desktop(changes, { ...request, since: delta.next }))).toMatchObject({
      more: false,
      next: first.watermark,
    });
  expect(first.turns).toHaveLength(25);
  const next = sessionV3[turns].result.parse(
    result(await desktop(turns, { ...f.address, cursor: first.backwardsCursor })),
  );
  expect(next.data.map((t) => t.turnId)).toEqual(["run-1", "run-0"]);
  const id = "\u0001".repeat(12000);
  const page = await get({ initialTurnsPage: { limit: 20 } }, id);
  expect(
    Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result: page })),
  ).toBeLessThanOrEqual(100 * 1024);
  expect((await get({ initialTurnsPage: { limit: 10, itemsView: "full" } })).turns).toHaveLength(
    10,
  );
});

test.each(["lan", "relay"] as const)("手机 %s 实际 WS 协商、整包校验、撤权与断线", async (mode) => {
  const f = await fixture();
  for (let i = 0; i < 21; i++) f.turn("mobile-" + i, "文".repeat(800));
  const { mobile, phone, methods } = f.endpoints(f.adapter, true, true);
  const devices = new TrustedDeviceStore(join(f.base, "devices.json"));
  const secretHash = randomUUID(),
    code = randomUUID();
  const device = devices.addDevice({ name: "fixture", secretHash });
  const passcode = new AccessPasscode({ filePath: join(f.base, "gate.json") });
  passcode.set(code);
  let liveViewer = "";
  let oversized = 0;
  let corrupt = "";
  const gate = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const changesReady = Promise.withResolvers<void>();
  const host = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw Error("unexpected fallback");
    },
    sessionRead: {
      hostId: async () => f.address.hostId,
      openLive: ({ viewerId, hostId }, send, resync) => {
        liveViewer = viewerId;
        const { port1, port2 } = new MessageChannel();
        const adapt = (port: MessagePort) => ({
          send: (message: unknown) => port.postMessage(message),
          close: () => port.close(),
          listen: (fn: (v: unknown) => void, close: () => void) => {
            port.onmessage = (e) => fn(e.data);
            port.addEventListener("close", close);
          },
        });
        bindMobileLive(adapt(port1), hostId, methods.liveSource!, (params, refresh) =>
          methods.liveRead({ ...phone(viewerId), version: 3 }, params, refresh),
        );
        return connectMobileLive(adapt(port2), send, resync);
      },
      read: async (input, signal) => {
        const reply = await mobile(input.method, input.params as object, {
          ...phone(input.viewerId),
          version: input.sessionVersion,
          push: input.push,
          sessionPush: input.sessionPush,
          assertCurrent: () => signal.throwIfAborted(),
        });
        if (input.method === changes && "result" in reply) {
          if (corrupt === "shape") return { result: { ...(reply.result as object), more: true } };
          if (corrupt === "since")
            return {
              result: { reset: false, turns: [], items: [], removed: [], more: false, next: 0 },
            };
          if (corrupt === "pause") {
            changesReady.resolve();
            await gate.promise;
          }
        }
        if (input.method === open && "result" in reply) {
          const page = sessionV3[open].result.parse(reply.result);
          if (corrupt === "shape") return { result: {} };
          if (corrupt === "address") page.session.sessionId = "wrong";
          if (corrupt === "pending") {
            const turn = page.turns[0]!;
            page.session.pendingApprovals = 1;
            page.pending.approvals.push({
              requestId: "wrong",
              turnId: turn.turnId,
              itemId: turn.items![0]!.itemId,
            });
            sessionV3[open].result.parse(page);
          }
          if (corrupt === "size") {
            for (const turn of page.turns)
              for (const item of turn.items ?? [])
                if (item.type === "agentMessage") item.text = { text: "\u0001".repeat(2000) };
            sessionV3[open].result.parse(page);
            oversized = Buffer.byteLength(JSON.stringify(page));
          }
          if (corrupt === "pause") {
            read.resolve();
            await gate.promise;
          }
          return { result: page };
        }
        return reply;
      },
    },
  });
  const started = await host.start({ mode, host: "127.0.0.1", port: 0, passcode });
  cleanup.push(() => host.stop());
  const origin = mode === "relay" ? "https://remote.example.test" : started.url;
  if (mode === "relay") host.setPublicBaseUrl(origin);
  const connectPhone = async () => {
    const ws = new WebSocket(started.url.replace("http:", "ws:") + "/ws", {
      headers: { Host: new URL(origin).host, Origin: origin, "X-Access-Passcode": code },
    });
    cleanup.push(() => ws.terminate());
    await once(ws, "open");
    const exchange = async (frame: object) => {
      const next = once(ws, "message");
      ws.send(JSON.stringify(frame));
      const raw = String((await next)[0]);
      const reply = JSON.parse(raw);
      return { reply, bytes: Buffer.byteLength(raw) };
    };
    expect(
      (await exchange({ type: "auth.device", deviceId: device.id, secretHash })).reply.type,
    ).toBe("auth.ok");
    const ask = (method: string, params: object = f.address) =>
      exchange({ type: "session.v2.read", requestId: "\u0001".repeat(128), method, params });
    return { ws, ask };
  };
  const a = await connectPhone(),
    b = await connectPhone();
  const [one, two] = await Promise.all([
    a.ask("initialize", hello),
    b.ask("initialize", { sessionVersions: [2] }),
  ]);
  expect(one.reply.result.capabilities.methods).toContain(open);
  expect(two.reply.error.code).toBe(-32020);
  const [first, legacy] = await Promise.all([
    a.ask(open, { ...f.address, initialTurnsPage: { limit: 20 } }),
    b.ask(open),
  ]);
  expect(legacy.reply.error.code).toBe(-32600);
  console.log(JSON.stringify({ mode, limit: 20, wireBytes: first.bytes }));
  expect(first.bytes).toBeLessThanOrEqual(100 * 1024);
  expect(first.reply.result.turns).toHaveLength(20);
  expect(one.reply.result.capabilities.methods).toContain(changes);
  const sub = "session-v2/sessions/subscribe";
  expect(one.reply.result.capabilities.methods.includes(sub)).toBe(mode === "lan");
  expect(one.reply.result.capabilities.push).toBe(mode === "lan");
  const input = {
    ...f.address,
    incarnation: first.reply.result.incarnation,
    since: first.reply.result.watermark,
  };
  expect((await b.ask(changes, input)).reply.error.code).toBe(-32600);
  f.turn("last", "增量\n".repeat(100));
  const delta = await a.ask(changes, input);
  expect(delta.bytes).toBeLessThanOrEqual(1024 * 1024);
  console.log(JSON.stringify({ mode, changesBytes: delta.bytes }));
  expect(delta.reply.result).toMatchObject({
    reset: false,
    more: false,
    turns: [{ turnId: "last" }],
  });
  expect(
    (await a.ask(changes, { ...input, since: delta.reply.result.next })).reply.result.items,
  ).toEqual([]);
  if (mode === "relay") expect((await a.ask(sub, input)).reply.error.code).toBe(-32601);
  else {
    const packets: { method?: string; params?: { n: number; watermark?: number } }[] = [];
    a.ws.on("message", (raw) => packets.push(JSON.parse(String(raw))));
    const subscribed = (await a.ask(sub, { ...input, view: "summary" })).reply;
    const ack = sessionV3[sub].result.parse(subscribed.result);
    for (let i = 0; i < 100 && packets.at(-1)?.method !== "session-v2/synchronized"; i++)
      await Bun.sleep(20);
    expect(packets[0]).toEqual(subscribed);
    expect(packets.at(-1)?.params?.watermark).toBe(delta.reply.result.next);
    expect(packets.slice(1).map((packet) => packet.params?.n)).toEqual(
      packets.slice(1).map((_, i) => i + 1),
    );
    expect(JSON.stringify(packets)).toContain("增量");
    const runId = "phone-live";
    f.manager.startSessionRun(f.state, runId);
    const { sessionId } = f.address;
    const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
    const event = { type: "session_started" as const, runId, sessionId, promptTokens: 0 };
    const outputCursor = journal.append(event);
    methods.liveSource!.publish(sessionId, { ...event, outputCursor });
    const head = JSON.parse(Buffer.from(outputCursor, "base64url").toString()).sequence;
    for (let i = 0; i < 100 && packets.at(-1)?.params?.watermark !== head; i++) await Bun.sleep(20);
    expect(packets.at(-1)?.params?.watermark).toBe(head);
    expect(packets.some((n) => n.method === "session-v2/turn/started")).toBe(true);
    expect(JSON.stringify(packets)).not.toContain(outputCursor);
    expect(packets.slice(1).map((n) => n.params?.n)).toEqual(packets.slice(1).map((_, i) => i + 1));
    const legacyStream = (sessionId: string) =>
      host.broadcastRaw(
        JSON.stringify({ jsonrpc: "2.0", method: "agent/streamEvent", params: { sessionId } }),
      );
    legacyStream(f.address.sessionId);
    legacyStream("other");
    host.broadcastRaw(JSON.stringify({ method: "marker" }));
    for (let i = 0; i < 50 && packets.at(-1)?.method !== "marker"; i++) await Bun.sleep(5);
    expect(liveViewer).toBeTruthy();
    const capture = (ws: WebSocket) => {
      const seen: number[] = [];
      const end = Promise.withResolvers<void>();
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.method === "agent/streamEvent") seen.push(frame.params.seq);
        if (frame.method === "end") end.resolve();
      });
      return { seen, done: end.promise };
    };
    const summary = capture(a.ws),
      unnegotiated = capture(b.ws);
    const stream = (seq: number, id = sessionId) => ({
      jsonrpc: "2.0",
      method: "agent/streamEvent",
      params: { seq, sessionId: id, event: { type: "thinking_delta", text: "合成内容" } },
    });
    host.broadcastRaw(JSON.stringify(stream(1)));
    host.sendRawToViewers(new Set([liveViewer]), JSON.stringify(stream(2)));
    host.broadcastRaw(JSON.stringify(stream(4, "other")));
    host.sendRawToDevice(device.id, JSON.stringify(stream(6)));
    host.broadcastRaw(JSON.stringify({ method: "end" }));
    await Promise.all([summary.done, unnegotiated.done]);
    expect(summary.seen).toEqual([]);
    expect(unnegotiated.seen).toEqual([1, 4, 6]);
    expect(
      (
        await a.ask("session-v2/sessions/unsubscribe", {
          hostId: f.address.hostId,
          subscriptionId: ack.subscriptionId,
        })
      ).reply.result,
    ).toEqual({});
    const resumed = once(a.ws, "message");
    legacyStream(f.address.sessionId);
    host.broadcastRaw(JSON.stringify({ method: "marker" }));
    expect(JSON.parse(String((await resumed)[0]))).toEqual({ method: "marker" });
  }
  const next = await a.ask(turns, { ...f.address, cursor: first.reply.result.backwardsCursor });
  expect(next.reply.result.data.map((t: { turnId: string }) => t.turnId)).toEqual(["mobile-0"]);
  expect((await a.ask(open, { ...f.address, pending: {} })).reply.error.code).toBe(-32602);
  for (corrupt of ["address", "size", "shape", "pending"])
    expect((await a.ask(open)).reply.error.code).toBe(-32603);
  expect(oversized).toBeGreaterThan(100 * 1024);
  for (corrupt of ["shape", "since"])
    expect((await a.ask(changes, input)).reply.error.code).toBe(-32603);
  await b.ask("initialize", hello);
  corrupt = "pause";
  const pending = a.ask(open);
  const pendingChanges = b.ask(changes, input);
  await Promise.all([read.promise, changesReady.promise]);
  devices.revoke(device.id);
  gate.resolve();
  expect((await pending).reply.error.code).toBe(-32010);
  expect((await pendingChanges).reply.error.code).toBe(-32010);
  const closed = once(b.ws, "close");
  b.ws.close();
  await closed;
});

test("两类各 64 个真实等待方都可定位，再多一个不得截断", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const { sessionId } = f.address,
    runId = "batch";
  f.manager.startSessionRun(f.state, runId);
  const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
  const append = (event: object) => journal.append({ ...event, runId } as StreamEvent);
  append({ type: "session_started", sessionId, promptTokens: 0 });
  const owner = { sessionId, runId, generation: 1 };
  for (let i = 0; i < 64; i++) {
    const requestId = "approval-" + i,
      toolCallId = "call-" + i;
    append({ type: "approval_requested", requestId, toolName: "Test", action: "same" });
    append({
      type: "tool_use_start",
      toolCall: {
        id: toolCallId,
        toolName: "Ask",
        presentation: "question",
        args: { question: "same" },
      },
    });
    f.decisions.open({ ...owner, kind: "approval", recorded: true, requestId });
    f.decisions.open({ ...owner, kind: "question", requestId: "ask-" + i, toolCallId });
  }
  const read = () => desktop(open, f.address);
  const first = sessionV3[open].result.parse(result(await read()));
  expect(first.pending.approvals).toHaveLength(64);
  expect(first.pending.questions).toHaveLength(64);
  expect(first.session).toMatchObject({ pendingApprovals: 64, pendingQuestions: 64 });
  for (const kind of ["question", "approval"] as const) {
    f.decisions.open({ ...owner, kind, requestId: kind });
    failure(await read(), -32023);
    f.decisions.settle(sessionId, kind);
  }
  const actual = f.adapter.readHistory;
  let changed = false;
  f.adapter.readHistory = async (command) => {
    const reply = await actual(command);
    if (!changed) {
      changed = true;
      f.decisions.settle(sessionId, "ask-0");
      f.decisions.settle(sessionId, "approval-0");
    }
    return reply;
  };
  const next = sessionV3[open].result.parse(result(await read()));
  expect(next.session).toMatchObject({ pendingApprovals: 63, pendingQuestions: 63 });
  expect(next.pending.approvals).toEqual(first.pending.approvals.slice(1));
  expect(next.pending.questions).toEqual(first.pending.questions.slice(1));
});

test("房间未发布、缓存丢失与原始日志替换分别核验，旧流游标不可复用", async () => {
  const f = await fixture(false);
  const { desktop, server } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const read = () => desktop(open, f.address);
  failure(await read(), -32010);
  const { sessionId, projectId } = f.scope;
  expect(
    await storage().db.request("session-v2/register", {
      sessionId,
      projectId,
      createdAt: f.state.startedAt,
      source: { origin: "cli-room", runtime: "codex" },
    }),
  ).toBe(true);
  const page = async () =>
    sessionV3[open].result.parse(
      result(await desktop(open, { ...f.address, initialTurnsPage: { limit: 1 } })),
    );
  const first = await page();
  expect(first.session.source.origin).toBe("cli-room");
  expect(first.watermark).toBe(0);
  const statePath = join(f.manager.getStorageDir(), sessionId, "state.json");
  const before = readFileSync(statePath);
  f.turn("one", "demo");
  f.turn("two", "demo");
  const published = await page();
  expect(published.incarnation).not.toBe(first.incarnation);
  expect(published.backwardsCursor).toBeDefined();
  const db = sqliteDriver()!(join(codeShellHome(), "session-v2", "history-2.sqlite"));
  try {
    db.run("DELETE FROM projection_state WHERE sessionId=?", [sessionId]);
  } finally {
    db.close();
  }
  const rebuilt = await page();
  expect(rebuilt.incarnation).toBe(published.incarnation);
  expect(rebuilt.watermark).toBe(published.watermark);
  expect(rebuilt.turns).toEqual(published.turns);
  for (const name of ["output-journal.jsonl", "output-journal-head.json"]) {
    renameSync(join(f.manager.getStorageDir(), sessionId, name), join(f.base, name));
    failure(await read(), -32012);
  }
  writeFileSync(statePath, before);
  failure(await read(), -32012);
  f.turn("replacement", "fresh");
  const replacement = await page();
  expect(replacement.incarnation).not.toBe(published.incarnation);
  expect(replacement.turns.map((t) => t.turnId)).toEqual(["replacement"]);
  failure(await desktop(turns, { ...f.address, cursor: published.backwardsCursor }), -32021);
  failure(
    await desktop(changes, { ...f.address, incarnation: published.incarnation, since: 0 }),
    -32021,
  );
  const actual = f.adapter.readHistory;
  f.adapter.readHistory = async (command) => {
    const reply = await actual(command);
    server.sessionV2WorkspaceChanged(sessionId);
    return reply;
  };
  failure(
    await desktop(changes, { ...f.address, incarnation: replacement.incarnation, since: 0 }),
    -32010,
  );
  failure(await read(), -32010);
});

test("外部运行时实际轮次随私有审批抵达首屏，窗口与等待方失效后不再提供", async () => {
  const f = await fixture();
  const { desktop, server } = f.endpoints(f.adapter, true, true);
  const { sessionId } = f.address,
    runId = "original";
  result(await desktop("initialize", hello));
  f.manager.startSessionRun(f.state, runId);
  const root = f.manager.getStorageDir();
  new SessionOutputJournal(root, sessionId, runId).append({
    type: "session_started",
    sessionId,
    runId,
    promptTokens: 0,
  });
  const state = new HostApprovalState(() => true, Date.now, {
    decisions: f.decisions,
    publish: decisionEventPublisher(() => root),
  });
  const mirror = externalDecisionMirror(async (_, event) => {
    state.native["approvals/external"](event as never, { assertCurrent() {} } as never);
    return undefined as never;
  });
  const lifecycle = { turnActive: true, active: true };
  const turn = Symbol(),
    stop = new AbortController();
  const entry = {
    lifecycle,
    runtimeEpoch: 1,
    providerTurn: turn,
    toolTurnAbort: stop,
    recorder: { outputRunId: runId, hasOpenRun: true },
  };
  const capture = externalApprovalCapture(
    sessionId,
    () => entry as never,
    lifecycle as never,
    () => true,
    runProofAutoApproves,
  );
  let mode = "no-window";
  const card = {
    toolName: "demo",
    args: {},
    description: "private prompt",
    riskLevel: "low" as const,
  };
  let requestId = "";
  const approvals = new ExternalRuntimeApprovals({
    windows: () =>
      mode === "no-window"
        ? []
        : [
            {
              isDestroyed: () => false,
              webContents: {
                id: 1,
                send(channel: string, body: { requestId: string }) {
                  if (mode === "failed") throw Error("closed");
                  if (channel === "externalRuntime:approvalRequest") {
                    expect(body).not.toHaveProperty("origin");
                    requestId = body.requestId;
                  }
                },
              },
            } as never,
          ],
    approvalLog: { record() {} } as never,
    onPendingChange: mirror,
  });
  const prompt = () =>
    withExternalProviderTurn(turn, () => {
      const attempt = capture(card);
      return withExternalPrompt(sessionId, attempt, (promptOrigin) =>
        approvals.request(sessionId, card, { promptOrigin, signal: attempt.signal }),
      );
    });
  const page = async () => sessionV3[open].result.parse(result(await desktop(open, f.address)));
  expect((await prompt()).approved).toBe(false);
  mode = "failed";
  expect((await prompt()).approved).toBe(false);
  expect((await page()).pending.approvals).toEqual([]);
  mode = "available";
  const waiting = prompt();
  try {
    const first = await page();
    expect(first.pending.approvals).toEqual([{ requestId, turnId: runId, itemId: requestId }]);
    expect(JSON.stringify(first.pending)).not.toContain("private prompt");
    const notices: { method: string; params: { status?: { pending: typeof first.pending } } }[] =
      [];
    const peer = connect(server, 8, notices);
    result(await peer("initialize", hello));
    result(
      await peer("session-v2/sessions/subscribe", {
        ...f.address,
        since: first.watermark,
        incarnation: first.incarnation,
        view: "summary",
      }),
    );
    await peer(changes, { ...f.address, incarnation: first.incarnation, since: first.watermark });
    expect(notices.find((n) => n.params.status)?.params.status?.pending).toEqual(first.pending);
    expect(JSON.stringify(notices)).not.toContain("private prompt");
    entry.recorder.outputRunId = "newer";
    expect((await page()).pending.approvals).toEqual([]);
  } finally {
    stop.abort();
    await waiting;
  }
  const last = sessionV3[open].result.parse(
    result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView: "full" } })),
  );
  expect(last.turns[0]?.items).toContainEqual(
    expect.objectContaining({ type: "approval", status: "completed", decision: "cancelled" }),
  );
});

test("大日志经实际 MessagePort 冷建、排队与热开", async () => {
  let queued: Promise<number> | undefined;
  const f = await fixture(true, () => {
    if (queued) return;
    queued = new Promise<number>((resolve, reject) => {
      const start = performance.now();
      setImmediate(() =>
        storage()
          .db.request("session-v2/hostId")
          .then(() => resolve(performance.now() - start), reject),
      );
    });
  });
  const { sessionId } = f.address;
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const root = f.manager.getStorageDir();
  const body = "x".repeat(205 * 1024);
  function publish(runId: string) {
    f.manager.startSessionRun(f.state, runId);
    const journal = new SessionOutputJournal(root, sessionId, runId);
    journal.appendBatch([
      { type: "session_started", sessionId, runId, promptTokens: 0 },
      { type: "session_user_message", runId, text: "a".repeat(1000) },
    ]);
    for (let i = 0; i < 10; i++) {
      const tool = { id: runId + "-" + i, toolName: "demo" };
      journal.appendBatch([
        { type: "tool_use_start", runId, toolCall: { ...tool, args: {} } },
        { type: "tool_result", runId, result: { ...tool, result: body } },
      ]);
    }
    const text = "b".repeat(2000);
    const [, cursor] = journal.appendBatch([
      { type: "text_delta", runId, text },
      { type: "turn_complete", runId, text, reason: "completed" },
    ]);
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")).offset as number;
  }
  // The cursor covers all segments, including the sealed journal files.
  const journalBytes = Array.from({ length: 25 }, (_, i) => publish("turn-" + i)).at(-1)!;
  expect(journalBytes).toBeGreaterThanOrEqual(65 * 1024 * 1024);
  async function measure(phase: string, itemsView: "summary" | "full") {
    const limit = itemsView === "summary" ? 20 : 10;
    const id = "page";
    const start = performance.now();
    const response = await desktop(
      open,
      { ...f.address, initialTurnsPage: { itemsView, limit } },
      id,
    );
    const wireBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, ...response }));
    const ms = performance.now() - start;
    const page = sessionV3[open].result.parse(result(response));
    expect(page.turns).toHaveLength(limit === 20 ? 20 : 1);
    expect(page.backwardsCursor).toBeDefined();
    expect(wireBytes).toBeLessThanOrEqual(limit === 20 ? 100 * 1024 : 1024 * 1024);
    console.log(
      JSON.stringify({ phase, itemsView, ms, wireBytes, journalBytes, watermark: page.watermark }),
    );
    return page;
  }
  const cold = await measure("cold", "summary");
  expect(queued).toBeDefined();
  console.log(JSON.stringify({ queuedMs: await queued }));
  for (const view of ["summary", "full"] as const) {
    const hot = await measure("hot", view);
    expect(hot.watermark).toBe(cold.watermark);
    expect(hot.incarnation).toBe(cold.incarnation);
  }
  publish("next");
  const grown = await measure("incremental", "summary");
  expect(grown.turns[0]?.turnId).toBe("next");
  expect(grown.watermark).toBeGreaterThan(cold.watermark);
});

test("首屏不交付错行、虚假空页、伪造字节或水位，读中换工作目录不重试，由客户端重新打开", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const call = () => desktop(open, f.address);
  const read = f.adapter.readHistory;
  f.adapter.readHistory = async () => ({ status: "unavailable" });
  failure(await call(), -32603);
  f.adapter.readHistory = read;
  const id = "\u0001".repeat(17000);
  failure(await desktop(open, f.address, id), -32023);
  f.turn("one", "demo");
  for (const field of ["empty", "bytes", "row", "watermark", "pending"]) {
    f.adapter.readHistory = async (command) => {
      const reply = await read(command);
      if (reply.status !== "ok") throw Error("fixture");
      if (field === "empty") return { status: "empty" };
      const page = sessionV3[open].result.parse(reply.result);
      if (field === "row") page.session.title = "wrong session";
      if (field === "watermark") page.watermark++;
      if (field === "pending")
        page.pending.questions.push({ requestId: "x", turnId: "one", itemId: "x" });
      return {
        status: "ok",
        result: page,
        bytes: Buffer.byteLength(JSON.stringify(page)) + Number(field === "bytes"),
      } as typeof reply;
    };
    failure(await call(), -32603);
  }
  let reads = 0;
  f.adapter.readHistory = async (command) => {
    reads++;
    const reply = await read(command);
    f.switchWorkspace();
    return reply;
  };
  failure(await call(), -32021);
  expect(reads).toBe(1);
});

test("首条输出在空页返回途中发布，拒绝交付旧身份的零水位", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const empty = sessionV3[open].result.parse(result(await desktop(open, f.address)));
  const original = f.adapter.readHistory;
  f.adapter.readHistory = async (command) => {
    const response = await original(command);
    if (command.read === "sessions/changes") f.turn("first", "新输出");
    return response;
  };
  failure(
    await desktop(changes, { ...f.address, incarnation: empty.incarnation, since: 0 }),
    -32021,
  );
});
