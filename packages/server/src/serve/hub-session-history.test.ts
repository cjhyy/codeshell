import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { WebSocket } from "ws";
import { installFixtureNetworkGuard } from "../../../../tests/helpers/network-fixture.js";

const changes = "session-v2/sessions/changes";
const turns = "session-v2/turns/list";
const items = "session-v2/items/list";
const read = "session-v2/items/read";
const projects = "session-v2/projects/list";
const sessionId = "hub-history";
const turnId = "first-turn";
const itemId = "user-input";
const attachmentPath = "/api/v1/session-attachments/content";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// 先准备登记，再将目录交给 Hub。历史库只由它自己的业务线程打开。
async function fixture(extraSessions: string[] = []) {
  const guard = installFixtureNetworkGuard();
  cleanups.push(guard.restore);
  const { SessionManager } = await import("@cjhyy/code-shell-core");
  const { SessionOutputJournal, historyAttachmentInput } =
    await import("@cjhyy/code-shell-core/internal");
  const { sessionV3, sessionItemLimits } = await import("@cjhyy/code-shell-core/session-v2");
  const { SessionV2Directory } = await import("@cjhyy/code-shell-host/session-v2");
  const { environmentIdentity } = await import("../environment-identity.js");
  const { stageFileBytes } = await import("../attachment-service.js");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-history-")));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  const dataDir = join(dir, "data");
  const cwd = join(dir, "workspace");
  const workerDataRoot = join(dir, "runtime");
  const root = join(workerDataRoot, "sessions");
  const historyDirectory = join(dataDir, "session-v2");
  mkdirSync(cwd);
  mkdirSync(root, { recursive: true });
  const projectId = await environmentIdentity(dataDir);
  const { dev, ino } = statSync(cwd, { bigint: true });
  const identity = JSON.stringify([cwd, String(dev), String(ino)]);
  const rootId = createHash("sha256").update(identity).digest("hex");
  const sessions = new SessionManager(root);
  const directory = new SessionV2Directory(historyDirectory, root);
  const { hostId } = directory;
  const at = { hostId, sessionId };
  const create = (id: string, project = projectId, mainRootId = rootId, path = cwd) => {
    const { state } = sessions.create(path, "fixture", "fixture", id);
    sessions.saveStateOrUpdateFields(state, {
      project: { projectId: project, mainRootId },
      sessionV2CreatedAt: state.startedAt,
    });
    return { sessionId: id, projectId: project, createdAt: state.startedAt };
  };
  try {
    for (const row of [
      create(sessionId),
      ...extraSessions.map((id) => create(id)),
      create("wrong-project", "another"),
      create("wrong-root", projectId, "another"),
      create("wrong-cwd", projectId, rootId, dir),
    ])
      assert.ok(directory.register(row));
    create("unregistered");
    const key = { hostId, projectId, sessionId: "draft", operationId: "op", inputId: "input" };
    const workspace = { rootId, identity };
    const draft = directory.inputReservation(
      key,
      [rootId],
      "hub:admin",
      "digest",
      true,
      workspace,
      [workspace],
      { allowFresh: true },
    );
    assert.ok(draft?.kind === "reserved");
    create("draft");
    appendFileSync(
      join(root, "draft", "transcript.jsonl"),
      JSON.stringify({
        type: "message",
        id: "draft-row",
        data: {
          role: "user",
          content: "草稿",
          clientMessageId: key.inputId,
          sessionInputToken: draft.token,
        },
      }) + "\n",
    );
  } finally {
    directory.close();
  }
  const bytes = Buffer.from("仅用于测试的附件");
  const file = await stageFileBytes({ cwd, sessionId, name: "资料.txt", bytes, origin: "picker" });
  const address = { ...at, turnId, itemId, attachmentId: file.id };
  const publish = (text: string, runId = turnId, model?: string) => {
    sessions.startSessionRun(sessions.readSessionState(sessionId)!, runId);
    const journal = new SessionOutputJournal(root, sessionId, runId);
    journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
    if (model) journal.append({ type: "turn_model", id: model, effort: "high", runId });
    journal.append({
      type: "session_user_message",
      runId,
      sessionId,
      clientMessageId: itemId,
      text: "内部输入",
      historyAttachments: historyAttachmentInput([file], sessionId, "问题"),
    });
    journal.append({ type: "text_delta", text, runId });
    return journal.append({ type: "turn_complete", text, reason: "completed", runId });
  };
  const move = () => {
    renameSync(cwd, join(dir, "previous"));
    mkdirSync(cwd);
  };
  return {
    dir,
    dataDir,
    cwd,
    root,
    workerDataRoot,
    historyDirectory,
    historyFile: join(historyDirectory, "history-2.sqlite"),
    projectId,
    sessions,
    at,
    hostId,
    file,
    address,
    bytes,
    publish,
    move,
    guard,
    sessionV3,
    sessionItemLimits,
  };
}

