import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeShellHome, SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { once } from "node:events";
import { WebSocket } from "ws";
import {
  AccessPasscode,
  RemoteHostManager,
  TrustedDeviceStore,
} from "@cjhyy/code-shell-server/mobile-remote";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { openStateStorage, sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  type MobileHostReadMethod,
  type MobileSessionReadReply,
  sessionHistoryEnvelopeBytes,
  sessionReadMethods,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";
import { randomUUID } from "node:crypto";
import { parseWorkerLine } from "../worker-line.js";
import { HostApprovalState } from "./approval-state.js";
import {
  externalApprovalCapture,
  withExternalPrompt,
  withExternalProviderTurn,
} from "../external-runtime-approval-turn.js";
import { ExternalRuntimeApprovals } from "../external-runtime-approvals.js";
import { externalDecisionMirror } from "../../shared/pending-approvals.js";
import {
  decisionEventPublisher,
  SessionLiveDecisions,
  SessionDirectoryService,
} from "@cjhyy/code-shell-host/session-v2";
import type { SessionHistoryReadCommand } from "@cjhyy/code-shell-host/session-v2";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import type { RpcResponse } from "../../shared/desktop-host-protocol.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { getProjectStore } from "../project-store.js";
import { HostRevokedError } from "./authority.js";
import { DesktopHostServer, MAX_UNACKED_STREAM_FRAMES } from "./server.js";
import {
  sessionV2Methods,
  type SessionReadAuthority,
  type SessionV2Storage,
} from "./session-v2-methods.js";

const projects = "session-v2/projects/list";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
const history = [turns, items, read] as const;
const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

function connect(
  server: DesktopHostServer,
  webContentsId: number,
  notices: unknown[] = [],
  bindPort?: (port: MessagePort) => void,
) {
  const { port1, port2 } = new MessageChannel();
  cleanup.push(() => {
    port1.close();
    port2.close();
  });
  server.bind(
    { webContentsId, frameGeneration: 1, frameToken: "fixture", windowKind: "workbench" },
    {
      on(event, listener) {
        port1.addEventListener(event, (e) =>
          listener({ data: "data" in e ? e.data : undefined, ports: [] }),
        );
      },
      start: () => port1.start(),
      close: () => port1.close(),
      postMessage: (message) => port1.postMessage(message),
    },
  );
  bindPort?.(port2);
  let next = 0;
  return async (
    method: string,
    params: object,
    id: string | number = ++next,
  ): Promise<MobileSessionReadReply> => {
    const reply = await new Promise<RpcResponse>((resolve) => {
      port2.onmessage = ({ data }) => {
        if ("method" in data) notices.push(data);
        else resolve(data);
      };
      port2.postMessage({ jsonrpc: "2.0", method, params, id });
    });
    expect(reply.jsonrpc).toBe("2.0");
    expect(reply.id).toBe(id);
    if (reply.error) expect(reply).not.toHaveProperty("result");
    return reply.error ? { error: reply.error } : { result: reply.result };
  };
}

async function openBackend() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "history-index-")));
  const taskInboxDirectory = join(base, "tasks");
  const historyDirectory = join(codeShellHome(), "session-v2");
  mkdirSync(taskInboxDirectory);
  const sessions = new SessionManager().getStorageDir();
  const storage = openStateStorage(sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: { taskInboxDirectory, historyDirectory },
  });
  const db = await storage;
  expect(db.mode).toBe("sqlite");
  const index = createSessionIndex(sessions, {
    storage,
    historyDirectory,
    maintenanceUrl: new URL("./session-index-maintenance-worker.ts", import.meta.url),
  });
  const hostId = await db.request<string>("session-v2/hostId");
  if (!hostId) throw new Error("缺少测试 Host");
  return { db, index, hostId, base };
}

let backend: Awaited<ReturnType<typeof openBackend>>;
beforeAll(async () => {
  backend = await openBackend();
});
afterAll(async () => {
  await backend.index.close();
  await backend.db.close();
  rmSync(backend.base, { recursive: true, force: true });
});