interface Packet {
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

async function loopback(
  worker?: string,
  extraSessions?: string[],
  {
    prepare,
    log,
  }: {
    prepare?: (f: Awaited<ReturnType<typeof fixture>>) => void;
    log?: (event: string, data?: Record<string, unknown>) => void;
  } = {},
) {
  const f = await fixture(extraSessions);
  prepare?.(f);
  const { startHeadlessServer } = await import("./headless-server.js");
  const workerEntryPath = join(f.dir, "synthetic.cjs");
  if (worker) writeFileSync(workerEntryPath, worker);
  const server = await startHeadlessServer({
    authMode: "hub",
    host: "127.0.0.1",
    port: 0,
    cwd: f.cwd,
    dataDir: f.dataDir,
    workerDataRoot: f.workerDataRoot,
    workerEntryPath,
    log,
  });
  cleanups.push(() => server.close());
  const origin = server.url;
  f.guard.allowOrigin(origin);
  const setup = await fetch(origin + "/api/v1/auth/setup", {
    method: "POST",
    redirect: "error",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      token: server.bootstrapToken,
      username: "admin",
      password: "synthetic-password-only",
      deviceName: "test",
    }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie")!.split(";", 1)[0]!;
  let sequence = 0;
  async function connect() {
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws", {
      headers: { origin, cookie },
    });
    cleanups.push(() => ws.terminate());
    await once(ws, "open");
    const ask = (method: string, params: unknown, id: string | number | null = ++sequence) =>
      new Promise<Packet>((resolve, reject) => {
        const closed = () => reject(Error("Hub 在应答前断开连接 " + method));
        const receive = (line: unknown) => {
          const reply: Packet = JSON.parse(String(line));
          if (reply.id !== id && reply.id !== null) return;
          ws.off("close", closed);
          ws.off("message", receive);
          resolve(reply);
        };
        ws.once("close", closed);
        ws.on("message", receive);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    const hello = (version = 3) => ask("initialize", { sessionVersions: [version] });
    return { ws, ask, hello };
  }
  const tab = await connect();
  const headers = { origin, cookie };
  const get = (
    query: Record<string, string> | URLSearchParams = f.address,
    requestHeaders: Record<string, string> = headers,
  ) =>
    fetch(origin + attachmentPath + "?" + new URLSearchParams(query), {
      headers: requestHeaders,
      redirect: "error",
    });
  return { ...f, ...tab, server, headers, get, connect };
}

test("同一登录的两条连接分别授权，完整连接提供五种历史读，失败握手不覆盖上次成功", async () => {
  const f = await loopback();
  const old = await f.connect();
  assert.equal((await old.hello(2)).error?.code, -32020);
  assert.equal((await f.ask(items, f.at)).error?.code, -32601);
  assert.equal((await f.hello(1)).error?.code, -32020);
  assert.equal((await f.ask(items, f.at)).error?.code, -32601);
  const hello = f.sessionV3.initialize.result.parse((await f.hello()).result);
  assert.deepEqual(hello.capabilities, {
    methods: [
      projects,
      "session-v2/sessions/open",
      turns,
      items,
      read,
      changes,
      "session-v2/sessions/list",
      "session-v2/sessions/updateSettings",
      "session-v2/sessions/updateMeta",
      "session-v2/sessions/subscribeDirectory",
      "session-v2/sessions/unsubscribeDirectory",
      "session-v2/sessions/subscribe",
      "session-v2/sessions/unsubscribe",
    ],
    maxTurnsPage: 100,
    maxItemsPage: 200,
    push: true,
  });
  assert.equal((await f.hello(1)).error?.code, -32020);
  for (const method of [turns, items, read])
    assert.equal((await old.ask(method, f.at)).error?.code, -32601);
  assert.equal((await old.ask("initialize", { sessionVersions: [3] }, null)).error?.code, -32600);
  const open = "session-v2/sessions/open";
  await old.hello(2);
  const [legacy, first] = await Promise.all([old.ask(open, f.at), f.ask(open, f.at)]);
  assert.equal(legacy.error?.code, -32601);
  const empty = f.sessionV3[open].result.parse(first.result);
  assert.equal(empty.watermark, 0);
  assert.deepEqual(empty.turns, []);
  assert.equal(empty.session.sessionId, sessionId);
  assert.deepEqual(empty.pending, { questions: [], approvals: [] });
  const poll = { ...f.at, incarnation: empty.incarnation, since: 0 };
  assert.equal((await old.ask(changes, poll)).error?.code, -32601);
  assert.equal((await f.ask(changes, f.at)).error?.code, -32602);
  assert.deepEqual((await f.ask(changes, poll)).result, {
    reset: false,
    more: false,
    next: 0,
    turns: [],
    items: [],
    removed: [],
  });
  for (const name of ["subscribe", "unsubscribe"]) {
    assert.equal((await f.ask("session-v2/sessions/" + name, f.at)).error?.code, -32602);
    assert.equal((await old.ask("session-v2/sessions/" + name, f.at)).error?.code, -32600);
  }
  for (const method of [turns, items])
    assert.deepEqual((await f.ask(method, f.at)).result, { data: [] });
  const key = { ...f.at, turnId, itemIds: [itemId, itemId] };
  assert.deepEqual((await f.ask(read, key)).result, { data: [], missing: key.itemIds });
  assert.deepEqual(
    (
      await f.ask(read, {
        ...key,
        itemIds: [itemId],
        range: { field: "text", offset: 0, length: 1 },
      })
    ).result,
    { data: [], missing: [itemId], range: { status: "missing" } },
  );
  assert.equal((await f.hello(2)).error?.code, -32020);
  assert.deepEqual((await f.ask(items, f.at)).result, { data: [] });
  assert.equal(f.server.bridge.hasChild(), false);
});

test("目录库读不出来时 Hub 照常启动，会话重新列出并能打开，原文件留底", async () => {
  const damaged = Buffer.alloc(40_960, "not a database");
  const restored: unknown[] = [];
  const f = await loopback(undefined, ["second"], {
    prepare({ publish, historyDirectory }) {
      publish("已有的回答");
      writeFileSync(join(historyDirectory, "directory.sqlite"), damaged);
    },
    log: (event, data) => event === "session-directory.restore" && restored.push(data),
  });
  while (!restored.length) await new Promise((resolve) => setTimeout(resolve, 10));
  const { hostId } = f.sessionV3.initialize.result.parse((await f.hello()).result);
  const list = "session-v2/sessions/list";
  const { sessions } = f.sessionV3[list].result.parse(
    (await f.ask(list, { hostId, projectId: f.projectId })).result,
  );
  const ids = sessions.map((session) => session.sessionId).sort();
  assert.deepEqual(ids, ["draft", sessionId, "second", "unregistered"]);
  const open = "session-v2/sessions/open";
  const { turns } = f.sessionV3[open].result.parse(
    (await f.ask(open, { hostId, sessionId })).result,
  );
  assert.deepEqual(
    turns.map((turn) => turn.turnId),
    [turnId],
  );
  const [kept, ...others] = readdirSync(f.historyDirectory).filter((name) =>
    name.startsWith("quarantine-"),
  );
  assert.deepEqual(others, []);
  assert.deepEqual(readFileSync(join(f.historyDirectory, kept!, "directory.sqlite")), damaged);
  assert.deepEqual(restored, [
    { restored: 7, refused: [], legacy: 0, replaced: true, first: true, more: false },
  ]);
});

test("同一个 Hub 只向版本 4 的连接给出本轮模型", async () => {
  const f = await loopback();
  f.publish("回答", turnId, "answered");
  const newer = await f.connect();
  const open = "session-v2/sessions/open";
  for (const [peer, version] of [
    [f, 3],
    [newer, 4],
  ] as const) {
    assert.equal((await peer.hello(version)).result?.sessionVersion, version);
    const model = version === 4 ? { id: "answered", effort: "high" } : undefined;
    const opened = f.sessionV3[open].result.parse((await peer.ask(open, f.at)).result);
    assert.deepEqual(opened.turns[0]?.model, model);
    const listed = f.sessionV3[turns].result.parse((await peer.ask(turns, f.at)).result);
    assert.deepEqual(listed.data[0]?.model, model);
  }
});

test("已登记会话经业务线程读取，追加、双连接续页、缺项及跨预览的 UTF-8 范围", async () => {
  const f = await loopback();
  const other = await f.connect();
  await f.hello();
  await other.hello();
  const statePath = join(f.root, sessionId, "state.json");
  const unpublished = readFileSync(statePath);
  const offset = f.sessionItemLimits.largeField;
  f.publish("a".repeat(offset) + "界🌱");
  const first = await f.ask(items, { ...f.at, limit: 1 });
  assert.equal(first.error, undefined);
  const page = f.sessionV3[items].result.parse(first.result);
  assert.equal(page.data[0]?.itemId, itemId);
  assert.ok(page.nextCursor);
  const next = f.sessionV3[items].result.parse(
    (await other.ask(items, { ...f.at, cursor: page.nextCursor })).result,
  );
  const agent = next.data[0]!;
  assert.equal(agent.type, "agentMessage");
  const detail = { ...f.at, turnId, itemIds: [agent.itemId] };
  const batch = f.sessionV3[read].result.parse(
    (await f.ask(read, { ...detail, itemIds: ["missing", agent.itemId, "missing", agent.itemId] }))
      .result,
  );
  assert.deepEqual(batch, { data: [agent, agent], missing: ["missing", "missing"] });
  const range = { field: "text", offset, length: 3 };
  const slice = f.sessionV3[read].result.parse((await f.ask(read, { ...detail, range })).result);
  assert.deepEqual(slice.range, {
    field: "text",
    offset,
    status: "ok",
    text: "界",
    totalLength: offset + 7,
    end: false,
  });
  assert.equal(
    (await f.ask(read, { ...detail, range: { ...range, offset: offset + 1 } })).error?.code,
    -32602,
  );
  f.publish("追加", "second");
  const open = "session-v2/sessions/open";
  const escaped = "\u0001".repeat(9000);
  const packet = await f.ask(open, { ...f.at, initialTurnsPage: { limit: 1 } }, escaped);
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= 100 * 1024);
  const recent = f.sessionV3[open].result.parse(packet.result);
  const poll = { ...f.at, incarnation: recent.incarnation, since: 0 };
  const delta = await f.ask(changes, { ...poll, limit: 1 }, escaped);
  const wire = Buffer.byteLength(JSON.stringify(delta));
  console.log(JSON.stringify({ mode: "hub", changesBytes: wire }));
  assert.ok(wire <= 1024 * 1024);
  // The cursor is randomized but fixed-width. Leave room for exactly one
  // projected row, including its cursor and the escaped JSON-RPC envelope.
  const exact = escaped + "x".repeat(f.sessionItemLimits.pageBytes - wire);
  const boundary = await f.ask(changes, { ...poll, limit: 1 }, exact);
  assert.equal(boundary.error, undefined);
  assert.equal(Buffer.byteLength(JSON.stringify(boundary)), f.sessionItemLimits.pageBytes);
  assert.equal((await f.ask(changes, { ...poll, limit: 1 }, exact + "x")).error?.code, -32023);
  console.log(
    JSON.stringify({
      mode: "hub",
      changesBoundary: Buffer.byteLength(JSON.stringify(boundary)),
      resultBytes: Buffer.byteLength(JSON.stringify(boundary.result)),
    }),
  );
  const start = f.sessionV3[changes].result.parse(delta.result);
  assert.ok(!start.reset && start.more);
  const nextChanges = { ...poll, since: start.next };
  const tail = f.sessionV3[changes].result.parse((await other.ask(changes, nextChanges)).result);
  assert.ok(!tail.reset && !tail.more);
  assert.equal(tail.next, recent.watermark);
  assert.equal(tail.items.length + start.items.length, 4);
  for (const text of ["内部输入", "attachmentRefs", f.file.absPath, f.file.sha256])
    assert.ok(!JSON.stringify([start, tail]).includes(text));
  assert.equal(recent.turns[0]?.turnId, "second");
  assert.ok(recent.backwardsCursor);
  const continuation = f.sessionV3[turns].result.parse(
    (await other.ask(turns, { ...f.at, cursor: recent.backwardsCursor })).result,
  );
  assert.deepEqual(
    continuation.data.map((turn) => turn.turnId),
    [turnId],
  );
  const latest = f.sessionV3[turns].result.parse(
    (await f.ask(turns, { ...f.at, limit: 1 })).result,
  );
  assert.deepEqual(
    latest.data.map((t) => t.turnId),
    ["second"],
  );
  assert.ok(latest.nextCursor);
  const older = f.sessionV3[turns].result.parse(
    (await other.ask(turns, { ...f.at, cursor: latest.nextCursor })).result,
  );
  assert.deepEqual(
    older.data.map((t) => t.turnId),
    [turnId],
  );
  for (const cursor of ["bad", page.nextCursor])
    assert.equal((await f.ask(turns, { ...f.at, cursor })).error?.code, -32602);
  assert.ok(existsSync(f.historyFile));
  assert.equal(existsSync(join(f.historyDirectory, "history-1.sqlite")), false);
  // 水位仍能证明曾发布过，不能用刚读过的索引回包。
  const park = (name: string) => renameSync(join(f.root, sessionId, name), join(f.dir, name));
  park("output-journal.jsonl");
  writeFileSync(statePath, unpublished);
  assert.equal((await f.ask(open, f.at)).error?.code, -32012);
  assert.equal((await f.ask(changes, nextChanges)).error?.code, -32603);
  for (const [method, cursor] of [
    [items, page.nextCursor],
    [turns, latest.nextCursor],
  ]) {
    for (const params of [{ ...f.at, cursor }, f.at]) {
      const reply = await f.ask(method, params);
      assert.equal(reply.error?.code, -32603);
      assert.ok(!("result" in reply));
      const packet = JSON.stringify(reply);
      for (const text of [itemId, "问题", "a".repeat(16), "界", "追加"])
        assert.ok(!packet.includes(text));
    }
  }
  // 恢复到同一登记的首次发布前。游标仍能验签，但已无日志身份。
  park("output-journal-head.json");
  assert.equal((await f.ask(changes, nextChanges)).error?.code, -32021);
  assert.equal((await f.ask(items, { ...f.at, cursor: page.nextCursor })).error?.code, -32021);
  assert.equal((await f.ask(turns, { ...f.at, cursor: latest.nextCursor })).error?.code, -32021);
  assert.deepEqual((await f.ask(items, f.at)).result, { data: [] });
  assert.deepEqual((await f.ask(turns, f.at)).result, { data: [] });
  assert.equal(f.server.bridge.hasChild(), false);
});

test("严格参数和登记拒绝伪造范围、错项目、错根、草稿与工作区替换，不补登记", async () => {
  const f = await loopback();
  await f.hello();
  for (const method of ["session-v2/sessions/open", turns, items, read, changes]) {
    const params =
      method === changes
        ? { ...f.at, incarnation: "public", since: 0 }
        : method === read
          ? { ...f.at, turnId, itemIds: [itemId] }
          : f.at;
    for (const extra of [
      { projectId: f.projectId },
      { access: "fake" },
      { historyEnvelopeBytes: 1 },
      { expectedCoverageIdentity: "a".repeat(64) },
      { after: "cursor" },
      { username: "admin" },
      { workspaceCwd: f.cwd },
    ]) {
      assert.equal((await f.ask(method, { ...params, ...extra })).error?.code, -32602);
    }
    for (const sessionId of [
      "wrong-root",
      "wrong-cwd",
      "wrong-project",
      "unregistered",
      "draft",
      "missing",
    ]) {
      assert.equal((await f.ask(method, { ...params, sessionId })).error?.code, -32010);
    }
    assert.equal((await f.ask(method, { ...params, hostId: "another" })).error?.code, -32010);
  }
  const { sqliteDriver } = await import("@cjhyy/code-shell-core/internal/storage");
  const db = sqliteDriver()!(join(f.historyDirectory, "directory.sqlite"), true);
  try {
    assert.deepEqual(
      db.all(
        "SELECT sessionId FROM registered_sessions WHERE sessionId IN ('draft','unregistered')",
      ),
      [],
    );
    assert.deepEqual(
      db.all("SELECT sessionId FROM mobile_session_drafts").map((row) => row.sessionId),
      ["draft"],
    );
  } finally {
    db.close();
  }
  f.sessions.setSessionWorkspace(sessionId, { kind: "main", root: f.dir });
  assert.equal((await f.ask(items, f.at)).error?.code, -32010);
  assert.equal((await f.get()).status, 403);
  f.sessions.setSessionWorkspace(sessionId, { kind: "main", root: f.cwd });
  f.move();
  assert.equal((await f.ask("session-v2/sessions/open", f.at)).error?.code, -32010);
  assert.equal((await f.ask(items, f.at)).error?.code, -32010);
  assert.equal(existsSync(f.historyFile), false);
  assert.equal(f.server.bridge.hasChild(), false);
});

test("整包以转义后的 id 实测，恰好 1 MiB 成功，多 1 字节要求拆批", async () => {
  const f = await loopback();
  await f.hello();
  f.publish("x".repeat(f.sessionItemLimits.largeField));
  const params = { ...f.at, turnId, itemIds: Array<string>(15).fill(turnId + ":agentMessage:0") };
  const sample = await f.ask(read, params);
  assert.equal(sample.error, undefined);
  assert.equal(f.sessionV3[read].result.parse(sample.result).data.length, 15);
  const limit = f.sessionItemLimits.pageBytes;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const id = "\u0001".repeat(256) + "🌱";
  const size = bytes({ ...sample, id });
  assert.ok(size < limit);
  const exact = id + "x".repeat(limit - size);
  const ok = await f.ask(read, params, exact);
  assert.equal(ok.error, undefined);
  assert.ok(ok.id === exact);
  assert.equal(bytes(ok), limit);
  console.log("Hub 历史整包实测", {
    结果: bytes(ok.result),
    信封: limit - bytes(ok.result),
    合计: bytes(ok),
  });
  const large = await f.ask(read, params, exact + "x");
  assert.equal(large.error?.code, -32023);
  assert.ok(large.id === exact + "x");
  assert.ok(bytes(large) <= limit);
  const { sessionHistorySizeError } = await import("@cjhyy/code-shell-core/session-v2");
  const maxId = limit - bytes({ jsonrpc: "2.0", id: "", error: sessionHistorySizeError });
  const invalid = await f.ask(items, undefined, "x".repeat(maxId + 1));
  assert.equal(invalid.id, null);
  assert.equal(invalid.error?.code, -32600);
  assert.equal(f.server.bridge.hasChild(), false);
});

test("附件按已登记条目读取，核对同源、文件摘要、展示名、地址与撤权", async () => {
  const f = await loopback();
  f.publish("附件测试");
  const ok = await f.get();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(
    ok.headers.get("content-disposition"),
    "attachment; filename*=UTF-8''" + encodeURIComponent("资料.txt"),
  );
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), f.bytes);
  await f.hello();
  const page = JSON.stringify(await f.ask(items, f.at));
  assert.ok(page.includes(f.file.id));
  for (const secret of [f.file.sha256, basename(f.file.absPath), f.cwd, "内部输入"])
    assert.ok(!page.includes(secret));
  async function refused(status: number, response: Response) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    for (const secret of [f.bytes.toString(), f.file.sha256, basename(f.file.absPath), f.cwd])
      assert.ok(!body.includes(secret));
  }
  await refused(401, await f.get(f.address, {}));
  await refused(403, await f.get(f.address, { ...f.headers, origin: "http://127.0.0.1:1" }));
  await refused(410, await f.get({ ...f.address, variant: "thumbnail" }));
  const duplicate = new URLSearchParams(f.address);
  duplicate.append("itemId", itemId);
  await refused(400, await f.get(duplicate));
  for (const [name, value] of Object.entries({
    after: "x",
    projectId: f.projectId,
    path: f.file.absPath,
    roomId: "room",
  }))
    await refused(400, await f.get({ ...f.address, [name]: value }));
  const legacy = {
    ...f.at,
    projectId: f.projectId,
    after: "cursor",
    itemId: "a".repeat(64),
    attachmentId: f.file.id,
  };
  await refused(400, await f.get(legacy));
  for (const extra of [{ hostId: "other" }, { sessionId: "wrong-root" }, { sessionId: "draft" }])
    await refused(403, await f.get({ ...f.address, ...extra }));
  for (const extra of [
    { itemId: "other" },
    { turnId: "other" },
    { attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111" },
  ])
    await refused(410, await f.get({ ...f.address, ...extra }));
  writeFileSync(f.file.absPath, Buffer.alloc(f.bytes.length));
  await refused(410, await f.get());
  writeFileSync(f.file.absPath, f.bytes);
  f.move();
  await refused(403, await f.get());
  const closed = once(f.ws, "close");
  const logout = await fetch(f.server.url + "/api/v1/auth/logout", {
    method: "POST",
    headers: { ...f.headers, "content-type": "application/json" },
    body: "{}",
    redirect: "error",
  });
  assert.equal(logout.status, 200);
  assert.equal((await closed)[0], 4401);
  await refused(401, await f.get());
  assert.equal(f.server.bridge.hasChild(), false);
});

// 在真实业务线程应答和交付之间同步切换授权，无计时竞态。
async function controlled() {
  const f = await fixture();
  const { createSessionIndex } = await import("../session-index.js");
  const { createHubSessionInput } = await import("./hub-session-input.js");
  const index = createSessionIndex(f.root, { historyDirectory: f.historyDirectory });
  cleanups.push(() => index.close());
  const commands: import("@cjhyy/code-shell-host/session-v2").SessionHistoryReadCommand[] = [];
  const state = {
    authorized: true,
    onReply: (_reply: import("@cjhyy/code-shell-host/session-v2").SessionHistoryReadReply) => {},
  };
  const handler = createHubSessionInput(
    f.dataDir,
    f.cwd,
    f.projectId,
    f.sessions,
    undefined,
    () => ({
      projectDirectory: (ids) => index.projectDirectory!(ids),
      async readHistory(command) {
        commands.push(command);
        const reply = await index.readHistory(command);
        state.onReply(reply);
        return reply;
      },
    }),
  );
  cleanups.push(handler.close);
  // The synthetic ledger was written by a legacy Hub. Reads have no authority
  // to migrate it, even if a caller arrives before startup reconciliation.
  assert.ok(handler.connectDirectory);
  await handler.connectDirectory.reconciled;
  assert.match(f.sessions.readSessionState(sessionId)!.project!.mainRootId, /^hub-/);
  const connection: import("./hub-session-input.js").HubSessionConnection = {};
  const hello = (version: number) =>
    handler.handle("initialize", { sessionVersions: [version] }, "admin", connection);
  const initialized = hello(3);
  assert.ok(initialized && "result" in initialized);
  assert.deepEqual(f.sessionV3.initialize.result.parse(initialized.result).capabilities.methods, [
    projects,
    turns,
    items,
    read,
    changes,
  ]);
  const history = handler.history;
  assert.ok(history);
  const login = { username: "admin", isAuthorized: () => state.authorized };
  const ask = async (
    id: string | number = 1,
    params: Record<string, unknown> = f.at,
    username = "admin",
  ): Promise<Packet> =>
    JSON.parse(
      await history.read({ method: items, params, id }, connection, { ...login, username }),
    );
  return { ...f, hello, ask, login, history, state, commands, handler, connection };
}