async function fixture(register = true, onRepair?: () => void) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "history-methods-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const worktree = join(base, "worktree");
  mkdirSync(main);
  mkdirSync(worktree);
  const store = getProjectStore();
  const { id: projectId, primaryRootId: rootId } = await store.createFromPath(main);
  cleanup.push(() => store.remove(projectId));
  const manager = new SessionManager();
  const { state } = manager.create(main, "fixture", "fixture");
  const { sessionId, startedAt: createdAt } = state;
  const sessions = manager.getStorageDir();
  cleanup.push(() => rmSync(join(sessions, sessionId), { recursive: true, force: true }));
  manager.saveStateOrUpdateFields(state, {
    project: { projectId, mainRootId: rootId },
    sessionV2CreatedAt: createdAt,
  });
  const { db, index, hostId } = backend;
  if (register)
    expect(
      await db.request<boolean>("session-v2/register", { sessionId, projectId, createdAt }),
    ).toBe(true);
  const address = { hostId, sessionId };
  const scope = { ...address, projectId };
  const commands: SessionHistoryReadCommand[] = [];
  const calls = { legacy: 0, registrations: 0 };
  const forbidden = async (): Promise<never> => {
    calls.legacy++;
    throw new Error("历史读取不得回退、恢复或写入");
  };
  cleanup.push(() => {
    expect(calls.legacy).toBe(0);
  });
  const adapter = {
    hostId: async () => hostId,
    async registeredProject(id) {
      calls.registrations++;
      const row = await db.request<{ projectId: string | null }>(
        "session-v2/registeredProject",
        id,
      );
      return row?.projectId ?? null;
    },
    async historyIdentity(...args) {
      return db.request<string>("session-v2/historyIdentity", args);
    },
    async readHistory(command) {
      commands.push(command);
      return index.readHistory(command);
    },
    list: async (...args) => db.request("session-v2/list", args),
    output: forbidden,
    item: forbidden,
    attachment: forbidden,
    recoverMobileProject: forbidden,
    inputReservation: forbidden,
    inputEvidence: forbidden,
  } satisfies SessionV2Storage;
  const grants = async () => [
    {
      id: projectId,
      name: "项目",
      revision: 1,
      roots: [{ id: rootId, path: main, identity: "fixture" }],
    },
  ];
  const capture = async (
    target: { sessionId: string; projectId: string },
    requireUnarchived = false,
  ) => {
    const current = await mobileSessionCommandAuthority(target.sessionId, requireUnarchived);
    if (current.projectId !== target.projectId) throw new HostRevokedError();
    return {
      ...current,
      assertCurrent() {
        try {
          current.assertCurrent();
        } catch {
          throw new HostRevokedError();
        }
      },
    };
  };
  const decisions = new SessionLiveDecisions({ publish: () => true });
  const fence = new OutputHistoryFence();
  function endpoints(source: SessionV2Storage = adapter, workspace = true, directory = false) {
    const service = new SessionDirectoryService({
      hostId: source.hostId,
      project: source.registeredProject,
      request: (command) => db.request("session-v2/directory", command),
      repair: async (ids) => {
        const drain = index.projectDirectory?.(ids);
        onRepair?.();
        await drain;
      },
    });
    const methods = sessionV2Methods(
      source,
      grants,
      (ctx, id) => server.allowsSessionV2Read(id, ctx.identity.webContentsId),
      fence,
      (): number => server.sessionV2VisibilityRevision(),
      undefined,
      workspace ? capture : undefined,
      undefined,
      directory
        ? {
            service,
            reserve: (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
            visibility: (): number => server.sessionV2VisibilityRevision(),
            decisions,
            live: (id) => decisions.counts(id),
            external: async () => [],
          }
        : undefined,
    );
    const server = new DesktopHostServer("fixture", new Map(), undefined, methods);
    const phone = (device = "a"): SessionReadAuthority => ({
      key: "mobile:" + device,
      principal: "mobile:" + device,
      projects: grants,
      capture: workspace ? capture : undefined,
      visible: () => true,
      assertCurrent() {},
    });
    const mobile = (method: MobileHostReadMethod, params: object, authority = phone()) =>
      methods.mobileRead(method, params, authority);
    return { server, phone, mobile, methods, desktop: connect(server, 1) };
  }
  function turn(runId: string, text: string) {
    manager.startSessionRun(state, runId);
    const journal = new SessionOutputJournal(sessions, sessionId, runId);
    const events: StreamEvent[] = [
      { type: "session_started", sessionId, promptTokens: 0 },
      { type: "session_user_message", sessionId, clientMessageId: "ask-" + runId, text: "问题" },
      { type: "text_delta", text },
      { type: "turn_complete", reason: "completed", text },
    ];
    for (const event of events) journal.append({ ...event, runId });
  }
  const switchWorkspace = () =>
    manager.setSessionWorkspace(sessionId, {
      root: worktree,
      kind: "worktree",
      worktree: { path: worktree, branch: "fixture", baseRef: "main", createdBy: "codeshell" },
    });
  return {
    ...endpoints(),
    decisions,
    state,
    endpoints,
    adapter,
    address,
    scope,
    base,
    main,
    rootId,
    turn,
    switchWorkspace,
    commands,
    calls,
    manager,
  };
}