test("同一连接再次协商、失败握手保留授权，游标按用户隔离", async () => {
  const f = await controlled();
  f.publish("私有正文");
  f.state.onReply = () => {
    f.hello(2);
    f.hello(3);
  };
  assert.ok("result" in (await f.ask()));
  f.state.onReply = () => {
    f.hello(1);
  };
  const page = f.sessionV3[items].result.parse((await f.ask(2, { ...f.at, limit: 1 })).result);
  assert.ok(page.nextCursor);
  const next = { ...f.at, cursor: page.nextCursor };
  assert.equal((await f.ask(3, next, "different")).error?.code, -32602);
  assert.equal((await f.ask(4, next)).error, undefined);
  f.state.onReply = () => {
    f.state.authorized = false;
  };
  const revoked = await f.ask();
  assert.equal(revoked.error?.code, -32010);
  assert.ok(!JSON.stringify(revoked).includes("私有正文"));
  f.state.authorized = true;
  f.state.onReply = f.move;
  assert.equal((await f.ask()).error?.code, -32010);
});

test("错误信封预检不分派，实传信封与登记身份，失真或溢出的成功应答不出站", async () => {
  const f = await controlled();
  const { sessionHistoryEnvelopeBytes, sessionHistorySizeError } =
    await import("@cjhyy/code-shell-core/session-v2");
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const limit = f.sessionItemLimits.pageBytes;
  const error = { jsonrpc: "2.0", id: "", error: sessionHistorySizeError };
  const id = "x".repeat(limit - bytes(error));
  const invalid = await f.ask(id + "x");
  assert.equal(invalid.id, null);
  assert.equal(invalid.error?.code, -32600);
  assert.equal(f.commands.length, 0);
  const denied = await f.ask(id, { ...f.at, hostId: "wrong" });
  assert.equal(denied.error?.code, -32010);
  assert.ok(denied.id === id && bytes(denied) <= limit);
  assert.equal(f.commands.length, 0);
  f.publish("私有正文");
  const escaped = "\u0001🌱";
  assert.ok((await f.ask(escaped)).result);
  const command = f.commands[0]!;
  assert.equal(command.read, "items/list");
  assert.deepEqual(command.params, f.at);
  assert.equal(command.context.historyEnvelopeBytes, sessionHistoryEnvelopeBytes(escaped));
  assert.equal(command.context.expectedCoverageIdentity.length, 64);
  const secret = "私有标识" + f.cwd;
  f.state.onReply = () => {
    throw Error(secret);
  };
  const failed = await f.ask();
  assert.equal(failed.error?.code, -32603);
  assert.ok(!JSON.stringify(failed).includes(secret));
  f.state.onReply = (reply) => {
    if (reply.status === "ok" && "result" in reply)
      Object.assign(reply.result, { privateId: secret });
  };
  assert.equal((await f.ask()).error?.code, -32603);
  let validOversized = false;
  f.state.onReply = (reply) => {
    if (reply.status === "ok" && "result" in reply && "data" in reply.result) {
      const source = reply.result.data.find(
        (item) => "type" in item && item.type === "agentMessage",
      );
      assert.ok(source && "type" in source && source.type === "agentMessage");
      source.text.text = "x".repeat(64 * 1024);
      Object.assign(reply.result, { data: Array(17).fill(source) });
      validOversized =
        f.sessionV3[items].result.safeParse(reply.result).success && bytes(reply.result) > limit;
    }
  };
  assert.equal((await f.ask()).error?.code, -32603);
  assert.ok(validOversized);
});