function result(reply: MobileSessionReadReply) {
  expect(reply).toEqual({ result: expect.anything() });
  if ("error" in reply) throw new Error(reply.error.message);
  return reply.result;
}

function failure(reply: MobileSessionReadReply, code: number) {
  expect(reply).toEqual({ error: { code, message: expect.any(String) } });
  if ("error" in reply) expect(Buffer.byteLength(reply.error.message)).toBeLessThan(80);
}

test("同一 Host 的桌面端口和手机只公布三种历史读，独立的 v2 端口仍能列目录", async () => {
  const f = await fixture();
  const v2 = connect(f.server, 2);
  const legacy = result(await v2("initialize", { sessionVersions: [2] }));
  expect(legacy).toMatchObject({
    sessionVersion: 2,
    capabilities: { methods: sessionReadMethods },
  });
  for (const call of [f.desktop, f.mobile]) {
    const selected = sessionV3.initialize.result.parse(result(await call("initialize", hello)));
    expect(selected).toEqual({
      sessionVersion: 3,
      hostId: f.address.hostId,
      capabilities: {
        methods: [projects, ...history],
        push: false,
        maxTurnsPage: 100,
        maxItemsPage: 200,
        inputReceipts: true,
        ordinaryInput: true,
      },
    });
  }
  for (const method of history) failure(await v2(method, f.address), -32601);
  const listing = { hostId: f.address.hostId, projectId: f.scope.projectId };
  expect(result(await v2("session-v2/sessions/list", listing))).toMatchObject({
    sessions: [{ sessionId: f.address.sessionId }],
  });
  for (const method of [
    "sessions/open",
    "sessions/list",
    "sessions/changes",
    "sessions/subscribe",
    "sessions/subscribeDirectory",
    "sessions/readOutput",
    "sessions/readItem",
    "resolve",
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
      for (const method of history) failure(await call(method, f.address), -32601);
    }
  }
  const mobileOnly = await noWorkspace.mobile("initialize", hello, f.phone());
  expect(result(mobileOnly)).toMatchObject({ capabilities: { methods: [projects, ...history] } });
  expect(result(await noWorkspace.mobile(turns, f.address, f.phone()))).toEqual({ data: [] });
  failure(await f.mobile(turns, f.address, noWorkspace.phone()), -32601);
  expect(f.commands).toHaveLength(1);
});