test("附件定位后和文件读取后都复核原授权，登记替换不返回旧结果", async () => {
  const f = await controlled();
  f.publish("私有正文");
  const signal = new AbortController().signal;
  const load = () => f.history.attachment(f.address, signal, f.login);
  f.state.onReply = () => {
    f.state.authorized = false;
  };
  assert.deepEqual(await load(), { status: "denied" });
  f.state.authorized = true;
  f.state.onReply = () => {};
  let checks = 0;
  const late = await f.history.attachment(f.address, signal, {
    username: "admin",
    isAuthorized: () => ++checks < 3,
  });
  assert.deepEqual(late, { status: "denied" });
  assert.ok(checks >= 3);
  f.state.onReply = () => {
    renameSync(join(f.root, sessionId), join(f.dir, "replaced"));
    f.sessions.create(f.cwd, "fixture", "fixture", sessionId);
  };
  assert.equal((await f.ask()).error?.code, -32010);
});

test("未接入历史读取的同步调用方只公布原能力，不触发存储线程", async () => {
  const f = await fixture();
  const { createHubSessionInput } = await import("./hub-session-input.js");
  const handler = createHubSessionInput(f.dataDir, f.cwd, f.projectId, f.sessions);
  cleanups.push(handler.close);
  const connection = {};
  const call = (method: string, params: unknown) =>
    handler.handle(method, params, "admin", connection);
  const hello = call("initialize", { sessionVersions: [3], inputReceipts: true });
  assert.ok(hello && "result" in hello);
  assert.deepEqual(f.sessionV3.initialize.result.parse(hello.result).capabilities.methods, [
    projects,
  ]);
  assert.equal(handler.history, undefined);
  for (const method of [turns, items, read]) {
    const answer = call(method, f.at);
    assert.ok(answer && "error" in answer);
    assert.equal(answer.error.code, -32601);
  }
  assert.equal(existsSync(f.historyFile), false);
});

test("Hub 双 socket 对齐完整目录，越权、幂等冲突、退订和重连", async () => {
  const f = await loopback(),
    b = await f.connect();
  const project = { hostId: f.hostId, projectId: f.projectId };
  const list = "session-v2/sessions/list",
    meta = "session-v2/sessions/updateMeta",
    settings = "session-v2/sessions/updateSettings";
  const subscribe = "session-v2/sessions/subscribeDirectory",
    unsubscribe = "session-v2/sessions/unsubscribeDirectory";
  const notices = (socket: WebSocket) => {
    const events: Record<string, unknown>[] = [];
    socket.on("message", (raw) => {
      const packet = JSON.parse(String(raw));
      if (packet.method === "session-v2/session/upserted") events.push(packet.params);
    });
    return events;
  };
  const aEvents = notices(f.ws),
    bEvents = notices(b.ws);
  await Promise.all([f.hello(), b.hello()]);
  const [v3, peer] = await Promise.all([f.ask(list, project), b.ask(list, project)]);
  assert.equal(f.sessionV3[list].result.parse(v3.result).sessions[0]?.titleSource, "sessionId");
  assert.deepEqual(peer.result, v3.result);
  const aSub = f.sessionV3[subscribe].result.parse((await f.ask(subscribe, project)).result);
  const bSub = f.sessionV3[subscribe].result.parse((await b.ask(subscribe, project)).result);
  assert.equal(aSub.epoch, bSub.epoch);
  assert.notEqual(aSub.subscriptionId, bSub.subscriptionId);
  await Promise.all([f.ask(list, project), b.ask(list, project)]);
  const key = { ...f.at, operationId: "one" };
  for (const sessionId of ["wrong-root", "wrong-project", "wrong-cwd", "unregistered"]) {
    assert.equal((await f.ask(meta, { ...key, sessionId, pinned: true })).error?.code, -32010);
  }
  assert.equal((await f.ask(settings, { ...key, model: "invalid" })).error?.code, -32602);
  const write = { ...key, customTitle: "new" };
  const result = f.sessionV3[meta].result.parse((await f.ask(meta, write)).result);
  assert.deepEqual((await f.ask(meta, write)).result, result);
  assert.equal((await b.ask(meta, { ...write, pinned: true })).error?.code, -32022);
  for (let i = 0; i < 80 && (!aEvents.length || !bEvents.length); i++) await Bun.sleep(25);
  assert.deepEqual(aEvents, [{ subscriptionId: aSub.subscriptionId, n: 1, ...result }]);
  assert.deepEqual(bEvents, [{ subscriptionId: bSub.subscriptionId, n: 1, ...result }]);
  await f.ask(unsubscribe, { hostId: f.hostId, subscriptionId: aSub.subscriptionId });
  await b.ask(unsubscribe, { hostId: f.hostId, subscriptionId: bSub.subscriptionId });
  const archive = { ...key, operationId: "archive", archived: true };
  assert.ok((await f.ask(meta, archive)).result);
  assert.deepEqual(
    f.sessionV3[list].result.parse((await f.ask(list, project)).result).sessions,
    [],
  );
  const c = await f.connect();
  await c.hello();
  const restored = f.sessionV3[list].result.parse(
    (await c.ask(list, { ...project, includeArchived: true })).result,
  );
  assert.ok(restored.sessions[0]?.archivedAt);
  assert.ok((await c.ask(meta, { ...key, operationId: "restore", archived: false })).result);
  f.publish("text");
  const rows = f.sessionV3[list].result.parse((await c.ask(list, project)).result);
  assert.equal(rows.sessions[0]?.title, "new");
  await Bun.sleep(500);
  assert.equal(aEvents.length, 1);
  assert.equal(bEvents.length, 1);
});