test("非法参数和伪造的可信字段在查询登记或读取存储前被拒绝", async () => {
  const f = await fixture();
  const cases: [MobileHostReadMethod, object][] = [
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

test("未登记的可恢复会话不读不补，隐藏、越权或登记失效也不读", async () => {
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
  f.server.setOwner(f.address.sessionId, 2);
  for (const method of history) {
    const params = { ...f.address, ...(method === read && { turnId: "t", itemIds: ["i"] }) };
    failure(await f.desktop(method, params), -32010);
    failure(
      await f.mobile(method, params, { ...f.phone(), historyVisible: async () => false }),
      -32010,
    );
  }
  f.server.setOwner(f.address.sessionId, null);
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
  expect(result(b)).toMatchObject({ sessionVersion: 2 });
  const [v3, v2] = await Promise.all([
    desktop(list, { hostId, projectId }),
    old(list, { hostId, projectId }),
  ]);
  expect(result(v2)).toMatchObject({ sessions: [{ source: "native" }] });
  expect(result(v3)).toMatchObject({
    sessions: [{ kind: "work", titleSource: "sessionId", settings: {} }],
  });
  const key = { ...f.address, operationId: "same" };
  failure(await old(meta, { ...key, pinned: true }), -32601);
  expect(await desktop("initialize", { sessionVersions: [4] })).toMatchObject({
    error: { code: -32020, data: { supportedSessionVersions: [2, 3] } },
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
  failure(await mobile(settings, { ...key, permission: null }, viewer), -32022);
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
  result(await desktop("initialize", { sessionVersions: [2] }));
  expect(result(await desktop(list, { hostId, projectId }))).toMatchObject({
    sessions: [{ source: "native" }],
  });
});

test("桌面订阅由端口持有，确认后读列表，连续握手不丢通知，降级结束订阅", async () => {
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
  result(await viewer("initialize", { sessionVersions: [2] }));
  result(await desktop(meta, { ...f.address, operationId: "b", pinned: false }));
  await Bun.sleep(500);
  expect(notices).toHaveLength(1);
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
  failure(await old(open, f.address), -32601);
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
  announce({ requestId: "later" }, "agent/approvalResolved");
  f.decisions.open({
    sessionId,
    generation: 1,
    runId,
    requestId: "unknown",
    kind: "question",
    toolCallId: "missing",
  });
  expect(await desktop(open, f.address)).toHaveProperty("error");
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
  expect((await get()).incarnation).toBe(empty.incarnation);
  for (let i = 0; i < 27; i++) f.turn("run-" + i, "文".repeat(1024));
  const first = await get();
  expect(first.incarnation).not.toBe(empty.incarnation);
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
  const { mobile, phone } = f.endpoints(f.adapter, true, true);
  const devices = new TrustedDeviceStore(join(f.base, "devices.json"));
  const secretHash = randomUUID(),
    code = randomUUID();
  const device = devices.addDevice({ name: "fixture", secretHash });
  const passcode = new AccessPasscode({ filePath: join(f.base, "gate.json") });
  passcode.set(code);
  let oversized = 0;
  let corrupt = "";
  const gate = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const host = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw Error("unexpected fallback");
    },
    sessionRead: {
      hostId: async () => f.address.hostId,
      read: async (input, signal) => {
        const reply = await mobile(input.method, input.params as object, {
          ...phone(input.viewerId),
          version: input.sessionVersion,
          push: input.push,
          assertCurrent: () => signal.throwIfAborted(),
        });
        if (input.method === open && "result" in reply) {
          const page = sessionV3[open].result.parse(reply.result);
          if (corrupt === "shape") return { result: {} };
          if (corrupt === "address") page.session.sessionId = "wrong";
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
  expect(two.reply.result.capabilities.methods).not.toContain(open);
  const [first, legacy] = await Promise.all([
    a.ask(open, { ...f.address, initialTurnsPage: { limit: 20 } }),
    b.ask(open),
  ]);
  expect(legacy.reply.error.code).toBe(-32601);
  console.log(JSON.stringify({ mode, limit: 20, wireBytes: first.bytes }));
  expect(first.bytes).toBeLessThanOrEqual(100 * 1024);
  expect(first.reply.result.turns).toHaveLength(20);
  const next = await a.ask(turns, { ...f.address, cursor: first.reply.result.backwardsCursor });
  expect(next.reply.result.data.map((t: { turnId: string }) => t.turnId)).toEqual(["mobile-0"]);
  expect((await a.ask(open, { ...f.address, pending: {} })).reply.error.code).toBe(-32602);
  for (corrupt of ["address", "size", "shape"])
    expect((await a.ask(open)).reply.error.code).toBe(-32603);
  expect(oversized).toBeGreaterThan(100 * 1024);
  corrupt = "pause";
  const pending = a.ask(open);
  await read.promise;
  devices.revoke(device.id);
  gate.resolve();
  expect((await pending).reply.error.code).toBe(-32010);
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
    await backend.db.request("session-v2/register", {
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
  const db = sqliteDriver()!(join(codeShellHome(), "session-v2", "history-1.sqlite"));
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
  const actual = f.adapter.readHistory;
  f.adapter.readHistory = async (command) => {
    const reply = await actual(command);
    server.sessionV2WorkspaceChanged(sessionId);
    return reply;
  };
  failure(await read(), -32010);
});

test("外部运行时实际轮次随私有审批抵达首屏，窗口与等待方失效后不再提供", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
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
        backend.db
          .request("session-v2/hostId")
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

test("首屏不交付错行、虚假空页、伪造字节或水位，读中换授权不会重试", async () => {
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
  failure(await call(), -32010);
  expect(reads).toBe(1);
});