test("Hub 真实 worker 提交前校验、提交中锁定、拒绝后重试、ACK 后不重放", async () => {
  const f = await loopback(`const emit=data=>console.log(JSON.stringify({jsonrpc:"2.0",...data}))
 const params={sessionId:"hub-history",requestId:"review",connectionId:"producer",generation:3,
 recorded:true,item:{turnId:"run",itemId:"wrong"},request:{toolName:"demo",args:{}}}
 const announce=()=>emit({method:"agent/approvalRequest",params})
 announce()
 let first=true,held
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const message=JSON.parse(line)
 if(message.method==="agent/approve"){
 if(first){held=message.id;first=false;emit({method:"agent/approvalResolved",params:{requestId:params.requestId}});emit({method:"test/held",params:message.params});return}
 emit({id:message.id,result:message.params});announce();return
 }
 emit({id:held,error:{code:-32602,message:"retry"}})
 emit({id:message.id,result:{ok:true}})
 })`);
  await f.hello();
  const other = await f.connect();
  await other.hello();
  const runId = "run",
    requestId = "review";
  const { SessionOutputJournal } = await import("@cjhyy/code-shell-core/internal");
  f.sessions.startSessionRun(f.sessions.readSessionState(sessionId)!, runId);
  const journal = new SessionOutputJournal(f.root, sessionId, runId);
  journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
  journal.append({
    type: "approval_requested",
    runId,
    requestId,
    toolName: "demo",
    action: "demo",
  } as never);
  function notice(method: string) {
    return new Promise<void>((resolve) => {
      const receive = (line: unknown) => {
        if (JSON.parse(String(line)).method === method) {
          f.ws.off("message", receive);
          resolve();
        }
      };
      f.ws.on("message", receive);
    });
  }
  const ready = notice("agent/approvalRequest");
  f.server.bridge.ensureWorker(f.cwd);
  await ready;
  const open = "session-v2/sessions/open";
  const check = async (count: number) => {
    const response = await other.ask(open, f.at);
    assert.equal(response.error, undefined);
    const page = f.sessionV3[open].result.parse(response.result);
    assert.equal(page.session.pendingApprovals, count);
    assert.deepEqual(
      page.pending.approvals,
      count ? [{ turnId: runId, requestId, itemId: requestId }] : [],
    );
  };
  await check(1);
  const method = "agent/approve",
    params = {
      sessionId,
      requestId,
      connectionId: "fake",
      generation: 77,
      decision: { approved: true },
    };
  assert.equal((await f.ask(method, { ...params, decision: {} })).error?.code, -32602);
  await check(1);
  const held = notice("test/held");
  const submitted = f.ask(method, params);
  await held;
  await check(0);
  assert.equal((await other.ask(method, params)).error?.code, -32009);
  await other.ask("agent/cancel", { sessionId });
  assert.equal((await submitted).error?.code, -32602);
  await check(1);
  const accepted = await other.ask(method, params);
  assert.deepEqual(accepted.result, {
    ...params,
    connectionId: "producer",
    generation: 3,
    decidedOn: "hub",
  });
  await check(0);
  assert.equal((await f.ask(method, params)).error?.code, -32009);
  const closed = once(other.ws, "close");
  other.ws.close();
  await closed;
  await checkAfterClose();
  async function checkAfterClose() {
    const result = f.sessionV3[open].result.parse((await f.ask(open, f.at)).result);
    assert.equal(result.session.pendingApprovals, 0);
  }
});

test("Hub rejects a visible tool substituted for an approval at delivery", async () => {
  const f = await controlled();
  const { SessionLiveDecisions } = await import("@cjhyy/code-shell-host/session-v2");
  const { SessionOutputJournal } = await import("@cjhyy/code-shell-core/internal");
  const decisions = new SessionLiveDecisions({ publish: () => true });
  f.connection.directory = f.handler.connectDirectory!(f.connection, {
    login: f.login,
    decisions,
    live: (id) => ({ ...decisions.counts(id), running: false }),
    send: () => true,
    backlogged: () => false,
  });
  cleanups.push(() => f.connection.directory?.close());
  f.hello(3);
  f.sessions.startSessionRun(f.sessions.readSessionState(sessionId)!, turnId);
  const journal = new SessionOutputJournal(f.root, sessionId, turnId);
  journal.append({ type: "session_started", sessionId, runId: turnId, promptTokens: 0 });
  journal.append({
    type: "tool_use_start",
    runId: turnId,
    toolCall: { toolName: "Plain", id: "tool", args: {} },
  });
  journal.append({
    type: "approval_requested",
    requestId: "approval",
    runId: turnId,
    action: "review",
    toolName: "Plain",
  } as never);
  decisions.open({
    sessionId,
    runId: turnId,
    kind: "approval",
    requestId: "approval",
    generation: 1,
    recorded: true,
  });
  const call = async () =>
    JSON.parse(
      await f.history.read(
        {
          method: "session-v2/sessions/open",
          id: 1,
          params: { ...f.at, initialTurnsPage: { itemsView: "full" } },
        },
        f.connection,
        f.login,
      ),
    );
  assert.equal((await call()).result.pending.approvals[0].itemId, "approval");
  f.state.onReply = (reply) => {
    if (reply.status !== "ok" || !("result" in reply) || !("pending" in reply.result))
      throw Error("fixture");
    reply.result.pending.approvals[0]!.itemId = "tool";
    Object.assign(reply, { bytes: Buffer.byteLength(JSON.stringify(reply.result)) });
  };
  assert.equal((await call()).error?.code, -32603);
});

test("Hub 对账在交付前复核原连接能力、用户授权和实际日志", async () => {
  const f = await controlled();
  const { readPublishedOutputStream } = await import("@cjhyy/code-shell-core/internal");
  f.publish("原会话正文");
  const stream = readPublishedOutputStream(f.root, sessionId, {}, () => {});
  assert.ok(stream.status === "ok");
  const ask = async (since: number | string, username = f.login.username) =>
    JSON.parse(
      await f.history.read(
        {
          id: 1,
          method: changes,
          params: { ...f.at, incarnation: stream.incarnation, since, limit: 1 },
        },
        f.connection,
        { ...f.login, username },
      ),
    );
  const first = await ask(0);
  const next = first.result.next;
  assert.equal(typeof next, "string");
  assert.equal((await ask(next, "other")).error.code, -32602);
  f.state.onReply = () => {
    f.hello(2);
    f.hello(3);
  };
  assert.ok((await ask(next)).result);
  f.state.onReply = () => {
    f.state.authorized = false;
  };
  assert.equal((await ask(next)).error.code, -32010);
  f.state.authorized = true;
  f.state.onReply = () => {
    f.state.onReply = () => {};
    renameSync(join(f.root, sessionId, "output-journal.jsonl"), join(f.dir, "lost"));
  };
  assert.equal((await ask(next)).error.code, -32603);
});

test("Hub WS sends the reply before bounded replay on the subscribing socket alone", async () => {
  const f = await loopback();
  const other = await f.connect();
  assert.equal((await other.hello(2)).error?.code, -32020);
  await f.hello();
  const sub = "session-v2/sessions/subscribe";
  f.publish("答案");
  const opened = f.sessionV3["session-v2/sessions/open"].result.parse(
    (await f.ask("session-v2/sessions/open", f.at)).result,
  );
  const frames: { method?: string; id?: unknown; params?: { n: number; watermark?: number } }[] =
    [];
  const foreign: unknown[] = [];
  f.ws.on("message", (data) => frames.push(JSON.parse(String(data))));
  other.ws.on("message", (data) => foreign.push(JSON.parse(String(data))));
  const input = { ...f.at, incarnation: opened.incarnation, since: 0 };
  assert.equal((await other.ask(sub, input)).error?.code, -32600);
  const ack = await f.ask(sub, input);
  const result = f.sessionV3[sub].result.parse(ack.result);
  assert.equal(result.watermark, opened.watermark);
  await f.ask(changes, input);
  assert.equal(frames[0]!.id, ack.id);
  const sent = frames.filter((x) => x.method?.startsWith("session-v2/"));
  assert.deepEqual(
    sent.map((x) => x.params!.n),
    sent.map((_, i) => i + 1),
  );
  assert.equal(sent.at(-1)?.params?.watermark, opened.watermark);
  assert.ok(JSON.stringify(sent).includes("答案"));
  assert.ok(!JSON.stringify(sent).includes("内部输入"));
  assert.ok(!JSON.stringify(foreign).includes("subscriptionId"));
  // The fixture child publishes a real journal checkpoint through the Hub bridge.
  const outputCursor = f.publish("第二轮", "second-live");
  const packet = {
    jsonrpc: "2.0",
    method: "agent/streamEvent",
    params: { sessionId, event: { type: "output_checkpoint", outputCursor } },
  };
  writeFileSync(
    join(f.dir, "synthetic.cjs"),
    `console.log(JSON.stringify(${JSON.stringify(packet)}));process.stdin.resume()`,
  );
  f.server.bridge.ensureWorker(f.cwd);
  const next = JSON.parse(Buffer.from(outputCursor, "base64url").toString()).sequence;
  for (let i = 0; i < 250 && !frames.some((n) => n.params?.watermark === next); i++)
    await Bun.sleep(20);
  const all = frames.filter((x) => x.method?.startsWith("session-v2/"));
  assert.equal(all.at(-1)?.params?.watermark, next);
  assert.deepEqual(
    all.map((x) => x.params!.n),
    all.map((_, i) => i + 1),
  );
  assert.ok(JSON.stringify(all).includes("第二轮"));
  assert.ok(!JSON.stringify(frames).includes(outputCursor));
  assert.ok(JSON.stringify(foreign).includes(outputCursor));
  assert.deepEqual(
    (
      await f.ask("session-v2/sessions/unsubscribe", {
        hostId: f.hostId,
        subscriptionId: result.subscriptionId,
      })
    ).result,
    {},
  );
});

test("Hub WS concurrent subscriptions announce exactly the committed evictions", async () => {
  const ids = ["one", "two", "three", "four", "five", "six"];
  const f = await loopback(undefined, ids);
  await f.hello();
  const open = "session-v2/sessions/open";
  const sub = "session-v2/sessions/subscribe";
  const inputs = [];
  for (const sessionId of ids) {
    const address = { hostId: f.hostId, sessionId };
    const { incarnation, watermark } = f.sessionV3[open].result.parse(
      (await f.ask(open, address)).result,
    );
    inputs.push({ ...address, incarnation, since: watermark });
  }
  const dropped: string[] = [];
  f.ws.on("message", (line) => {
    const notice = JSON.parse(String(line));
    if (notice.method === "session-v2/session/unsubscribed" && notice.params.reason === "limit")
      dropped.push(notice.params.sessionId);
  });
  for (const input of inputs.slice(0, 4))
    assert.ok(f.sessionV3[sub].result.parse((await f.ask(sub, input)).result).subscriptionId);
  const offers = await Promise.all(inputs.slice(4).map((input) => f.ask(sub, input)));
  await f.ask("session-v2/sessions/unsubscribe", { hostId: f.hostId, subscriptionId: "absent" });
  assert.deepEqual(dropped, ids.slice(0, 2));
  assert.deepEqual(
    offers.map((x) => f.sessionV3[sub].result.parse(x.result).evicted),
    dropped,
  );
});
