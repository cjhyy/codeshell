import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { nativeNodeWorkerFixture } from "../../test-utils/native-node-worker.js";
import { CONTRACTS, ErrorCodes, SessionManager } from "@cjhyy/code-shell-core";
import { sessionV3, sessionV3ReadMethods } from "@cjhyy/code-shell-core/session-v2";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { act } from "react";
import { getApiProject } from "../../../web/app/api-context.js";
import { sessionAttachmentUrl } from "../../../web/app/hub-session/attachment.js";
import { readHubField } from "../../../web/app/hub-session/range.js";
import { useHubController } from "../../../web/app/useHubController.js";
import {
  ensureMiniDom,
  renderHook,
  waitForRender,
} from "../../../web/src/test-utils/renderHook.js";
import { startHeadlessServer, type HeadlessServer } from "./headless-server.js";

const PASSWORD = "only-a-test-password";
const fixtures: Array<{ dir: string; servers: HeadlessServer[] }> = [];
const sockets: WebSocket[] = [];
const WORKER = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result})+'\n');
const notify = (method, params) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', method, params})+'\n');
notify('test/fixtureReady', {entry: __filename, runtime: process.execPath});
let pendingRun;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'agent/run') {
    const {sessionId = 'test-session', cwd, task} = m.params;
    const dir = path.join(process.env.CODE_SHELL_DATA_ROOT, 'sessions', sessionId);
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({sessionId,cwd,startedAt:123,model:'test',status:'completed',turnCount:1}));
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify({id:'one',type:'message',timestamp:123,turnNumber:0,data:{role:'user',content:task}})+'\n');
    if (task === 'approval' || task === 'slow') pendingRun = m;
    else reply(m.id, {echo:m.params,credentialMode:process.env.CODE_SHELL_CREDENTIAL_ACCESS});
    if (task === 'approval') notify('agent/approvalRequest',{sessionId,requestId:'test-approval',connectionId:'worker-connection',generation:7,request:{toolName:'Write',args:{},description:'Write fixture',riskLevel:'medium'}});
    if (task === 'slow') setTimeout(()=>reply(m.id,{completed:true}),150);
  } else if (m.method === 'agent/approve') {
    notify('test/decision', m.params);
    setTimeout(()=>{
      notify('agent/approvalResolved', {sessionId:m.params.sessionId,requestId:m.params.requestId});
      reply(m.id,{accepted:true});
      if(pendingRun) reply(pendingRun.id,{completed:true});
    },50);
  } else reply(m.id,{echo:m.params});
});
`.replaceAll("+'\n'", "+'\\n'");

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const fixture of fixtures.splice(0)) {
    for (const server of fixture.servers) await server.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

async function fixture(
  options: {
    execPath?: string;
    script?: string;
    workerCapabilityModules?: string;
    configure?: (cwd: string) => void;
    mode?: "hub" | "passcode";
    shortResponseTtl?: boolean;
    log?: (event: string, data?: Record<string, unknown>) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "cs-hub-test-"));
  const item = { dir, servers: [] as HeadlessServer[] };
  fixtures.push(item);
  const cwd = join(dir, "workspace");
  const staticRootDir = join(dir, "app");
  mkdirSync(cwd);
  mkdirSync(staticRootDir);
  options.configure?.(cwd);
  writeFileSync(join(staticRootDir, "index.html"), "HUB_SHELL");
  const workerEntryPath = join(dir, "worker.cjs");
  writeFileSync(workerEntryPath, options.script ?? WORKER);
  const boot = async () => {
    const server = await startHeadlessServer({
      cwd,
      dataDir: join(dir, "data"),
      workerEntryPath,
      workerCapabilityModules: options.workerCapabilityModules,
      staticRootDir,
      authMode: options.mode ?? "hub",
      ...(options.mode === "passcode" ? { passcode: PASSWORD } : {}),
      port: 0,
      execPath: options.execPath ?? process.execPath,
      log: options.log,
      authRecheckMs: 20,
      // Only the TTL test should race the reaper against a delayed reply.
      ...(options.shortResponseTtl && {
        pendingWorkerResponseTtlMs: 60,
        pendingWorkerResponseReaperMs: 10,
      }),
    });
    item.servers.push(server);
    return server;
  };
  const server = await boot();
  return { ...item, cwd, server, boot, workerEntryPath };
}

async function json(server: HeadlessServer, path: string, body: unknown, cookie?: string) {
  return fetch(server.url + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: server.url,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function login(server: HeadlessServer, setup = false) {
  const response = await json(server, `/api/v1/auth/${setup ? "setup" : "login"}`, {
    token: server.bootstrapToken,
    username: "admin",
    password: PASSWORD,
    deviceName: setup ? "first" : "second",
  });
  expect(response.status).toBe(200);
  return {
    cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!,
    body: (await response.json()) as any,
  };
}

async function connect(server: HeadlessServer, cookie: string, origin = server.url) {
  const ws = new WebSocket(server.url.replace("http:", "ws:") + "/ws", {
    headers: { cookie, origin },
  });
  sockets.push(ws);
  const received: any[] = [];
  ws.on("message", (line) => received.push(JSON.parse(String(line))));
  ws.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`upgrade ${res.statusCode}`)));
  });
  // Consume a buffered reply or observe the next matching frame. A cold
  // worker may take most of a test's budget before it can send its first reply.
  const wait = async (predicate: (message: any) => boolean, timeout?: number) => {
    const buffered = received.find(predicate);
    if (buffered) return buffered;
    if (ws.readyState === WebSocket.CLOSED) throw new Error("WS already closed");
    const pending = Promise.withResolvers<any>();
    const check = () => {
      const message = received.at(-1);
      if (predicate(message)) pending.resolve(message);
    };
    const closed = () => pending.reject(new Error("WS closed before expected message"));
    ws.on("message", check);
    ws.on("close", closed);
    const timer = timeout && setTimeout(() => pending.reject(new Error("missing WS message")), timeout);
    try {
      return await pending.promise;
    } finally {
      if (timer) clearTimeout(timer);
      ws.off("message", check);
      ws.off("close", closed);
    }
  };
  return {
    ws,
    received,
    wait,
    send: (id: string, method: string, params: unknown) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })),
  };
}

test("Hub keeps private Quick Chat events and controls off legacy sockets", async () => {
  const child = "qchat-host-hidden";
  const script = WORKER.replace("if (m.method === 'agent/run') {", `
    if (m.method === 'agent/run') {
    {
    const sessionId = '${child}';
    notify('agent/streamEvent', {sessionId,event:{type:'session_started'}});
    notify('agent/streamEvent', {sessionId,event:{type:'session_user_message',text:'private'}});
    notify('agent/approvalRequest',{sessionId,requestId:'hidden-approval',connectionId:'worker-connection',generation:7,request:{toolName:'Read',args:{},description:'private',riskLevel:'medium'}});
    notify('agent/other', {sessionId,text:'private'});
    notify('test/public', {sessionId:'public'});
    }
  `);
  const { server } = await fixture({ script });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  const passive = await connect(server, cookie);
  first.send("start", "agent/run", { sessionId: "public", task: "hello" });
  expect((await first.wait((m) => m.id === "start")).error).toBeUndefined();
  for (const tab of [first, passive]) {
    await tab.wait((m) => m.method === "test/public");
    tab.send("snapshot", "serve/approval.snapshot", {});
    await tab.wait((m) => m.id === "snapshot");
    expect(JSON.stringify(tab.received)).not.toContain(child);
    expect(JSON.stringify(tab.received)).not.toContain("hidden-approval");
  }
  for (const [id, method, params] of [
    ["status", "serve/sessionRunStatus", { sessionIds: [child] }],
    ["cancel", "agent/cancel", { sessionId: child }],
    ["run", "agent/run", { sessionId: child, task: "no" }],
  ] as const) {
    passive.send(id, method, params);
    expect((await passive.wait((m) => m.id === id)).error).toBeDefined();
  }
});

async function quickChatFixture() {
  const script = receiptWorkerScript()
    .replace("const {sessionId = 'test-session', cwd, task} = m.params;", `
      const {sessionId, cwd, task} = m.params;
      if (sessionId.startsWith('qchat-host-')) {
        fs.writeFileSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'private.json'), JSON.stringify(m.params));
      }
    `)
    .replace("...prior,", "...prior, runId:'row-' + m.params.clientMessageId,")
    .replace("kind: 'work', parentSessionId:", "completedThroughEventId:'row-parent',kind: 'work', parentSessionId:")
    .replace("} else if (m.method === 'agent/approve')", `
      } else if (m.method === 'agent/cancel') {
        if (!fs.existsSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'private.json'))) {
          return process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: m.id, error: {code: ${ErrorCodes.SessionClosed}, message: 'No such session'},
          }) + '\\n');
        }
        reply(m.id,{ok:true,stopped:m.params.expectedRunId==='active'});
      } else if (m.method === 'agent/closeSession') {
        reply(m.id,{ok:true});
      } else if (m.method === 'agent/approve')`);
  const { server, dir, boot } = await fixture({ script });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  const other = await connect(server, cookie);
  let next = 0;
  const ask = (client: typeof first, method: string, params: unknown) => {
    const id = "quick-" + ++next;
    client.send(id, method, params);
    return client.wait((m) => m.id === id);
  };
  const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };
  const { hostId } = (await ask(first, "initialize", hello)).result;
  await ask(other, "initialize", hello);
  const { projectId } = (await ask(first, "session-v2/projects/list", { hostId })).result.projects[0];
  const parent = { hostId, projectId, sessionId: "work" };
  const root = join(dir, "data", "worker");
  const submit = "session-v2/sessions/submitInput";
  const open = "session-v2/sessions/openQuickChat";
  const close = "session-v2/sessions/closeQuickChat";
  const read = "session-v2/sessions/open";
  const stop = "session-v2/sessions/stop";
  const receipt = "session-v2/sessions/getInputReceipt";
  const capabilities = await ask(first, "session-v2/sessions/inputCapabilities", { hostId });
  expect(capabilities.result.quickChat).toBe(true);
  for (const id of ["parent", "question"]) {
    writeFileSync(join(root, "persist-" + id), "");
    writeFileSync(join(root, "finish-" + id), "");
  }
  await ask(first, submit, {
    ...parent, inputId: "parent", operationId: "parent", channel: "native",
    input: { task: "main context" },
  });
  await first.wait((m) => m.method === "serve/sessionStatus" && !m.params.running);
  return {
    server, root, boot, cookie, first, other, ask, hello, hostId, projectId, parent, submit, open, close, read, stop, receipt,
  };
}

test("Hub Quick Chat shares only authorized views, inherits settings and purges after last close", async () => {
  const { first, other, ask, root, hostId, projectId, parent, submit, open, close, read, stop, receipt } = await quickChatFixture();
  const main = join(root, "sessions", "work", "transcript.jsonl");
  const before = readFileSync(main, "utf8");
  expect((await ask(first, open, { ...parent, projectId: "forged" })).error).toBeDefined();
  const opened = await ask(first, open, parent);
  expect(opened).toMatchObject({ result: { kind: "open" } });
  const { childSessionId: sessionId, viewId, ref } = opened.result;
  const child = { hostId, sessionId };
  const key = { ...child, projectId, inputId: "question", operationId: "once" };
  const target = { kind: "quickChat", ref };
  const input = { target, text: "private question" };
  const request = { ...key, channel: "session", input };
  const halt = { ...child, projectId, target, expectedRunId: "active" };
  for (const [method, params] of [[read, child], [submit, request], [receipt, key], [stop, halt]] as const)
    expect((await ask(other, method, params)).error?.code).toBe(-32010);
  expect((await ask(first, submit, { ...request, input: { ...input, attachments: [{}] } })).error).toBeDefined();
  const change = await ask(other, "session-v2/sessions/updateSettings", {
    hostId, sessionId: parent.sessionId, operationId: "settings", permission: "acceptEdits",
  });
  expect(change.error).toBeUndefined();
  expect((await ask(first, submit, request)).result.receipt.status).toBe("accepted");
  const args = JSON.parse(readFileSync(join(root, "private.json"), "utf8"));
  expect(args).toMatchObject({ sessionId, behaviorMode: "quickChatRestricted", requireExisting: true });
  expect(args.permissionMode).toBe("acceptEdits");
  expect(args).not.toHaveProperty("target");
  expect((await ask(first, receipt, key)).result.status).toBe("accepted");
  const control = "session-v2/sessions/control";
  const action = { kind: "stop", expectedRunId: "active" };
  expect((await ask(first, control, { ...child, action })).error?.code).toBe(-32010);
  const work = { hostId, sessionId: parent.sessionId };
  expect((await ask(first, control, { ...work, action: { kind: "goalClear" } })).result)
    .toEqual({ kind: "unsupported" });
  expect((await ask(first, control, { ...work, action })).result)
    .toEqual({ kind: "completed", value: { ok: true, stopped: true } });
  expect((await ask(first, stop, { ...halt, expectedRunId: "old" })).result.stopped).toBe(false);
  expect((await ask(first, stop, halt)).result.stopped).toBe(true);
  expect(JSON.stringify(other.received)).not.toContain("private question");
  const second = (await ask(other, open, parent)).result;
  expect(second.childSessionId).toBe(sessionId);
  expect(second.viewId).not.toBe(viewId);
  expect((await ask(first, close, { ...parent, ref, viewId })).result.closed).toBe(true);
  expect((await ask(first, read, child)).error?.code).toBe(-32010);
  const runId = "row-question";
  new SessionOutputJournal(join(root, "sessions"), sessionId, runId).appendBatch([
    { type: "session_started", sessionId, runId, promptTokens: 0 },
    { type: "session_user_message", sessionId, runId, clientMessageId: key.inputId, text: input.text },
    { type: "text_delta", text: "private answer", runId },
    { type: "turn_complete", reason: "completed", runId },
  ]);
  const visible = await ask(other, read, child);
  expect(visible.error).toBeUndefined();
  expect(visible.result.turns.map((turn) => turn.turnId)).toEqual([runId]);
  const items = await ask(other, "session-v2/items/list", { ...child, turnId: runId });
  expect(items.result.data.map((item) => item.type)).toEqual(["userMessage", "agentMessage"]);
  expect(JSON.stringify(items.result)).not.toContain("main context");
  const list = await ask(other, "session-v2/sessions/list", { hostId, projectId });
  expect(JSON.stringify(list.result)).not.toContain(sessionId);
  expect((await ask(other, close, { ...parent, ref, viewId: second.viewId })).result.closed).toBe(true);
  expect(existsSync(join(root, "sessions", sessionId))).toBe(false);
  expect((await ask(other, open, { ...parent, ref })).error?.code).toBe(-32010);
  expect(readFileSync(main, "utf8")).toBe(before);
});

test("Hub Quick Chat closes an unsent snapshot with no active engine session", async () => {
  const { first, ask, root, parent, open, close } = await quickChatFixture();
  const { childSessionId, ref, viewId } = (await ask(first, open, parent)).result;
  const folder = join(root, "sessions", childSessionId);
  expect(existsSync(folder)).toBe(true);
  expect(await ask(first, close, { ...parent, ref, viewId })).toMatchObject({ result: { closed: true } });
  expect(existsSync(folder)).toBe(false);
  expect(existsSync(join(root, "sessions", parent.sessionId))).toBe(true);
});

test("Hub Quick Chat restores the exact view on reconnect and retires it on parent deletion", async () => {
  const { first, other, ask, server, root, hostId, parent, open, close, read } = await quickChatFixture();
  const initial = (await ask(first, open, parent)).result;
  const closed = once(first.ws, "close");
  first.ws.terminate();
  await closed;
  const child = { hostId, sessionId: initial.childSessionId };
  expect((await ask(other, read, child)).error.code).toBe(-32010);
  const next = (await ask(other, open, { ...parent, ref: initial.ref })).result;
  expect(next.childSessionId).toBe(initial.childSessionId);
  expect(next.viewId).not.toBe(initial.viewId);
  await ask(other, close, { ...parent, ref: initial.ref, viewId: initial.viewId });
  expect((await ask(other, read, child)).result.session.sessionId).toBe(child.sessionId);
  const catalog = new Database(join(root, "..", "session-v2", "directory.sqlite"), { readonly: true });
  const rows = () => catalog.query("SELECT sessionId FROM registered_sessions WHERE sessionId = ?").all(parent.sessionId);
  expect(rows()).toHaveLength(1);
  const response = await fetch(server.url + "/api/v1/sessions/work", {
    method: "DELETE", headers: { cookie: (await login(server)).cookie, origin: server.url },
  });
  try {
    expect(response.ok).toBe(true);
    expect(rows()).toHaveLength(0);
    for (const table of ["session_inputs", "session_sources", "directory_activity", "session_settings"])
      expect(catalog.query(`SELECT sessionId FROM ${table} WHERE sessionId = ?`).all(parent.sessionId)).toEqual([]);
  } finally {
    catalog.close();
  }
  expect((await ask(other, read, child)).error.code).toBe(-32010);
  expect(existsSync(join(root, "sessions", initial.childSessionId))).toBe(false);
  expect(existsSync(join(root, "sessions", parent.sessionId))).toBe(false);
});

test("Hub Quick Chat restart sweeps its own child and preserves the parent", async () => {
  const { server, first, ask, open, parent, root, boot, cookie, hello } = await quickChatFixture();
  const initial = (await ask(first, open, parent)).result;
  const folder = join(root, "sessions", initial.childSessionId);
  expect(existsSync(folder)).toBe(true);
  await server.close();
  const restarted = await boot();
  expect(existsSync(folder)).toBe(false);
  expect(existsSync(join(root, "sessions", parent.sessionId))).toBe(true);
  const tab = await connect(restarted, cookie);
  await ask(tab, "initialize", hello);
  expect((await ask(tab, open, { ...parent, ref: initial.ref })).error.code).toBe(-32010);
  expect((await ask(tab, open, parent)).result.childSessionId).not.toBe(initial.childSessionId);
});

function receiptWorkerScript() {
  return WORKER.replace(
    / {4}fs\.mkdirSync[\s\S]*?(?= {2}\} else if \(m\.method === 'agent\/approve'\))/,
    `
    fs.appendFileSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'dispatch.jsonl'), JSON.stringify({
      inputId: m.params.clientMessageId, transportId: m.id,
    }) + '\\n');
    if (task === 'refused') return process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: m.id, error: {code: -32602, message: 'No such model'},
    }) + '\\n');
    if (task === 'ended early') return reply(m.id, {reason: 'image_error', text: 'ERROR: no vision'});
    notify('agent/runAccepted', {sessionId, requestId: m.id});
    if (task === 'leave unresolved') return;
    const persist = () => {
      fs.mkdirSync(dir, {recursive:true});
      const {projectId, sessionMainRootId} = m.params.workspaceContext;
      // Keep what a published run already recorded, as Core's own state writes do.
      const statePath = path.join(dir, 'state.json');
      const prior = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
      fs.writeFileSync(statePath, JSON.stringify({
        sessionId, cwd, startedAt: 123, sessionV2CreatedAt: 123, model: 'test',
        kind: 'work', parentSessionId: null, stateRevision: 1, status: 'completed',
        project: {projectId, mainRootId: sessionMainRootId}, ...prior,
      }));
      fs.appendFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify({
        id: 'row-' + m.params.clientMessageId, type: 'message', timestamp: 123, turnNumber: 0,
        data: {role: 'user', content: task, clientMessageId: m.params.clientMessageId,
          sessionInputToken: m.params.sessionInputToken},
      }) + '\\n');
      notify('test/inputWritten', {inputId: m.params.clientMessageId});
    };
    const gate = path.join(process.env.CODE_SHELL_DATA_ROOT, 'persist-' + m.params.clientMessageId);
    const pending = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      clearInterval(pending);
      persist();
      const finish = path.join(process.env.CODE_SHELL_DATA_ROOT, 'finish-' + m.params.clientMessageId);
      const completion = setInterval(() => {
        if (!fs.existsSync(finish)) return;
        clearInterval(completion);
        reply(m.id, {completed: true});
      }, 5);
    }, 5);
  `,
  );
}

test.each(["before output", "after completion", "cold after user row"])(
  "Hub resolve recovers the original first input without a receipt key (%s)",
  async (window) => {
    expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
    const { server, dir, boot, cwd, workerEntryPath } = await fixture({
      script: receiptWorkerScript(),
    });
    const { cookie } = await login(server, true);
    const first = await connect(server, cookie);
    const observer = await connect(server, cookie);
    expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
    server.bridge.ensureWorker(cwd);
    const marker = await observer.wait((event) => event.method === "test/fixtureReady");
    expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
    expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));
    async function request(client: typeof first, id: string, method: string, params: unknown) {
      client.send(id, method, params);
      return client.wait((event) => event.id === id);
    }
    const {
      result: { hostId },
    } = await request(first, "hello", "initialize", {
      sessionVersions: [3],
      inputReceipts: true,
      ordinaryInput: true,
    });
    const {
      result: {
        projects: [{ projectId }],
      },
    } = await request(first, "projects", "session-v2/projects/list", { hostId });
    const key = {
      hostId,
      projectId,
      sessionId: "first-work",
      inputId: "first-input",
      operationId: "first-op",
    };
    const root = join(dir, "data", "worker");
    const submit = await request(first, "submit", "session-v2/sessions/submitInput", {
      ...key,
      channel: "native",
      input: { task: "first task" },
    });
    expect(submit.result.receipt.status).toBe("unknown");
    first.ws.terminate();
    expect(existsSync(join(root, "sessions", key.sessionId))).toBe(false);
    await request(observer, "observe", "initialize", { sessionVersions: [3] });
    const stateOnly = await request(observer, "no-record", "session-v2/sessions/open", {
      hostId,
      sessionId: key.sessionId,
    });
    expect(stateOnly.error?.code).toBe(-32010);
    writeFileSync(join(root, "persist-first-input"), "");
    await observer.wait((event) => event.method === "test/inputWritten");
    expect(observer.received.filter((event) => event.method === "agent/streamEvent")).toEqual([]);
    if (window === "after completion") {
      writeFileSync(join(root, "finish-first-input"), "");
      await observer.wait(
        (event) => event.method === "serve/sessionStatus" && !event.params.running,
      );
    }
    const db = new Database(join(dir, "data", "session-v2", "directory.sqlite"), {
      readonly: true,
    });
    const registered = () => db.query("SELECT sessionId, projectId FROM registered_sessions").all();
    try {
      const before = registered();
      if (window === "cold after user row") await server.close();
      const second = await connect(
        window === "cold after user row" ? await boot() : server,
        cookie,
      );
      await request(second, "negotiate", "initialize", {
        sessionVersions: [3],
        inputReceipts: true,
      });
      const resolution = await request(
        second,
        "recover",
        "session-v2/sessions/getInputReceipt",
        key,
      );
      const dispatch = readFileSync(join(root, "dispatch.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row));
      console.log(
        "SV13_REPAIR_WINDOWS",
        JSON.stringify({ window, key, before, resolution, dispatch }),
      );
      expect(resolution.result).toMatchObject({ status: "accepted", projectId });
      if (window === "after completion")
        expect(before).toEqual([{ sessionId: key.sessionId, projectId }]);
      else expect(before).toEqual([]);
      expect(registered()).toEqual([{ sessionId: key.sessionId, projectId }]);
      const receipt = { ...key, status: "accepted", turnId: "row-first-input" };
      for (const id of ["original", "repeat"])
        expect(
          (await request(second, id, "session-v2/sessions/getInputReceipt", key)).result,
        ).toEqual(receipt);
      expect(dispatch.map((row) => row.inputId)).toEqual([key.inputId]);
      if (window === "after completion") {
        // The browser and another tab share one queue, independent of the run receipt.
        const queue = "session-v2/sessions/queue";
        const target = { hostId, sessionId: key.sessionId };
        const read = await request(second, "queue-list", queue, { ...target, action: { kind: "read" } });
        expect(read.result).toMatchObject({ ...target, items: [] });
        const generation = read.result.generation;
        const queued = await request(second, "queue-add", queue, { ...target, action: {
          kind: "enqueue", generation, item: { id: "next", inputId: "next", text: "later" },
        } });
        expect(queued.result).toMatchObject({ items: [{ text: "later", mine: true }] });
        const other = await request(observer, "queue-watch", queue, { ...target, action: { kind: "read" } });
        expect(other.result).toEqual(queued.result);
        const removed = await request(observer, "queue-drop", queue, { ...target, action: {
          kind: "cancel", generation, id: "next", expected: other.result.version,
        } });
        expect(removed.result).toMatchObject({ items: [] });
      }
    } finally {
      db.close();
    }
  },
);

test("Hub session versions are isolated across tabs sharing a login and across reconnects", async () => {
  const { server } = await fixture();
  const { cookie } = await login(server, true);
  const old = await connect(server, cookie);
  const next = await connect(server, cookie);
  let sequence = 0;
  const ask = (tab: typeof old, method: string, params: object) => {
    const id = String(++sequence);
    tab.send(id, method, params);
    return tab.wait((message) => message.id === id);
  };
  const [a, b] = await Promise.all([
    ask(old, "initialize", { sessionVersions: [2] }),
    ask(next, "initialize", { sessionVersions: [3, 2], inputReceipts: true, ordinaryInput: true }),
  ]);
  expect(a.error.code).toBe(-32020);
  const { hostId } = sessionV3.initialize.result.parse(b.result);
  const projects = "session-v2/projects/list";
  const list = "session-v2/sessions/list";
  expect(sessionV3.initialize.result.parse(b.result)).toEqual({
    sessionVersion: 3,
    hostId,
    capabilities: {
      methods: [
        projects,
        "session-v2/sessions/open",
        "session-v2/turns/list",
        "session-v2/items/list",
        "session-v2/items/read",
        "session-v2/sessions/changes",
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
      inputReceipts: true,
      ordinaryInput: true,
    },
  });
  const { projectId } = (await ask(next, projects, { hostId })).result.projects[0];
  const project = { hostId, projectId };
  const scope = { ...project, sessionId: "unregistered" };
  expect((await ask(next, "initialize", { sessionVersions: [1, 2] })).error.code).toBe(-32020);
  expect((await ask(next, "initialize", { sessionVersions: [2], unknown: true })).error.code).toBe(
    -32602,
  );
  const methods = [
    ...sessionV3ReadMethods.filter((m) => !b.result.capabilities.methods.includes(m)),
  ];
  const [legacy, ...unavailable] = await Promise.all([
    ask(old, list, project),
    ...methods.map((method) => ask(next, method, method === list ? project : scope)),
    ask(old, "session-v2/sessions/open", scope),
    ask(next, "session-v2/unknown", {}),
    ask(next, "constructor", {}),
  ]);
  expect(legacy.error.code).toBe(-32600);
  for (const reply of unavailable) expect(reply.error?.code).toBe(-32601);
  for (const type of ["session_detail", "output_journal", "output_coverage", "sessions"]) {
    expect((await ask(next, "agent/query", { type, sessionId: scope.sessionId })).error?.code).toBe(
      -32601,
    );
  }
  expect(
    (await ask(next, "serve/sessionRunStatus", { sessionIds: [scope.sessionId] })).result,
  ).toBeDefined();
  const key = { ...scope, operationId: "op", inputId: "input" };
  const submit = "session-v2/sessions/submitInput";
  const input = { ...key, channel: "native", input: { task: "t", uploadIds: ["x".repeat(32)] } };
  const rejected = sessionV3[submit].result.parse((await ask(next, submit, input)).result);
  expect(rejected.receipt.status).toBe("rejected");
  expect((await ask(next, "session-v2/sessions/getInputReceipt", key)).result).toEqual(
    rejected.receipt,
  );
  expect((await ask(old, submit, input)).error.code).toBe(-32600);
  next.ws.terminate();
  const replacement = await connect(server, cookie);
  expect((await ask(replacement, list, project)).error.code).toBe(-32600);
  expect((await ask(replacement, "initialize", { sessionVersions: [] })).error.code).toBe(-32602);
  expect((await ask(replacement, list, project)).error.code).toBe(-32600);
  expect(
    (await ask(replacement, "initialize", { sessionVersions: [3] })).result.sessionVersion,
  ).toBe(3);
  expect((await ask(replacement, list, project)).result.sessions).toEqual([]);
  await ask(replacement, "initialize", { sessionVersions: [2] });
  expect((await ask(replacement, list, project)).result.sessions).toEqual([]);
});

test("Hub records a worker's refusal, and answers an accepted input while its turn runs", async () => {
  const { server, dir } = await fixture({ script: receiptWorkerScript() });
  const { cookie } = await login(server, true);
  const tab = await connect(server, cookie);
  const observer = await connect(server, cookie);
  let next = 0;
  const ask = (client: typeof tab, method: string, params: unknown) => {
    const id = "ask-" + ++next;
    client.send(id, method, params);
    return client.wait((message) => message.id === id);
  };
  const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };
  const { hostId } = (await ask(tab, "initialize", hello)).result;
  await ask(observer, "initialize", hello);
  const { projectId } = (await ask(tab, "session-v2/projects/list", { hostId })).result.projects[0];
  const submit = (inputId: string, task: string) =>
    ask(tab, "session-v2/sessions/submitInput", {
      ...key(inputId),
      channel: "native",
      input: { task },
    });
  const key = (inputId: string) => ({
    hostId,
    projectId,
    sessionId: "work-" + inputId,
    operationId: inputId,
    inputId,
  });
  for (const [id, task, message] of [
    ["a", "refused", "No such model"],
    ["b", "ended early", "no vision"],
  ] as const) {
    const rejected = { ...key(id), status: "rejected", message };
    expect((await submit(id, task)).result).toEqual({ receipt: rejected });
    expect((await ask(observer, "session-v2/sessions/getInputReceipt", key(id))).result).toEqual(
      rejected,
    );
  }
  writeFileSync(join(dir, "data", "worker", "persist-c"), "");
  // Nothing in the turn finishes it here: the answer comes from the acceptance.
  expect((await submit("c", "keeps running")).result).toEqual({
    receipt: { ...key("c"), status: "accepted", turnId: "row-c" },
  });
  expect(
    (await ask(observer, "serve/sessionRunStatus", { sessionIds: ["work-c"] })).result.sessions,
  ).toEqual([{ sessionId: "work-c", running: true }]);

  // The socket closes before the preceding turn ends. No browser claims
  // the queue and the observer does not even select this Session.
  const queue = "session-v2/sessions/queue";
  const target = { hostId, sessionId: "work-c", dispatchInfo: 1 };
  const read = await ask(tab, queue, { ...target, action: { kind: "read" } });
  const item = { id: "offline", text: "later", inputId: "offline", payload: { task: "later" } };
  const added = await ask(tab, queue, {
    ...target, action: { kind: "enqueue", generation: read.result.generation, item },
  });
  expect(added.result).toMatchObject({ hostDispatch: true, items: [{ id: "offline" }] });
  tab.ws.terminate();
  const root = join(dir, "data", "worker");
  writeFileSync(join(root, "persist-offline"), "");
  writeFileSync(join(root, "finish-c"), "");
  await observer.wait(event => event.method === "test/inputWritten" && event.params.inputId === "offline");
  writeFileSync(join(root, "finish-offline"), "");
  const receipt = await ask(observer, "session-v2/sessions/getInputReceipt", {
    ...key("offline"), sessionId: "work-c",
  });
  expect(receipt.result).toMatchObject({ status: "accepted", turnId: "row-offline" });
  expect((await ask(observer, queue, { ...target, action: { kind: "read" } })).result.items)
    .toEqual([]);
  expect(readFileSync(join(root, "dispatch.jsonl"), "utf8").split("\n")
    .filter(line => line.includes('"inputId":"offline"'))).toHaveLength(1);
});

test("Hub ordinary input receipts survive missing output, competing tabs and restart", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const { server, dir, boot, cwd, workerEntryPath } = await fixture({
    script: receiptWorkerScript(),
  });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  const second = await connect(server, cookie);
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  server.bridge.ensureWorker(cwd);
  const marker = await first.wait((message) => message.method === "test/fixtureReady");
  expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
  expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));
  const request = (client: typeof first, id: string, method: string, params: unknown) => {
    client.send(id, method, params);
    return client.wait((message) => message.id === id);
  };
  const hello = await request(first, "hello", "initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  });
  expect(hello.result?.capabilities).toMatchObject({ inputReceipts: true, ordinaryInput: true });
  const hostId = hello.result.hostId;
  await request(second, "second-hello", "initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  });
  const listing = await request(first, "projects", "session-v2/projects/list", { hostId });
  const projectId = listing.result.projects[0].projectId;
  const key = {
    hostId,
    projectId,
    sessionId: "receipt-work",
    operationId: "op-a",
    inputId: "input-a",
  };
  const root = join(dir, "data", "worker");
  const submits = "session-v2/sessions/submitInput";
  const receipts = "session-v2/sessions/getInputReceipt";
  const send = (client: typeof first, transport: string, inputKey: typeof key, task: string) =>
    request(client, transport, submits, { ...inputKey, channel: "native", input: { task } });
  const lookup = async (client: typeof first, transport: string, inputKey = key) =>
    (await request(client, transport, receipts, inputKey)).result;
  expect(await send(first, "transport-1", key, "same text")).toMatchObject({
    result: { receipt: { ...key, status: "unknown" } },
  });
  expect(await lookup(second, "before-state")).toEqual({ ...key, status: "unknown" });
  expect(existsSync(join(root, "sessions", key.sessionId))).toBe(false);
  expect((await send(second, "transport-2", key, "same text")).result.receipt).toEqual({
    ...key,
    status: "unknown",
  });
  first.ws.terminate();
  writeFileSync(join(root, "persist-input-a"), "");
  await second.wait((message) => message.method === "test/inputWritten");
  expect(await lookup(second, "first-receipt")).toEqual({
    ...key,
    status: "accepted",
    turnId: "row-input-a",
  });
  expect(second.received.filter((message) => message.method === "agent/streamEvent")).toEqual([]);
  // agent/run-only clients (Desktop cloud projects) learn that this Session is read-only there.
  const listed = (await (
    await fetch(`${server.url}/api/v1/sessions`, {
      headers: { cookie, origin: server.url },
    })
  ).json()) as { sessions: Array<{ sessionId: string; inputProtocol?: string }> };
  expect(listed.sessions.find((row) => row.sessionId === key.sessionId)?.inputProtocol).toBe(
    "session-v2",
  );
  const opened = await request(second, "owned-detail", "session-v2/sessions/open", {
    hostId,
    sessionId: key.sessionId,
  });
  expect(opened.result.session).toMatchObject({ sessionId: key.sessionId, projectId });
  writeFileSync(join(root, "finish-input-a"), "");
  await second.wait(
    (message) =>
      message.method === "serve/sessionStatus" &&
      message.params?.sessionId === key.sessionId &&
      message.params.running === false,
  );
  const next = { ...key, operationId: "op-b", inputId: "input-b" };
  expect((await send(second, "continuation", next, "same text")).result.receipt.status).toBe(
    "unknown",
  );
  writeFileSync(join(root, "persist-input-b"), "");
  await second.wait((message) => message.params?.inputId === "input-b");
  expect(await lookup(second, "second-receipt", next)).toEqual({
    ...next,
    status: "accepted",
    turnId: "row-input-b",
  });
  const rejected = { ...key, operationId: "op-d", inputId: "input-d", sessionId: "rejected-work" };
  expect(
    await request(second, "rejected", submits, {
      ...rejected,
      channel: "native",
      input: { task: "declined", uploadIds: ["x".repeat(32)] },
    }),
  ).toMatchObject({
    result: {
      receipt: { ...rejected, status: "rejected", message: "upload not found or expired" },
    },
  });
  const unresolved = {
    ...key,
    sessionId: "uncertain-work",
    operationId: "op-c",
    inputId: "input-c",
  };
  expect((await send(second, "lost", unresolved, "leave unresolved")).result.receipt.status).toBe(
    "unknown",
  );
  await second.wait(
    (message) =>
      message.method === "serve/sessionStatus" &&
      message.params?.sessionId === unresolved.sessionId &&
      message.params?.running,
  );
  // A reconnecting tab replaces missed notifications with an ordered snapshot.
  const statuses = second.received.filter((message) => message.method === "serve/sessionStatus");
  const revisions = statuses.map((message) => message.params.revision as number);
  expect(revisions.every((value, index) => index === 0 || value > revisions[index - 1]!)).toBe(
    true,
  );
  const snapshot = await request(second, "run-status", "serve/sessionRunStatus", {
    sessionIds: [key.sessionId, unresolved.sessionId, key.sessionId],
  });
  expect(snapshot.result.revision).toBeGreaterThanOrEqual(revisions.at(-1)!);
  const latest = (sessionId: string) =>
    statuses.filter((message) => message.params.sessionId === sessionId).at(-1)!.params.running;
  // Both continuations are still running; duplicates are answered once.
  expect(snapshot.result).toEqual({
    revision: snapshot.result.revision,
    sessions: [
      { sessionId: key.sessionId, running: latest(key.sessionId) },
      { sessionId: unresolved.sessionId, running: true },
    ],
  });
  expect(latest(key.sessionId)).toBe(true);
  expect(
    await request(second, "run-status-invalid", "serve/sessionRunStatus", {
      sessionIds: ["../outside"],
    }),
  ).toMatchObject({ error: { code: -32602 } });
  await server.close();
  const restarted = await boot();
  const replacement = await connect(restarted, cookie);
  await request(replacement, "replacement-hello", "initialize", {
    sessionVersions: [3],
    inputReceipts: true,
  });
  expect(await lookup(replacement, "recovered")).toEqual({
    ...key,
    status: "accepted",
    turnId: "row-input-a",
  });
  expect(await lookup(replacement, "recovered-rejection", rejected)).toEqual({
    ...rejected,
    status: "rejected",
    message: "upload not found or expired",
  });
  expect(await send(replacement, "conflict", key, "changed text")).toMatchObject({
    error: { code: -32022 },
  });
  expect(
    await request(replacement, "disabled-legacy", "agent/run", {
      sessionId: key.sessionId,
      task: "do not bypass receipt admission",
    }),
  ).toMatchObject({ error: { code: -32601 } });
  expect(
    (await send(replacement, "id-reused", unresolved, "leave unresolved")).result.receipt,
  ).toEqual({ ...unresolved, status: "unknown" });
  const readLines = (file: string) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const dispatched = readLines(join(root, "dispatch.jsonl"));
  expect(dispatched.map(({ inputId }) => inputId)).toEqual(["input-a", "input-b", "input-c"]);
  expect(new Set(dispatched.map(({ transportId }) => transportId)).size).toBe(3);
  const rows = readLines(join(root, "sessions", key.sessionId, "transcript.jsonl"));
  expect(rows.map(({ id, data }) => [id, data.content])).toEqual([
    ["row-input-a", "same text"],
    ["row-input-b", "same text"],
  ]);
  console.log(
    "SV13_HUB_COUNTS",
    JSON.stringify({
      server: import.meta.resolve("./headless-server.js"),
      host: import.meta.resolve("@cjhyy/code-shell-host/session-v2"),
      worker: marker.params,
      dispatched,
      rows: rows.map(({ id }) => id),
      accepted: [key.inputId, next.inputId],
      rejected: [rejected.inputId],
      unknown: [unresolved.inputId],
    }),
  );
});

test("Hub WS reads the registered journal through v3 across restart and login revocation", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const { server, dir, boot, cwd, workerEntryPath } = await fixture({
    script: receiptWorkerScript(),
  });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  const observer = await connect(server, cookie);
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  server.bridge.ensureWorker(cwd);
  const marker = await first.wait((message) => message.method === "test/fixtureReady");
  expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
  expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));
  let n = 0;
  const ask = async (tab: typeof first, method: string, params: unknown) => {
    const id = `output-${++n}`;
    tab.send(id, method, params);
    return tab.wait((message) => message.id === id);
  };
  const read = "session-v2/sessions/open",
    detail = "session-v2/items/read";
  await ask(observer, "initialize", { sessionVersions: [3], inputReceipts: true });
  const hello = (
    await ask(first, "initialize", {
      sessionVersions: [3],
      inputReceipts: true,
      ordinaryInput: true,
    })
  ).result;
  const { hostId } = hello;
  const { projectId } = (await ask(first, "session-v2/projects/list", { hostId })).result
    .projects[0];
  const scope = { hostId, projectId, sessionId: "output-pages" };
  const key = { ...scope, operationId: "output-operation", inputId: "output-input" };
  const root = join(dir, "data", "worker");
  const submit = await ask(first, "session-v2/sessions/submitInput", {
    ...key,
    channel: "native",
    input: { task: "one physical dispatch" },
  });
  expect(submit.result.receipt.status).toBe("unknown");
  const address = { hostId, sessionId: scope.sessionId };
  const before = await ask(observer, read, address);
  console.log("SV13_OUTPUT_ADMISSION", JSON.stringify({ key, before, marker: marker.params }));
  expect(hello.capabilities.methods).toEqual(expect.arrayContaining([read, detail]));
  expect(before.error?.code).toBe(-32010);
  writeFileSync(join(root, "persist-output-input"), "");
  await observer.wait((message) => message.method === "test/inputWritten");
  const receipt = await ask(observer, "session-v2/sessions/getInputReceipt", key);
  expect(receipt.result).toMatchObject({ status: "accepted" });
  expect((await ask(observer, read, address)).result.session).toMatchObject(scope);
  const sessions = new SessionManager(join(root, "sessions"));
  const state = sessions.readSessionState(scope.sessionId)!;
  sessions.startSessionRun(state, "row-output-input");
  const output = new SessionOutputJournal(
    join(root, "sessions"),
    scope.sessionId,
    "row-output-input",
  );
  const runId = "row-output-input";
  output.append({ type: "session_started", sessionId: scope.sessionId, runId, promptTokens: 0 });
  output.append({ type: "text_delta", text: "first frame", runId });
  const long = "verified-𠮷".repeat(10000);
  output.append({ type: "text_delta", text: long, runId });
  const page = sessionV3[read].result.parse((await ask(observer, read, address)).result);
  expect(page.turns).toHaveLength(1);
  const turnId = "row-output-input";
  const items = "session-v2/items/list";
  const turn = { ...address, turnId };
  const firstItems = sessionV3[items].result.parse((await ask(observer, items, turn)).result);
  const answer = firstItems.data.find((row) => row.type === "agentMessage");
  expect(answer).toBeDefined();
  const body = await ask(observer, detail, {
    ...turn,
    itemIds: [answer!.itemId],
    range: { field: "text", offset: 0, length: 11 },
  });
  expect(JSON.stringify(body.result)).toContain("first frame");
  output.append({ type: "turn_complete", reason: "completed", runId });
  expect((await ask(observer, detail, { ...turn, itemIds: ["absent"] })).result.missing).toEqual([
    "absent",
  ]);
  expect((await ask(observer, items, { ...turn, cursor: "invalid" })).error.code).toBe(-32602);
  expect(
    (await ask(observer, "session-v2/sessions/list", { hostId, projectId })).result.sessions[0],
  ).toMatchObject(scope);
  await server.close();
  const restarted = await boot();
  const replacement = await connect(restarted, cookie);
  await ask(replacement, "initialize", { sessionVersions: [3] });
  expect((await ask(replacement, read, address)).result.turns[0].turnId).toBe(turnId);
  const dispatch = readFileSync(join(root, "dispatch.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  expect(dispatch.map((row) => row.inputId)).toEqual([key.inputId]);
  const secondDevice = await login(restarted);
  const deniedTab = await connect(restarted, secondDevice.cookie);
  await ask(deniedTab, "initialize", { sessionVersions: [3] });
  expect((await ask(deniedTab, read, address)).result.session).toMatchObject(scope);
  const disconnected = once(deniedTab.ws, "close");
  expect(
    (
      await fetch(`${restarted.url}/api/v1/auth/sessions/${secondDevice.body.session.id}`, {
        method: "DELETE",
        headers: { cookie, origin: restarted.url },
      })
    ).status,
  ).toBe(200);
  expect((await disconnected)[0]).toBe(4401);
  await expect(connect(restarted, secondDevice.cookie)).rejects.toBeDefined();
  truncateSync(join(root, "sessions", scope.sessionId, "output-journal.jsonl"), 0);
  const damaged = await ask(replacement, read, address);
  expect(JSON.stringify(damaged)).not.toContain("first frame");
});

test("Hub reopens a Session still recorded as running only after its worker confirms the run is over", async () => {
  const script = receiptWorkerScript().replace(
    "} else reply(m.id,{echo:m.params});",
    `} else if (m.method === 'agent/closeSession' && m.params.onlyIfIdle) {
      if (!fs.existsSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'busy'))) reply(m.id, {ok: true});
      else process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: m.id, error: {code: -32602, message: 'Session is not idle'},
      }) + '\\n');
    } else reply(m.id,{echo:m.params});`,
  );
  const { server, dir, boot } = await fixture({ script });
  const { cookie } = await login(server, true);
  const tab = await connect(server, cookie);
  let n = 0;
  const ask = async (method: string, params: unknown) => {
    const id = `stale-${++n}`;
    tab.send(id, method, params);
    return tab.wait((message) => message.id === id);
  };
  const { hostId } = (await ask("initialize", { sessionVersions: [3], inputReceipts: true }))
    .result;
  const { projectId } = (await ask("session-v2/projects/list", { hostId })).result.projects[0];
  const address = { hostId, sessionId: "stale-run" };
  const open = () => ask("session-v2/sessions/open", address);
  const key = { ...address, projectId, operationId: "stale-operation", inputId: "stale-input" };
  await ask("session-v2/sessions/submitInput", {
    ...key,
    channel: "native",
    input: { task: "question" },
  });
  const root = join(dir, "data", "worker");
  writeFileSync(join(root, "persist-stale-input"), "");
  await tab.wait((message) => message.method === "test/inputWritten");
  expect((await ask("session-v2/sessions/getInputReceipt", key)).result.status).toBe("accepted");
  const sessions = new SessionManager(join(root, "sessions"));
  const cutOff = (runId: string) => {
    const { sessionId } = address;
    sessions.startSessionRun(sessions.readSessionState(sessionId)!, runId);
    const output = new SessionOutputJournal(join(root, "sessions"), sessionId, runId);
    output.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
    sessions.updateSessionState(sessionId, { outputRecoveryIncomplete: true });
  };
  cutOff("row-stale-input");
  const refused = async () => {
    expect((await open()).error?.code).toBe(-32603);
    expect(sessions.readSessionState(address.sessionId)).toMatchObject({
      status: "active",
      outputRecoveryIncomplete: true,
    });
  };
  // The Hub itself still waits for this run.
  await refused();
  writeFileSync(join(root, "busy"), "");
  writeFileSync(join(root, "finish-stale-input"), "");
  await tab.wait((message) => message.method === "serve/sessionStatus" && !message.params.running);
  // The Hub knows of none, but the worker started one of its own.
  await refused();
  rmSync(join(root, "busy"));
  expect((await open()).result.session).toMatchObject({ ...address, runState: "idle" });
  const healed = () => {
    const { status, outputRecoveryIncomplete } = sessions.readSessionState(address.sessionId)!;
    return status === "aborted_streaming" && !outputRecoveryIncomplete;
  };
  expect(healed()).toBe(true);
  // A run that ended together with the whole Hub is settled when the Hub starts again.
  await server.close();
  cutOff("row-second-run");
  await boot();
  for (let i = 0; i < 400 && !healed(); i++) await Bun.sleep(25);
  expect(healed()).toBe(true);
});

type BrowserFrame = { id: string; method: string; params: Record<string, string> };
type HubApp = ReturnType<typeof useHubController>;
/** The v3 items the Hub workbench renders, read from the shared-client feed. */
const feedItems = (app: HubApp, type: "userMessage" | "agentMessage") =>
  (app.sessionFeed?.items ?? []).filter((item) => item.type === type) as any[];
const feedUsers = (app: HubApp) => feedItems(app, "userMessage");
const feedAnswers = (app: HubApp) => feedItems(app, "agentMessage");
/** Every user line on screen: published v3 items, then this page's unpublished inputs. */
const shownInputs = (app: HubApp) => [
  ...feedUsers(app).map((item) => ({
    clientMessageId: item.clientMessageId,
    text: item.text.text,
  })),
  ...(app.sessionFeed?.optimistic ?? []).map(({ clientMessageId, text, status }) => ({
    clientMessageId,
    text,
    status,
  })),
];
/** Old Workbench reads that the v3 Hub must never send again. */
const retiredReads = (frames: BrowserFrame[]) =>
  frames.filter(
    (frame) =>
      [
        "serve/sessionOutputPage",
        "session-v2/resolve",
        "session-v2/sessions/readOutput",
        "session-v2/sessions/readItem",
      ].includes(frame.method) ||
      (frame.method === "agent/query" &&
        ["session_detail", "output_journal", "output_coverage"].includes(frame.params.type!)),
  );

function browserFixture(
  server: HeadlessServer,
  cookie: string,
  acceptReply: (packet: any, frame: BrowserFrame | undefined, ws: WebSocket) => boolean = () =>
    true,
) {
  const frames: BrowserFrame[] = [];
  class BrowserSocket {
    static OPEN = WebSocket.OPEN;
    private readonly socket: WebSocket;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    constructor(url: string) {
      expect(url).toBe(server.url.replace(/^http:/, "ws:") + "/ws");
      const ws = (this.socket = new WebSocket(url, { headers: { origin: server.url, cookie } }));
      sockets.push(ws);
      ws.on("open", () => this.onopen?.());
      ws.on("error", () => {});
      ws.on("close", (code) => this.onclose?.({ code }));
      ws.on("message", (line) => {
        const data = String(line);
        const packet = JSON.parse(data);
        const frame = frames.findLast((entry) => entry.id === packet.id);
        if (acceptReply(packet, frame, ws)) this.onmessage?.({ data });
      });
    }
    get readyState() {
      return this.socket.readyState;
    }
    close() {
      this.socket.close();
    }
    send(raw: string) {
      frames.push(JSON.parse(raw));
      this.socket.send(raw);
    }
  }
  ensureMiniDom();
  const fetchBefore = globalThis.fetch;
  const socketBefore = globalThis.WebSocket;
  const locationBefore = Object.getOwnPropertyDescriptor(globalThis, "location");
  const windowLocationBefore = Object.getOwnPropertyDescriptor(window, "location");
  const historyBefore = Object.getOwnPropertyDescriptor(window, "history");
  const location = new URL(server.url);
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  Object.defineProperty(window, "location", { configurable: true, value: location });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState() {} } });
  globalThis.WebSocket = BrowserSocket as unknown as typeof globalThis.WebSocket;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), server.url);
    expect(url.origin).toBe(server.url);
    const headers = new Headers(init?.headers);
    headers.set("cookie", cookie);
    headers.set("origin", server.url);
    return fetchBefore(url, { ...init, headers, redirect: "error" });
  }) as typeof fetch;
  return {
    frames,
    restore: () => {
      globalThis.fetch = fetchBefore;
      globalThis.WebSocket = socketBefore;
      for (const [target, key, descriptor] of [
        [globalThis, "location", locationBefore],
        [window, "location", windowLocationBefore],
        [window, "history", historyBefore],
      ] as const) {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else Reflect.deleteProperty(target, key);
      }
    },
  };
}

test.each([false, true])(
  "a new Hub workbench continues a completed Core turn (restart=%s)",
  async (restart) => {
    const execPath = realpathSync(Bun.which("node")!);
    const { workerEntryPath: coreEntry, codingCapabilityModule } =
      nativeNodeWorkerFixture(execPath);
    let release!: () => void;
    const firstReply = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstRequest = Promise.withResolvers<void>();
    const mainRequests: string[] = [];
    const longReply = "完整的𠮷输出".repeat(24000);
    const model = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      if (req.url !== "/v1/chat/completions" || request.model !== "gpt-4o-mini") {
        res.writeHead(400).end();
        return;
      }
      const firstMain = request.tools?.length && mainRequests.length === 0;
      if (request.tools?.length) {
        mainRequests.push(JSON.stringify(request.messages));
        if (firstMain) {
          firstRequest.resolve();
          await firstReply;
        }
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: object, finish_reason: string | null) =>
        res.write(
          `data: ${JSON.stringify({
            id: "sv13-local",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o-mini",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      send({ role: "assistant", content: "Synthetic Hub answer" }, null);
      if (firstMain && !restart) {
        for (let i = 0; i < longReply.length; i += 7000)
          send({ content: longReply.slice(i, i + 7000) }, null);
      }
      send({}, "stop");
      res.end("data: [DONE]\n\n");
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const { port } = model.address() as { port: number };
    const submit = "session-v2/sessions/submitInput";
    const lookup = "session-v2/sessions/getInputReceipt";
    let browser: ReturnType<typeof browserFixture> | undefined;
    let page:
      | Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHubController>>>>
      | undefined;
    try {
      const { server, dir, boot, cwd, workerEntryPath } = await fixture({
        execPath,
        workerCapabilityModules: codingCapabilityModule,
        configure(workspace) {
          mkdirSync(join(workspace, ".code-shell"));
          writeFileSync(
            join(workspace, ".code-shell", "settings.local.json"),
            JSON.stringify({
              autoUpdates: false,
              credentials: [
                {
                  id: "fixture",
                  catalogId: "openai",
                  apiKey: "synthetic-only",
                  baseUrl: `http://127.0.0.1:${port}/v1`,
                },
              ],
              modelConnections: [
                {
                  id: "sv13-fixture",
                  catalogId: "openai",
                  tag: "text",
                  model: "gpt-4o-mini",
                  credentialId: "fixture",
                },
              ],
              defaults: { text: "sv13-fixture" },
            }),
          );
        },
        script: `
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const core = ${JSON.stringify(coreEntry)};
if (fs.realpathSync(core) !== core || fs.realpathSync(process.execPath) !== ${JSON.stringify(execPath)}
    || process.env.CODE_SHELL_CAPABILITY_MODULES !== ${JSON.stringify(codingCapabilityModule)})
  throw Error('Unexpected compiled Worker fixture path');
import(${JSON.stringify(pathToFileURL(coreEntry).href)}).then(() => {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { method, id, params } = JSON.parse(line);
    if (method === 'agent/run') fs.appendFileSync(path.join(process.env.CODE_SHELL_DATA_ROOT,
      'core-dispatch.jsonl'), JSON.stringify({ id, inputId: params.clientMessageId, pid: process.pid })+'\\n');
  });
  process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'test/coreFixtureReady',
    params:{core, entry:__filename, runtime:process.execPath, pid:process.pid,
      thread:require('node:worker_threads').threadId}})+'\\n');
});
`,
      });
      const { cookie } = await login(server, true);
      const ready = async (endpoint: HeadlessServer) => {
        const observation = await connect(endpoint, cookie);
        expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
        endpoint.bridge.ensureWorker(cwd);
        const marker = await observation.wait((event) => event.method === "test/coreFixtureReady");
        expect(marker.params).toMatchObject({
          core: coreEntry,
          entry: workerEntryPath,
          runtime: execPath,
          thread: 0,
        });
        observation.send("init", "initialize", { sessionVersions: [3], inputReceipts: true });
        await observation.wait((event) => event.id === "init");
        return observation;
      };
      const initial = await ready(server);
      browser = browserFixture(server, cookie, (_packet, frame) => frame?.method !== submit);
      page = await renderHook(() => useHubController({ hub: true }));
      const app = () => page!.result.current;
      await waitForRender("first Hub tab connected", () => app().connection === "open");
      await act(async () => app().setDraft("first SV13 Core turn"));
      await act(async () => {
        expect(app().send()).toBe(true);
      });
      // Worker startup and the first HTTP request are not React renders.
      await act(async () => firstRequest.promise);
      expect(mainRequests).toHaveLength(1);
      expect(browser.frames.filter((frame) => frame.method === lookup)).toEqual([]);
      const first = browser.frames.find((frame) => frame.method === submit)!;
      const { hostId, projectId, sessionId, inputId, operationId } = first.params;
      const root = join(dir, "data", "worker");
      const readLines = (file: string) =>
        readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      const users = () =>
        readLines(join(root, "sessions", sessionId!, "transcript.jsonl")).filter(
          (row) => row.data?.role === "user" && !row.data.injected,
        );
      const dispatch = () => readLines(join(root, "core-dispatch.jsonl"));
      const [firstRow] = users();
      expect(firstRow.data.clientMessageId).toBe(inputId);
      expect(dispatch().map((row) => row.inputId)).toEqual([inputId!]);
      await page.unmount();
      page = undefined;
      browser.restore();
      browser = undefined;
      if (!restart) {
        browser = browserFixture(server, cookie);
        page = await renderHook(() => useHubController({ hub: true }));
        await waitForRender(
          "another Hub tab connected before model output",
          () => app().connection === "open",
        );
        await act(async () => {
          await app().selectSession(sessionId!);
        });
        await waitForRender("another Hub tab reads the durable user before model output", () =>
          feedUsers(app()).some((item) => item.clientMessageId === inputId),
        );
        expect(feedUsers(app())).toMatchObject([{ clientMessageId: inputId }]);
        expect(feedAnswers(app()).some((item) => item.text.text.length > 0)).toBe(false);
        expect(browser.frames.some((frame) => frame.method === lookup)).toBe(false);
        expect(dispatch()).toHaveLength(1);
        await page.unmount();
        page = undefined;
        browser.restore();
        browser = undefined;
      }
      release();
      await initial.wait(
        (event) =>
          event.method === "serve/sessionStatus" &&
          event.params.sessionId === sessionId &&
          !event.params.running,
        20_000,
      );
      const endpoint = restart ? (await server.close(), await boot()) : server;
      const observation = restart ? await ready(endpoint) : initial;
      if (!restart) {
        observation.send("native-history-proof", "session-v2/sessions/open", { hostId, sessionId });
        const proof = await observation.wait((event) => event.id === "native-history-proof");
        expect(proof.result.turns.length).toBeGreaterThan(0);
      }
      browser = browserFixture(endpoint, cookie);
      page = await renderHook(() => useHubController({ hub: true }));
      await waitForRender("new Hub tab connected", () => app().connection === "open");
      await act(async () => {
        await app().selectSession(sessionId!);
      });
      if (!restart) {
        await waitForRender("the Core answer is visible", () => feedAnswers(app()).length > 0);
        for (let pages = 0; app().sessionFeed?.hasOlder && pages < 8; pages++)
          await act(async () => {
            await app().sessionFeed!.loadOlder!();
          });
        expect(app().sessionFeed?.hasOlder).toBeFalsy();
        const answers = feedAnswers(app());
        expect(answers).toHaveLength(1);
        // The first page carries a preview only; the full answer comes from items/read ranges.
        expect(answers[0].text.truncated).toBe(true);
        const full = await readHubField(app().sessionFeed!.readRange!, answers[0], "text");
        const hash = (text: string) => createHash("sha256").update(text).digest("hex");
        expect(full.status).toBe("ok");
        expect(hash((full as { text: string }).text)).toBe(
          hash("Synthetic Hub answer" + longReply),
        );
        expect(feedUsers(app())).toMatchObject([{ clientMessageId: inputId }]);
      }
      await waitForRender("new tab reads first user line", () =>
        feedUsers(app()).some((item) => item.clientMessageId === inputId),
      );
      expect(browser.frames.filter((frame) => frame.method === lookup)).toEqual([]);
      await act(async () => app().setDraft("second SV13 Core turn"));
      await act(async () => {
        expect(app().send()).toBe(true);
      });
      await waitForRender(
        "first manual follow-up attempted",
        () => browser!.frames.some((frame) => frame.method === submit) || !!app().error,
      );
      const follow = browser.frames.filter((frame) => frame.method === submit);
      console.log(
        "SV13_REPAIR_CORE",
        JSON.stringify({
          restart,
          sessionId,
          inputId,
          operationId,
          firstRow: firstRow.id,
          firstTransport: first.id,
          followSubmissions: follow,
          error: app().error,
          dispatch: dispatch(),
          users: users().length,
          main: mainRequests.length,
        }),
      );
      expect(follow).toHaveLength(1);
      expect(follow[0]!.params.inputId).not.toBe(inputId);
      await waitForRender(
        "Core follow-up persisted and completed",
        () => mainRequests.length === 2 && !app().running && !app().uncertain,
      );
      expect(mainRequests.map((messages) => messages.includes("second SV13 Core turn"))).toEqual([
        false,
        true,
      ]);
      expect(users().map((row) => row.data.clientMessageId)).toEqual([
        inputId!,
        follow[0]!.params.inputId!,
      ]);
      expect(dispatch().map((row) => row.inputId)).toEqual([inputId!, follow[0]!.params.inputId!]);
      expect(
        browser.frames.filter(
          (frame) => frame.method === lookup && frame.params.inputId === inputId,
        ),
      ).toEqual([]);
      observation.send("original-receipt", lookup, {
        hostId,
        projectId,
        sessionId,
        inputId,
        operationId,
      });
      const original = await observation.wait((event) => event.id === "original-receipt");
      expect(original.result).toMatchObject({
        inputId,
        operationId,
        status: "accepted",
        turnId: firstRow.id,
      });
      console.log(
        "SV13_REPAIR_CORE_FINAL",
        JSON.stringify({
          restart,
          receipt: original.result,
          dispatch: dispatch(),
          rows: users().map(({ id }) => id),
          main: mainRequests.length,
          coreEntry,
          execPath,
        }),
      );
      const opens = browser.frames.filter((frame) => frame.method === "session-v2/sessions/open");
      const ranges = browser.frames.filter((frame) => frame.method === "session-v2/items/read");
      const oldReads = retiredReads(browser.frames);
      console.log(
        "SV13_WORKBENCH_OUTPUT",
        JSON.stringify({
          restart,
          sessionId,
          inputId,
          followId: follow[0]!.params.inputId,
          opened: opens.map(({ id }) => id),
          ranges: ranges.length,
          longReplyBytes: restart ? 0 : Buffer.byteLength(longReply),
          legacy: oldReads.map(({ id, method }) => [id, method]),
        }),
      );
      expect(opens.length).toBeGreaterThan(0);
      if (!restart) expect(ranges.length).toBeGreaterThan(0);
      expect(oldReads).toEqual([]);
    } finally {
      release();
      await page?.unmount();
      browser?.restore();
      model.closeAllConnections();
      await new Promise<void>((resolve) => model.close(() => resolve()));
    }
  },
);

test("the real Hub workbench uses the loopback Host receipt after its submit response is lost", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const { server, dir, cwd, workerEntryPath } = await fixture({ script: receiptWorkerScript() });
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  const { cookie } = await login(server, true);
  const probe = await connect(server, cookie);
  server.bridge.ensureWorker(cwd);
  const marker = await probe.wait((message) => message.method === "test/fixtureReady");
  expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
  expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));

  const root = join(dir, "data", "worker");
  const method = "session-v2/sessions/submitInput";
  const receiptMethod = "session-v2/sessions/getInputReceipt";
  let lost = false;
  const browser = browserFixture(server, cookie, (packet, frame, ws) => {
    if (lost || frame?.method !== method) return true;
    expect(packet.result.receipt.status).toBe("unknown");
    lost = true;
    ws.terminate();
    return false;
  });
  const { frames } = browser;
  let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHubController>>>> | undefined;
  try {
    hook = await renderHook(() => useHubController({ hub: true }));
    const app = () => hook!.result.current;
    await waitForRender("loopback Hub connected", () => app().connection === "open");
    await act(async () => app().setDraft("loopback original"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("lost Hub input reply", () => lost && app().uncertain);
    const [sent] = frames.filter((frame) => frame.method === method);
    const { inputId, operationId, sessionId } = sent!.params;
    expect(inputId).not.toBe(operationId);
    await act(async () => app().setDraft("local follow-up"));
    writeFileSync(join(root, `persist-${inputId}`), "");
    await probe.wait(
      (message) => message.method === "test/inputWritten" && message.params.inputId === inputId,
    );
    await act(async () => app().retryConnection());
    await waitForRender("durable receipt restored", () => !app().uncertain);
    expect(app().draft).toBe("local follow-up");
    expect(shownInputs(app())).toEqual([
      { clientMessageId: inputId, text: "loopback original", status: "accepted" },
    ]);
    expect(retiredReads(frames)).toEqual([]);
    expect(frames.filter((frame) => frame.method === method)).toHaveLength(1);
    expect(frames.filter((frame) => frame.method === "agent/run")).toEqual([]);
    const lookups = frames.filter((frame) => frame.method === receiptMethod);
    expect(lookups.length).toBeGreaterThan(0);
    expect(
      lookups.every(
        ({ params }) => params.inputId === inputId && params.operationId === operationId,
      ),
    ).toBe(true);
    const dispatch = readFileSync(join(root, "dispatch.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const rows = readFileSync(join(root, "sessions", sessionId!, "transcript.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(dispatch.map((row) => row.inputId)).toEqual([inputId]);
    expect(rows.map((row) => row.id)).toEqual([`row-${inputId}`]);
    console.log(
      "SV13_LOOPBACK_COUNTS",
      JSON.stringify({
        sessionId,
        inputId,
        operationId,
        submitted: 1,
        queried: lookups.map(({ id }) => id),
        dispatch,
        rows: rows.map(({ id }) => id),
        worker: marker.params,
      }),
    );
  } finally {
    await hook?.unmount();
    browser.restore();
  }
});

test("the passcode workbench resumes after its persisted user row outlives the run reply", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const script = WORKER.replace(
    "    fs.writeFileSync(path.join(dir, 'transcript.jsonl'),",
    `    fs.appendFileSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'passcode-dispatch.jsonl'),
      JSON.stringify({ id: m.id, inputId: m.params.clientMessageId }) + '\\n');
    fs.appendFileSync(path.join(dir, 'transcript.jsonl'),`,
  )
    .replace("id:'one'", "id:'row-'+m.params.clientMessageId")
    .replace(
      "data:{role:'user',content:task}",
      "data:{role:'user',content:task,clientMessageId:m.params.clientMessageId}",
    );
  const { server, dir, cwd, workerEntryPath } = await fixture({ script, mode: "passcode" });
  const authenticated = await fetch(`${server.url}/?passcode=${PASSWORD}`, {
    headers: { accept: "text/html" },
    redirect: "manual",
  });
  expect(authenticated.status).toBe(303);
  const cookie = authenticated.headers.get("set-cookie")!.split(";")[0]!;
  expect(cookie).toContain("cs_access=");
  const observer = await connect(server, cookie);
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  server.bridge.ensureWorker(cwd);
  const marker = await observer.wait((event) => event.method === "test/fixtureReady");
  expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
  expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));

  let lost = false;
  let detailHasOriginal = false;
  const browser = browserFixture(server, cookie, (packet, frame, socket) => {
    if (!lost && frame?.method === "agent/run") {
      expect(packet.result).toBeDefined();
      lost = true;
      socket.terminate();
      return false;
    }
    if (frame && packet.result?.type === "session_detail") {
      const original = browser.frames.find((entry) => entry.method === "agent/run")!;
      detailHasOriginal ||= packet.result.data.transcript.some(
        (row: any) => row.data?.clientMessageId === original.params.clientMessageId,
      );
    }
    return true;
  });
  let page: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHubController>>>> | undefined;
  try {
    page = await renderHook(() => useHubController({ hub: false }));
    const app = () => page!.result.current;
    await waitForRender("initial passcode connection", () => app().connection === "open");
    await act(async () => app().setDraft("persisted first passcode input"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("lost passcode run result", () => lost && app().uncertain);
    await act(async () => app().setDraft("later passcode draft"));
    await act(async () => app().retryConnection());
    await waitForRender(
      "passcode reconnect reads original persisted input",
      () => app().connection === "open" && !app().loading && detailHasOriginal,
    );
    const frames = () => browser.frames.filter((frame) => frame.method === "agent/run");
    const first = frames()[0]!;
    expect(frames()).toHaveLength(1);
    expect(app().draft).toBe("later passcode draft");
    const readLines = (file: string) =>
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const root = join(dir, "data", "worker");
    const dispatch = () => readLines(join(root, "passcode-dispatch.jsonl"));
    expect(dispatch().map((row) => row.inputId)).toEqual([first.params.clientMessageId!]);
    console.log(
      "SV13_REPAIR_PASSCODE_RECONNECT",
      JSON.stringify({
        first: first.params,
        uncertain: app().uncertain,
        sent: frames().length,
        dispatch: dispatch(),
      }),
    );
    expect(app().uncertain).toBe(false);
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender(
      "the next passcode input is physically dispatched",
      () => dispatch().length === 2,
    );
    expect(frames()).toHaveLength(2);
    const second = frames()[1]!;
    expect(second.params.clientMessageId).not.toBe(first.params.clientMessageId);
    expect(dispatch().map((row) => row.inputId)).toEqual([
      first.params.clientMessageId!,
      second.params.clientMessageId!,
    ]);
    const rows = readLines(join(root, "sessions", first.params.sessionId!, "transcript.jsonl"));
    expect(rows.map((row) => row.data.clientMessageId)).toEqual([
      first.params.clientMessageId!,
      second.params.clientMessageId!,
    ]);
    console.log(
      "SV13_REPAIR_PASSCODE_FINAL",
      JSON.stringify({ dispatch: dispatch(), rows: rows.map((row) => row.id) }),
    );
  } finally {
    await page?.unmount();
    browser.restore();
  }
});

test("Hub keeps one visible user line when the Worker finishes without streaming", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const { server, dir, cwd, workerEntryPath } = await fixture({ script: receiptWorkerScript() });
  const { cookie } = await login(server, true);
  const probe = await connect(server, cookie);
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  server.bridge.ensureWorker(cwd);
  const marker = await probe.wait((event) => event.method === "test/fixtureReady");
  expect(realpathSync(marker.params.entry)).toBe(realpathSync(workerEntryPath));
  expect(realpathSync(marker.params.runtime)).toBe(realpathSync(process.execPath));
  const browser = browserFixture(server, cookie);
  let page: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHubController>>>> | undefined;
  try {
    page = await renderHook(() => useHubController({ hub: true }));
    const app = () => page!.result.current;
    await waitForRender("no-stream Hub connected", () => app().connection === "open");
    await act(async () => app().setDraft("quiet synthetic turn"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("no-stream Hub dispatched first input", () => app().uncertain);
    const first = browser.frames.find(
      (frame) => frame.method === "session-v2/sessions/submitInput",
    )!;
    const { sessionId, inputId } = first.params;
    const root = join(dir, "data", "worker");
    writeFileSync(join(root, `persist-${inputId}`), "");
    await probe.wait((event) => event.method === "test/inputWritten");
    writeFileSync(join(root, `finish-${inputId}`), "");
    await waitForRender("no-stream Hub confirmed input", () => !app().uncertain && !app().running);
    const visible = () =>
      shownInputs(app()).filter((item) => item.clientMessageId === inputId).length;
    expect(visible()).toBe(1);
    expect(probe.received.filter((event) => event.method === "agent/streamEvent")).toEqual([]);
    await act(async () => {
      await app().selectSession(sessionId!);
    });
    expect(visible()).toBe(1);
    expect(browser.frames.filter((frame) => frame.method === first.method)).toHaveLength(1);
    console.log(
      "SV13_REPAIR_QUIET",
      JSON.stringify({ sessionId, inputId, visible: visible(), workerStream: 0 }),
    );
  } finally {
    await page?.unmount();
    browser.restore();
  }
});

/**
 * v3 reads a Session from its published output journal only. `unpublished`:
 * the receipt fixture writes transcript rows and no journal at all, so a fresh
 * tab must say so explicitly and still continue it. The other variants
 * publish the first turn (with an attachment) the way Core does; the
 * continuation then has no journal (`absent`), only its own user (`later`) or
 * repeats the first user (`overlap`).
 */
async function verifyColdHubOutput(
  restart: boolean,
  coverage: "unpublished" | "absent" | "later" | "overlap",
) {
  const { server, boot, dir, cwd, workerEntryPath } = await fixture({
    script: receiptWorkerScript(),
  });
  const { cookie } = await login(server, true);
  const prepare = async (endpoint: HeadlessServer) => {
    const observer = await connect(endpoint, cookie);
    expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
    expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
    endpoint.bridge.ensureWorker(cwd);
    const proof = (await observer.wait((event) => event.method === "test/fixtureReady")).params;
    expect(realpathSync(proof.entry)).toBe(realpathSync(workerEntryPath));
    expect(realpathSync(proof.runtime)).toBe(realpathSync(process.execPath));
    observer.send("init", "initialize", { sessionVersions: [3], inputReceipts: true });
    await observer.wait((event) => event.id === "init");
    return observer;
  };
  let observer = await prepare(server);
  let endpoint = server;
  const submit = "session-v2/sessions/submitInput";
  const lookup = "session-v2/sessions/getInputReceipt";
  let held = false;
  let browser = browserFixture(server, cookie, (_packet, frame) => {
    if (frame?.method !== submit) return true;
    held = true;
    return false;
  });
  let tab: Awaited<ReturnType<typeof renderHook<HubApp>>> | undefined;
  const app = () => tab!.result.current;
  const freshTab = async (stage: string) => {
    await tab?.unmount();
    browser.restore();
    browser = browserFixture(endpoint, cookie);
    tab = await renderHook(() => useHubController({ hub: true }));
    await waitForRender(`${stage} workbench connected`, () => app().connection === "open");
  };
  try {
    tab = await renderHook(() => useHubController({ hub: true }));
    await waitForRender("initial workbench connected", () => app().connection === "open");
    await act(async () => app().setDraft("durable quiet first input"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("initial reply withheld", () => held);
    const {
      input: _input,
      channel: _channel,
      ...key
    } = browser.frames.find((frame) => frame.method === submit)!.params;
    const { sessionId, inputId } = key;
    expect(browser.frames.filter((frame) => frame.method === lookup)).toHaveLength(0);
    await tab.unmount();
    tab = undefined;
    browser.restore();

    const root = join(dir, "data", "worker");
    const sessionDir = join(root, "sessions", sessionId);
    const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
    writeFileSync(join(root, `persist-${inputId}`), "");
    await observer.wait((event) => event.method === "test/inputWritten");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR0kAAAAASUVORK5CYII=",
      "base64",
    );
    const sha256 = createHash("sha256").update(png).digest("hex");
    const leaf = `${sha256.slice(0, 16)}-quiet.png`;
    const attachment = { name: "quiet.png", mime: "image/png", size: png.byteLength };
    const attachmentId = `att_${sha256.slice(0, 16)}_${"b".repeat(36)}`;
    mkdirSync(join(cwd, ".code-shell", "attachments", sessionId), { recursive: true });
    writeFileSync(join(cwd, ".code-shell", "attachments", sessionId, leaf), png);
    const historyAttachments = {
      text: "durable quiet first input",
      files: [{ ...attachment, leaf, sha256, attachmentId }],
    };
    const published = coverage !== "unpublished";
    // Publish one turn as Core does: its run, the user frame and completion.
    const publish = (runId: string, frames: Array<Record<string, unknown>>) => {
      const head = new SessionManager(join(root, "sessions"));
      head.startSessionRun(head.readSessionState(sessionId)!, runId);
      new SessionOutputJournal(join(root, "sessions"), sessionId, runId).appendBatch([
        ...frames,
        { type: "turn_complete", reason: "completed" },
      ] as never);
    };
    const firstUser = {
      type: "session_user_message",
      sessionId,
      clientMessageId: inputId,
      text: "durable quiet first input",
      historyAttachments,
    };
    writeFileSync(join(root, `finish-${inputId}`), "");
    await observer.wait(
      (event) =>
        event.method === "serve/sessionStatus" &&
        event.params.sessionId === sessionId &&
        !event.params.running,
    );
    expect(observer.received.filter((event) => event.method === "agent/streamEvent")).toHaveLength(
      0,
    );
    const rows = lines(join(sessionDir, "transcript.jsonl"));
    if (published) publish(rows[0].id, [firstUser]);
    if (restart) {
      await server.close();
      endpoint = await boot();
      observer = await prepare(endpoint);
    }
    await freshTab("fresh");
    await act(async () => {
      await app().selectSession(sessionId);
    });
    await waitForRender(
      "fresh workbench read completed",
      () => !app().loading && ["ready", "unpublished"].includes(app().sessionFeed?.phase ?? ""),
    );
    const users = () => feedUsers(app());
    const ids = () => users().map(({ clientMessageId }) => clientMessageId);
    const v3Attachment = { attachmentId, ...attachment };
    const download = async () => {
      const item = users()[0];
      const url = sessionAttachmentUrl(
        {
          hostId: app().sessionFeed!.hostId,
          sessionId,
          turnId: item.turnId,
          itemId: item.itemId,
          attachmentId: item.attachments?.[0]?.attachmentId,
        },
        getApiProject(),
      );
      const file = await fetch(url!);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("image/png");
      const bytes = Buffer.from(await file.arrayBuffer());
      expect(bytes.equals(png)).toBe(true);
      return bytes.byteLength;
    };
    const dispatch = () => lines(join(root, "dispatch.jsonl")).map((row) => row.inputId);
    expect(
      browser.frames.filter((frame) => frame.method === lookup || frame.method === submit),
    ).toHaveLength(0);
    expect(retiredReads(browser.frames)).toEqual([]);
    observer.send("cold-recovery-witness", lookup, key);
    const receipt = (await observer.wait((event) => event.id === "cold-recovery-witness")).result;
    expect(receipt).toMatchObject({ inputId, status: "accepted", turnId: rows[0].id });
    expect(rows).toHaveLength(1);
    expect(dispatch()).toEqual([inputId]);
    console.log(
      "SV13_COLD_OUTPUT",
      JSON.stringify({
        key,
        restart,
        coverage,
        receipt,
        rows: rows.map((row) => row.id),
        dispatch: dispatch(),
        phase: app().sessionFeed?.phase,
        visible: ids(),
        note: app().replayNote,
      }),
    );
    if (published) {
      expect(app().sessionFeed?.phase).toBe("ready");
      expect(users()).toMatchObject([
        {
          clientMessageId: inputId,
          text: { text: "durable quiet first input" },
          attachments: [v3Attachment],
        },
      ]);
      console.log(
        "SV13_COLD_ATTACHMENT",
        JSON.stringify({
          restart,
          inputId,
          turnId: receipt.turnId,
          bytes: await download(),
          sha256,
        }),
      );
    } else {
      // Nothing published: an explicit state, never a transcript fallback.
      expect(app().sessionFeed).toMatchObject({ phase: "unpublished", items: [], optimistic: [] });
    }
    const nextText =
      coverage === "unpublished" ? "first manual continuation" : "durable quiet first input";
    await act(async () => app().setDraft(nextText));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("one manual continuation", () =>
      browser.frames.some((frame) => frame.method === submit),
    );
    const continuation = browser.frames.filter((frame) => frame.method === submit);
    expect(continuation).toHaveLength(1);
    const next = continuation[0]!.params.inputId;
    expect(next).not.toBe(inputId);
    writeFileSync(join(root, `persist-${next}`), "");
    await observer.wait(
      (event) => event.method === "test/inputWritten" && event.params.inputId === next,
    );
    writeFileSync(join(root, `finish-${next}`), "");
    await waitForRender("manual continuation confirmed", () => !app().uncertain && !app().running);
    expect(dispatch()).toEqual([inputId, next]);
    expect(shownInputs(app()).map(({ clientMessageId }) => clientMessageId)).toEqual(
      published ? [inputId, next] : [next],
    );
    const persisted = lines(join(sessionDir, "transcript.jsonl"));
    const nextUser = {
      type: "session_user_message",
      sessionId,
      clientMessageId: next,
      text: nextText,
    };
    if (coverage === "later")
      publish(persisted[1].id, [nextUser, { type: "text_delta", text: "now published" }]);
    if (coverage === "overlap")
      publish(persisted[1].id, [
        firstUser,
        nextUser,
        { type: "text_delta", text: "now published" },
      ]);
    // What a fresh reader sees for this Session, independent of this page.
    const expected =
      coverage === "later" || coverage === "overlap" ? [inputId, next] : published ? [inputId] : [];
    console.log(
      "SV13_COLD_CONTINUATION",
      JSON.stringify({
        restart,
        coverage,
        first: inputId,
        next,
        dispatch: dispatch(),
        expected,
        rows: persisted.map((row) => [row.data.clientMessageId, row.id]),
      }),
    );
    observer.send("foreign-cold-output", "session-v2/sessions/open", {
      hostId: "other",
      sessionId,
    });
    expect((await observer.wait((event) => event.id === "foreign-cold-output")).error.code).toBe(
      -32010,
    );
    const checkHistory = async (stage: string) => {
      await act(async () => {
        await app().selectSession(sessionId);
      });
      await waitForRender(
        `${stage} history ready`,
        () =>
          !app().loading &&
          ids().length === expected.length &&
          ["ready", "unpublished"].includes(app().sessionFeed?.phase ?? ""),
      );
      expect(ids()).toEqual(expected);
      if (published) {
        expect(users()[0]?.attachments).toMatchObject([v3Attachment]);
        await download();
      }
      if (expected.length === 2)
        expect(feedAnswers(app()).map((item) => item.text.text)).toEqual(["now published"]);
      expect(
        browser.frames.filter(
          (frame) => frame.method === lookup && frame.params.inputId === inputId,
        ),
      ).toHaveLength(0);
      expect(browser.frames.filter((frame) => frame.method === submit)).toHaveLength(0);
      expect(retiredReads(browser.frames)).toEqual([]);
      console.log(
        "SV13_CUTOVER_HISTORY",
        JSON.stringify({
          stage,
          coverage,
          dispatch: dispatch(),
          visible: ids(),
          phase: app().sessionFeed?.phase,
          sha256,
        }),
      );
    };
    await freshTab("new");
    await checkHistory("new");
    await tab!.unmount();
    tab = undefined;
    browser.restore();
    await endpoint.close();
    endpoint = await boot();
    await prepare(endpoint);
    await freshTab("restarted");
    await checkHistory("restart");
    expect(dispatch()).toEqual([inputId, next]);
  } finally {
    await tab?.unmount();
    browser.restore();
  }
}

test.each([false, true])(
  "a fresh Hub tab shows an unpublished accepted session explicitly and continues it (restart=%s)",
  async (restart) => {
    await verifyColdHubOutput(restart, "unpublished");
  },
);

test.each(["absent", "later", "overlap"] as const)(
  "Hub workbench keeps the published user prefix across selecting and restarting (%s)",
  async (coverage) => {
    await verifyColdHubOutput(false, coverage);
  },
);

test("after a network drop the Hub shared client shows the same items as a direct sessions/open", async () => {
  expect(realpathSync(process.execPath)).toBe(realpathSync(Bun.which("bun")!));
  const { server, dir, cwd, workerEntryPath } = await fixture({ script: receiptWorkerScript() });
  const { cookie } = await login(server, true);
  const probe = await connect(server, cookie);
  expect(realpathSync(workerEntryPath)).toBe(join(realpathSync(dir), "worker.cjs"));
  server.bridge.ensureWorker(cwd);
  await probe.wait((event) => event.method === "test/fixtureReady");
  let live: WebSocket | undefined;
  const browser = browserFixture(server, cookie, (_packet, _frame, ws) => {
    live = ws;
    return true;
  });
  let page: Awaited<ReturnType<typeof renderHook<HubApp>>> | undefined;
  try {
    page = await renderHook(() => useHubController({ hub: true }));
    const app = () => page!.result.current;
    await waitForRender("reconnect fixture connected", () => app().connection === "open");
    await act(async () => app().setDraft("before the drop"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    await waitForRender("first input sent", () =>
      browser.frames.some((f) => f.method === "session-v2/sessions/submitInput"),
    );
    const { sessionId, inputId } = browser.frames.find(
      (f) => f.method === "session-v2/sessions/submitInput",
    )!.params;
    const root = join(dir, "data", "worker");
    // probe.wait searches the entire connection history, including the previous turn.
    let finishedRevision = 0;
    const finishInput = async (id: string) => {
      writeFileSync(join(root, `persist-${id}`), "");
      await probe.wait(
        (event) => event.method === "test/inputWritten" && event.params.inputId === id,
      );
      writeFileSync(join(root, `finish-${id}`), "");
      const { params } = await probe.wait(
        (event) =>
          event.method === "serve/sessionStatus" &&
          event.params.sessionId === sessionId &&
          event.params.revision > finishedRevision &&
          !event.params.running,
      );
      finishedRevision = params.revision;
    };
    await finishInput(inputId!);
    // Idle may precede the receipt. Wait for this exact input, not merely
    // the absence of a pending flag while the submit RPC is still in flight.
    await waitForRender(
      "first input accepted",
      () =>
        !app().running &&
        !!app().sessionFeed?.optimistic?.some(
          (item) => item.clientMessageId === inputId && item.status === "accepted",
        ),
    );
    // Finish the read triggered by acceptance before publishing synthetic
    // journal rows. A concurrent selection would reuse the pre-publication read.
    await act(async () => {
      await app().selectSession(sessionId!);
    });
    const sessions = join(root, "sessions");
    const rowIds = () =>
      readFileSync(join(sessions, sessionId!, "transcript.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id as string);
    const publish = (runId: string, clientMessageId: string, text: string, answer: string) => {
      const head = new SessionManager(sessions);
      head.startSessionRun(head.readSessionState(sessionId!)!, runId);
      new SessionOutputJournal(sessions, sessionId!, runId).appendBatch([
        { type: "session_user_message", sessionId: sessionId!, clientMessageId, text },
        { type: "text_delta", text: answer },
        { type: "turn_complete", reason: "completed" },
      ] as never);
    };
    publish(rowIds()[0]!, inputId!, "before the drop", "first answer");
    await act(async () => {
      await app().selectSession(sessionId!);
    });
    await waitForRender("first turn shown", () => feedAnswers(app()).length === 1);
    // The network drops; a second turn is published while this tab is away.
    const closed = once(live!, "close");
    live!.terminate();
    await closed;
    await waitForRender("tab sees the drop", () => app().connection !== "open");
    const other = await connect(server, cookie);
    let n = 0;
    const ask = async (method: string, params: unknown) => {
      const id = `direct-${++n}`;
      other.send(id, method, params);
      return await other.wait((message) => message.id === id);
    };
    const { hostId } = (
      await ask("initialize", {
        sessionVersions: [3],
        inputReceipts: true,
        ordinaryInput: true,
      })
    ).result;
    const { projectId } = (await ask("session-v2/projects/list", { hostId })).result.projects[0];
    const secondId = "second-input";
    expect(
      (
        await ask("session-v2/sessions/submitInput", {
          hostId,
          projectId,
          sessionId,
          inputId: secondId,
          operationId: "second-op",
          channel: "native",
          input: { task: "while the tab was away" },
        })
      ).error,
    ).toBeUndefined();
    await finishInput(secondId);
    publish(rowIds()[1]!, secondId, "while the tab was away", "second answer");
    await act(async () => app().retryConnection());
    await waitForRender(
      "tab reconciled after reconnect",
      () => app().connection === "open" && feedAnswers(app()).length === 2,
    );
    const opened = (
      await ask("session-v2/sessions/open", {
        hostId,
        sessionId,
        initialTurnsPage: { itemsView: "full", limit: 50 },
      })
    ).result;
    const direct = [...opened.turns]
      .sort((a: any, b: any) => a.ordinal - b.ordinal)
      .flatMap((turn: any) => turn.items ?? []);
    // Turn identities are the projection's own; the content and order are the fixture's.
    const strip = ({ type, clientMessageId, text }: any) => ({
      type,
      clientMessageId,
      text: text?.text,
    });
    expect(direct.map(strip)).toEqual([
      { type: "userMessage", clientMessageId: inputId, text: "before the drop" },
      { type: "agentMessage", clientMessageId: undefined, text: "first answer" },
      { type: "userMessage", clientMessageId: secondId, text: "while the tab was away" },
      { type: "agentMessage", clientMessageId: undefined, text: "second answer" },
    ]);
    expect(app().sessionFeed!.items).toEqual(direct);
    expect(app().sessionFeed!.optimistic).toEqual([]);
    expect(retiredReads(browser.frames)).toEqual([]);
    expect(browser.frames.filter((f) => f.method === "initialize").length).toBeGreaterThan(1);
    console.log(
      "SV13_RECONNECT_EQUAL",
      JSON.stringify({
        sessionId,
        items: direct.length,
        initialize: browser.frames.filter((f) => f.method === "initialize").length,
      }),
    );
  } finally {
    await page?.unmount();
    browser.restore();
  }
});

test.each([false, true])("Hub only deletes unverified writes after confirmation of the precise review (crash=%s)", async (crash) => {
  const { server, dir, cwd } = await fixture();
  const { cookie } = await login(server, true);
  const root = join(dir, "data", "worker", "sessions");
  const { UsageLedger, getDefaultCredentialCipher } = await import("@cjhyy/code-shell-core");
  const { ScopedRunLedger, GITHUB_OPERATION_CONFLICT_SCOPE } =
    await import("@cjhyy/code-shell-core/internal/operations");
  const manager = new SessionManager(root);
  const sessionId = "to-confirm",
    runId = "run-1";
  const { state } = manager.create(cwd, "model", "provider", sessionId);
  manager.startSessionRun(state, runId);
  manager.updateSessionState(sessionId, {
    costState: new UsageLedger().sessionState(sessionId, root),
  });
  const ledger = new ScopedRunLedger(
    root,
    sessionId,
    runId,
    getDefaultCredentialCipher(),
    undefined,
    GITHUB_OPERATION_CONFLICT_SCOPE,
  );
  const plan = {
    sessionId,
    intentId: "intent",
    service: "github",
    action: "create_issue",
    channel: "local-link",
    account: { id: "a" },
    target: { owner: "test", repo: "repo" },
    parameters: { body: "test" },
    postcondition: { kind: "matches" },
  };
  const { id } = ledger.run({ sessionId, runId, method: "prepare", args: [plan] }, () => {}) as {
    id: string;
  };
  ledger.run({ sessionId, runId, method: "claim", args: [id] }, () => {});
  if (crash) {
    expect(new SessionManager(root).readSessionState(sessionId)?.status).toBe("active");
  } else {
    ledger.end();
    const path = join(root, sessionId, "state.json");
    writeFileSync(
      path,
      JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), status: "unverified_write" }),
    );
  }
  const remove = (revision?: string) =>
    fetch(server.url + "/api/v1/sessions/" + sessionId, {
      method: "DELETE",
      headers: {
        cookie,
        origin: server.url,
        ...(revision ? { "x-codeshell-accept-uncertainty": revision } : {}),
      },
    });
  const first = await remove();
  expect(first.status).toBe(409);
  const body = (await first.json()) as { review: { count: number; revision: string } };
  expect(body.review.count).toBe(1);
  expect(JSON.stringify(body)).not.toContain(id);
  expect((await remove("wrong")).status).toBe(409);
  expect(manager.exists(sessionId)).toBe(true);
  expect((await remove(body.review.revision)).status).toBe(200);
  expect(manager.exists(sessionId)).toBe(false);
});

test("session deletion waits for the owning worker and excludes competing work on that session", async () => {
  const script = WORKER.replace(
    "} else if (m.method === 'agent/approve') {",
    `
    } else if (m.method === 'agent/closeSession') {
      notify('test/sessionClosing', m.params);
      const finish = path.join(process.env.CODE_SHELL_DATA_ROOT, 'finish-delete');
      const pending = setInterval(() => {
        if (!fs.existsSync(finish)) return;
        clearInterval(pending);
        reply(m.id, {ok: fs.readFileSync(finish, 'utf8') === 'approved'});
      }, 10);
    } else if (m.method === 'agent/approve') {`,
  );
  const { server, dir } = await fixture({ script });
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  const sessionId = "owned-delete";
  const root = join(dir, "data", "worker");
  const sessionDir = join(root, "sessions", sessionId);
  const request = (id: string, method: string, origin = server.url, body?: string) =>
    fetch(`${server.url}/api/v1/sessions/${id}`, {
      method,
      headers: { cookie, origin, "content-type": "application/json" },
      body,
    });

  client.send("create-delete", "agent/run", { sessionId, task: "only this session goes away" });
  expect((await client.wait((m) => m.id === "create-delete")).error).toBeUndefined();
  expect(
    (await request(sessionId, "PATCH", server.url, JSON.stringify({ title: "Deleted title" })))
      .status,
  ).toBe(200);
  expect((await request(sessionId, "DELETE", "https://foreign.example")).status).toBe(403);
  expect((await request("missing", "DELETE")).status).toBe(404);
  const foreignDir = join(root, "sessions", "foreign-delete");
  mkdirSync(foreignDir);
  writeFileSync(
    join(foreignDir, "state.json"),
    JSON.stringify({ sessionId: "foreign-delete", cwd: join(dir, "other"), startedAt: 321 }),
  );
  expect((await request("foreign-delete", "DELETE")).status).toBe(404);
  expect(existsSync(foreignDir)).toBe(true);

  const failed = request(sessionId, "DELETE");
  await client.wait((m) => m.method === "test/sessionClosing" && m.params.sessionId === sessionId);
  expect(existsSync(sessionDir)).toBe(true);
  expect((await request(sessionId, "DELETE")).status).toBe(409);
  client.send("during-delete", "agent/run", { sessionId, task: "must not reach the worker" });
  expect((await client.wait((m) => m.id === "during-delete")).error.code).toBe(-32009);
  client.send("other-during-delete", "agent/run", { sessionId: "allowed-run", task: "approval" });
  await client.wait(
    (m) => m.method === "agent/approvalRequest" && m.params.sessionId === "allowed-run",
  );
  expect((await request("allowed-run", "DELETE")).status).toBe(409);
  writeFileSync(join(root, "finish-delete"), "refused");
  expect((await failed).status).toBe(503);
  expect(readFileSync(join(sessionDir, "transcript.jsonl"), "utf8")).toContain("only this session");

  writeFileSync(join(root, "finish-delete"), "approved");
  const removed = await request(sessionId, "DELETE");
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true });
  expect(existsSync(sessionDir)).toBe(false);
  expect((await request(sessionId, "GET")).status).toBe(404);
  expect(
    JSON.parse(readFileSync(join(dir, "data", "session-titles.json"), "utf8"))[sessionId],
  ).toBeUndefined();
});

test("manual compaction holds the saved workspace session until its worker replies", async () => {
  const script = WORKER.replace(
    "} else if (m.method === 'agent/approve') {",
    `
    } else if (m.method === 'agent/query') {
      notify('test/compacting', m.params);
      const ready = setInterval(() => {
        if (!fs.existsSync(path.join(process.env.CODE_SHELL_DATA_ROOT, 'finish-compact'))) return;
        clearInterval(ready); reply(m.id, {type:'compact', data:{before:400,after:180}});
      }, 10);
    } else if (m.method === 'agent/approve') {`,
  );
  const { server, dir, cwd } = await fixture({ script });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  const second = await connect(server, cookie);
  const query = { type: "compact", sessionId: "owned-session" };
  first.send("create", "agent/run", { sessionId: query.sessionId, task: "create" });
  expect((await first.wait((m) => m.id === "create")).error).toBeUndefined();
  for (const [id, owner, archivedAt] of [
    ["elsewhere", join(dir, "other"), null],
    ["archived", cwd, 123],
  ] as const) {
    const record = join(dir, "data", "worker", "sessions", id);
    mkdirSync(record, { recursive: true });
    writeFileSync(
      join(record, "state.json"),
      JSON.stringify({
        sessionId: id,
        cwd: owner,
        archivedAt,
        status: "completed",
        model: "test",
        turnCount: 1,
        startedAt: 123,
      }),
    );
  }
  for (const [id, params, code] of [
    ["missing", { type: "compact" }, -32602],
    ["foreign", { ...query, sessionId: "elsewhere" }, -32001],
    ["archived", { ...query, sessionId: "archived" }, -32009],
    ["unknown", { ...query, sessionId: "new-session" }, -32001],
    ["other-type", { ...query, type: "archive_range" }, -32601],
    ["extra", { ...query, cwd }, -32602],
  ] as const) {
    first.send(id, "agent/query", params);
    expect((await first.wait((m) => m.id === id)).error.code).toBe(code);
  }
  first.send("compact", "agent/query", query);
  await second.wait((m) => m.method === "test/compacting");
  first.ws.close();
  // Merely leaving the tab cannot unlock a running, uncancellable worker request.
  second.send("duplicate", "agent/query", query);
  second.send("during", "agent/run", { sessionId: query.sessionId, task: "new turn" });
  for (const id of ["duplicate", "during"])
    expect((await second.wait((m) => m.id === id)).error.code).toBe(-32009);
  writeFileSync(join(dir, "data", "worker", "finish-compact"), "ready");
  for (let i = 0; ; i++) {
    const id = "after-" + i;
    second.send(id, "agent/query", query);
    const out = await second.wait((m) => m.id === id);
    if (out.result) {
      expect(out.result.data).toEqual({ before: 400, after: 180 });
      break;
    }
    expect(out.error.code).toBe(-32009);
    if (i >= 40) throw Error("Worker did not release compaction");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
});

test("standalone Hub explicitly declines Cloud browser capability before and after login", async () => {
  const { server } = await fixture();
  const path = "/api/v1/cloud-browser/capabilities";
  const anonymous = await fetch(server.url + path);
  expect(anonymous.status).toBe(404);
  expect(anonymous.headers.get("cache-control")).toBe("no-store");
  expect(await anonymous.json()).toEqual({ error: "API endpoint not found" });
  expect((await fetch(server.url + "/api/v1/configuration")).status).toBe(401);
  expect((await fetch(server.url + "/api/v1/sessions")).status).toBe(401);
  expect((await fetch(server.url + path + "?ignored=1")).status).toBe(400);
  expect((await json(server, path, {})).status).toBe(405);
  const { cookie } = await login(server, true);
  const authenticated = await fetch(server.url + path, { headers: { cookie } });
  expect(authenticated.status).toBe(404);
  expect(authenticated.headers.get("cache-control")).toBe("no-store");
  expect(await authenticated.json()).toEqual({ error: "API endpoint not found" });
  expect((await fetch(server.url + "/api/v1/configuration", { headers: { cookie } })).status).toBe(
    200,
  );
});

test("read-only approval snapshots keep exact reservations, reject malformed IDs/params and never wake a worker", async () => {
  const { server } = await fixture();
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  client.send("empty", "serve/approval.snapshot", {});
  expect((await client.wait((m) => m.id === "empty")).result).toEqual({
    approvals: [],
    leases: [],
  });
  expect(server.bridge.hasChild()).toBe(false);
  client.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "serve/approval.snapshot" }));
  expect((await client.wait((m) => m.id === null)).error.code).toBe(-32600);
  client.send("extra", "serve/approval.snapshot", { requestId: "not-a-claim" });
  expect((await client.wait((m) => m.id === "extra")).error.code).toBe(-32602);
  expect(server.bridge.hasChild()).toBe(false);
  client.send("run", "agent/run", { sessionId: "snapshot-session", task: "approval" });
  await client.wait((m) => m.method === "agent/approvalRequest");
  client.send("claim", "serve/approval.claim", { requestId: "test-approval" });
  const claim = (await client.wait((m) => m.id === "claim")).result;
  client.send("snapshot", "serve/approval.snapshot", {});
  const snapshot = (await client.wait((m) => m.id === "snapshot")).result;
  expect(snapshot.approvals.map((a: any) => a.requestId)).toEqual(["test-approval"]);
  expect(snapshot.leases).toEqual([claim]);
  client.send("again", "serve/approval.snapshot", {});
  expect((await client.wait((m) => m.id === "again")).result).toEqual(snapshot);
  client.send("approve", "agent/approve", {
    sessionId: "snapshot-session",
    requestId: "test-approval",
    decision: { approved: true },
  });
  await client.wait((m) => m.id === "approve");
  client.send("resolved", "serve/approval.snapshot", {});
  expect((await client.wait((m) => m.id === "resolved")).result).toEqual({
    approvals: [],
    leases: [],
  });
});

test("Hub public shell and health expose no account or session data; setup is one-time and Origin gates WS", async () => {
  const { server } = await fixture();
  const healthResponse = await fetch(server.url + "/health");
  expect(healthResponse.headers.get("cache-control")).toBe("no-store");
  expect(await healthResponse.json()).toEqual({
    status: "ok",
    mode: "hub",
    contracts: JSON.parse(JSON.stringify(CONTRACTS)),
  });
  expect(await (await fetch(server.url)).text()).toBe("HUB_SHELL");
  expect((await fetch(server.url + "/api/v1/uploads/anything")).status).toBe(401);
  await expect(connect(server, "")).rejects.toBeDefined();
  const { cookie } = await login(server, true);
  await expect(connect(server, cookie, "https://evil.example")).rejects.toBeDefined();
  expect(
    (
      await json(server, "/api/v1/auth/setup", {
        token: server.bootstrapToken,
        username: "admin",
        password: PASSWORD,
      })
    ).status,
  ).toBe(409);
  const client = await connect(server, cookie);
  client.send("run", "agent/run", { sessionId: "run-session", task: "hello", cwd: "/etc" });
  const reply = await client.wait((m) => m.id === "run");
  expect(reply.result.echo.cwd).toContain("workspace");
  expect(reply.result.credentialMode).toBe("local");
});

test.each(["hub", "passcode"] as const)(
  "a plain %s run follows the configured permission unless it names its own",
  async (mode) => {
    const { server, cwd } = await fixture({ mode });
    let cookie: string;
    if (mode === "hub") ({ cookie } = await login(server, true));
    else {
      const response = await fetch(`${server.url}/?passcode=${PASSWORD}`, { redirect: "manual" });
      cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
    }
    const client = await connect(server, cookie);
    const run = async (id: string, params: Record<string, unknown> = {}) => {
      client.send(id, "agent/run", { sessionId: `plain-${id}`, task: "hello", ...params });
      return (await client.wait((m) => m.id === id)).result.echo;
    };
    expect(await run("unconfigured")).toMatchObject({
      permissionMode: "acceptEdits",
      planMode: false,
    });
    mkdirSync(join(cwd, ".code-shell"));
    const local = join(cwd, ".code-shell", "settings.local.json");
    writeFileSync(local, JSON.stringify({ permissions: { defaultMode: "default" } }));
    expect(await run("configured")).toMatchObject({ permissionMode: "default", planMode: false });
    expect(await run("planning", { planMode: true })).toMatchObject({
      permissionMode: "default",
      planMode: true,
    });
    const named = await run("named", { permissionMode: "acceptEdits" });
    expect(named.permissionMode).toBe("acceptEdits");
    expect(named).not.toHaveProperty("planMode");
    // Settings nobody can read never let a run change files unasked.
    writeFileSync(local, "{");
    expect(await run("unreadable")).toMatchObject({ permissionMode: "default" });
  },
);

test("device revoke actively closes its live socket and prevents future access", async () => {
  const { server } = await fixture();
  const first = await login(server, true);
  const second = await login(server);
  const client = await connect(server, second.cookie);
  const closed = new Promise<number>((resolve) => client.ws.once("close", resolve));
  const response = await fetch(`${server.url}/api/v1/auth/sessions/${second.body.session.id}`, {
    method: "DELETE",
    headers: { cookie: first.cookie, origin: server.url },
  });
  expect(response.status).toBe(200);
  expect(await closed).toBe(4401);
  await expect(connect(server, second.cookie)).rejects.toBeDefined();
  expect(
    (await fetch(server.url + "/api/v1/auth/sessions", { headers: { cookie: first.cookie } }))
      .status,
  ).toBe(200);
});

test("configuration is authenticated, refuses active tasks and hot-reloads without restarting", async () => {
  const { server, cwd } = await fixture({
    script: WORKER.replace(
      "} else reply(m.id,{echo:m.params});",
      "} else if(m.method === 'agent/configure') { notify('test/configuring', {}); setTimeout(() => reply(m.id,{ok:true}),200); } else reply(m.id,{echo:m.params});",
    ),
  });
  const skillDir = join(cwd, ".code-shell", "skills", "hub-test-skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: hub-test-skill\ndescription: Fixture skill\n---\nUse fixture.\n",
  );
  writeFileSync(
    join(cwd, ".code-shell", "settings.local.json"),
    JSON.stringify({
      defaults: { text: "hub-first" },
      modelConnections: [
        { id: "hub-first", catalogId: "openai", tag: "text", model: "first" },
        { id: "hub-next", catalogId: "openai", tag: "text", model: "next" },
      ],
    }),
  );
  expect((await fetch(server.url + "/api/v1/configuration")).status).toBe(401);
  const { cookie } = await login(server, true);
  const update = (origin = server.url) =>
    fetch(server.url + "/api/v1/configuration/skills", {
      method: "PUT",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "hub-test-skill", enabled: false }),
    });
  expect((await update("https://elsewhere.example")).status).toBe(403);
  const client = await connect(server, cookie);
  client.send("waiting", "agent/run", { sessionId: "configuration-session", task: "approval" });
  await client.wait((m) => m.method === "agent/approvalRequest");
  expect((await update()).status).toBe(409);
  expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toContain("Use fixture.");
  client.send("approve-config", "agent/approve", {
    sessionId: "configuration-session",
    requestId: "test-approval",
    decision: { approved: true },
  });
  await client.wait((m) => m.id === "waiting");
  const generation = server.bridge.workerGeneration();
  const saving = update();
  await client.wait((m) => m.method === "test/configuring");
  client.send("during-config", "agent/run", { sessionId: "blocked-session", task: "hello" });
  expect((await client.wait((m) => m.id === "during-config")).error.code).toBe(-32009);
  const response = await saving;
  expect(response.status).toBe(200);
  const snapshot = (await response.json()) as any;
  expect(snapshot.skills.find((s: any) => s.name === "hub-test-skill").enabled).toBe(false);
  await client.wait((m) => m.method === "serve/configurationChanged");
  expect(client.received.some((m) => m.method === "serve/workerExit")).toBe(false);
  client.send("after-config", "agent/run", { sessionId: "configuration-session", task: "hello" });
  expect((await client.wait((m) => m.id === "after-config")).result.echo.model).toBe("hub-first");
  expect(
    (
      await fetch(server.url + "/api/v1/configuration/defaults", {
        method: "PUT",
        headers: { cookie, origin: server.url, "content-type": "application/json" },
        body: JSON.stringify({ text: "hub-next" }),
      })
    ).status,
  ).toBe(200);
  client.send("new-default", "agent/run", { sessionId: "configuration-session", task: "hello" });
  expect((await client.wait((m) => m.id === "new-default")).result.echo.model).toBe("hub-next");
  client.send("explicit-model", "agent/run", {
    sessionId: "configuration-session",
    task: "hello",
    model: "hub-first",
  });
  expect((await client.wait((m) => m.id === "explicit-model")).result.echo.model).toBe("hub-first");
  expect(server.bridge.workerGeneration()).toBe(generation);
});

test("failed hot reload blocks tasks until a successful save and never terminates the worker", async () => {
  const { server, cwd } = await fixture({
    script: WORKER.replace("let pendingRun;", "let pendingRun; let configured = false;").replace(
      "} else reply(m.id,{echo:m.params});",
      "} else if (m.method === 'agent/configure') { if (!configured) { configured = true; process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'fixture reload failure'}})+'\\n'); } else reply(m.id,{ok:true}); } else reply(m.id,{echo:m.params});",
    ),
  });
  mkdirSync(join(cwd, ".code-shell"));
  writeFileSync(
    join(cwd, ".code-shell", "settings.local.json"),
    JSON.stringify({
      defaults: { text: "hub-model" },
      modelConnections: [{ id: "hub-model", catalogId: "openai", tag: "text", model: "fixture" }],
    }),
  );
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  client.send("start", "agent/run", { sessionId: "reload-failure", task: "hello" });
  await client.wait((m) => m.id === "start");
  const generation = server.bridge.workerGeneration();
  const save = () =>
    fetch(server.url + "/api/v1/configuration/defaults", {
      method: "PUT",
      headers: { cookie, origin: server.url, "content-type": "application/json" },
      body: JSON.stringify({ text: "hub-model" }),
    });
  expect((await save()).status).toBe(503);
  client.send("blocked", "agent/run", { sessionId: "reload-failure", task: "hello" });
  expect((await client.wait((m) => m.id === "blocked")).error.code).toBe(-32009);
  expect((await save()).status).toBe(200);
  client.send("recovered", "agent/run", { sessionId: "reload-failure", task: "hello" });
  expect((await client.wait((m) => m.id === "recovered")).result.echo.model).toBe("hub-model");
  expect(server.bridge.workerGeneration()).toBe(generation);
  expect(client.received.some((m) => m.method === "serve/workerExit")).toBe(false);
});

test("an asynchronous answer rejected while configuration saves stays retryable", async () => {
  const { server, cwd } = await fixture({
    script: WORKER.replace(
      "    if (task === 'approval' || task === 'slow') pendingRun = m;",
      "    if (task === 'async') { reply(m.id,{completed:true}); notify('agent/approvalRequest',{sessionId,requestId:'async-question',request:{toolName:'__ask_user__',args:{question:'Later?',asynchronous:true},description:'Later?',riskLevel:'low'}}); return; }\n    if (task === 'approval' || task === 'slow') pendingRun = m;",
    ).replace(
      "} else reply(m.id,{echo:m.params});",
      "} else if(m.method === 'agent/configure') { notify('test/configuring', {}); setTimeout(() => reply(m.id,{ok:true}),200); } else reply(m.id,{echo:m.params});",
    ),
  });
  mkdirSync(join(cwd, ".code-shell"));
  writeFileSync(
    join(cwd, ".code-shell", "settings.local.json"),
    JSON.stringify({
      defaults: { text: "hub-model" },
      modelConnections: [{ id: "hub-model", catalogId: "openai", tag: "text", model: "fixture" }],
    }),
  );
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  client.send("ask", "agent/run", { sessionId: "async-session", task: "async" });
  await client.wait((m) => m.id === "ask");
  await client.wait((m) => m.method === "agent/approvalRequest");
  const answer = {
    sessionId: "async-session",
    requestId: "async-question",
    decision: { approved: true, answer: "yes" },
  };
  const saving = fetch(server.url + "/api/v1/configuration/defaults", {
    method: "PUT",
    headers: { cookie, origin: server.url, "content-type": "application/json" },
    body: JSON.stringify({ text: "hub-model" }),
  });
  await client.wait((m) => m.method === "test/configuring");
  client.send("during-config", "agent/approve", answer);
  expect((await client.wait((m) => m.id === "during-config")).error.code).toBe(-32009);
  expect((await saving).status).toBe(200);

  // The rejected answer never reached the worker, so it must still be pending.
  const reconnected = await connect(server, cookie);
  const snapshot = await reconnected.wait((m) => m.method === "serve/approvalSnapshot");
  expect(snapshot.params.approvals.map((a: any) => a.requestId)).toEqual(["async-question"]);
  client.send("after-config", "agent/approve", answer);
  expect((await client.wait((m) => m.id === "after-config")).result).toEqual({ accepted: true });
  expect(client.received.filter((m) => m.method === "test/decision")).toHaveLength(1);
});

test("long-running turns outlive response TTL and persistent sessions survive host restart", async () => {
  const item = await fixture({ shortResponseTtl: true });
  const { cookie } = await login(item.server, true);
  const client = await connect(item.server, cookie);
  client.send("slow", "agent/run", { sessionId: "persisted", task: "slow" });
  expect((await client.wait((m) => m.id === "slow")).result).toEqual({ completed: true });
  await item.server.close();
  item.servers.splice(item.servers.indexOf(item.server), 1);
  const restarted = await item.boot();
  expect(restarted.bootstrapToken).toBeUndefined();
  const resumed = await connect(restarted, cookie);
  resumed.send("hello", "initialize", { sessionVersions: [3] });
  const { hostId } = (await resumed.wait((m) => m.id === "hello")).result;
  resumed.send("detail", "session-v2/sessions/open", { hostId, sessionId: "persisted" });
  expect((await resumed.wait((m) => m.id === "detail")).error.code).toBe(-32010);
  const listing = await fetch(restarted.url + "/api/v1/sessions", {
    headers: { cookie, origin: restarted.url },
  });
  expect(
    ((await listing.json()) as { sessions: Array<{ sessionId: string }> }).sessions.map(
      (row) => row.sessionId,
    ),
  ).toContain("persisted");
});

test("reconnected tabs see pending approvals and simultaneous decisions reach the worker once", async () => {
  const { server } = await fixture();
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  first.send("run", "agent/run", { sessionId: "approval-session", task: "approval" });
  await first.wait((m) => m.method === "agent/approvalRequest");
  const second = await connect(server, cookie);
  expect(
    (await second.wait((m) => m.method === "serve/approvalSnapshot")).params.approvals,
  ).toHaveLength(1);
  const params = {
    sessionId: "approval-session",
    requestId: "test-approval",
    connectionId: "spoofed",
    generation: 123,
    decision: { approved: true },
  };
  first.send("a", "agent/approve", params);
  second.send("b", "agent/approve", params);
  const [a, b] = await Promise.all([
    first.wait((m) => m.id === "a"),
    second.wait((m) => m.id === "b"),
  ]);
  expect([a, b].filter((m) => m.error?.code === -32009)).toHaveLength(1);
  expect(first.received.filter((m) => m.method === "test/decision")).toHaveLength(1);
  expect(first.received.find((m) => m.method === "test/decision").params).toMatchObject({
    connectionId: "worker-connection",
    generation: 7,
  });
  await first.wait((m) => m.method === "agent/approvalResolved");
});

test("uploads are shared by devices on one account, staged inside the session and cannot supply arbitrary paths", async () => {
  const { server, cwd } = await fixture();
  const first = await login(server, true);
  const second = await login(server);
  const put = await fetch(server.url + "/api/v1/uploads/file-123456", {
    method: "PUT",
    headers: {
      cookie: first.cookie,
      origin: server.url,
      "x-file-name": "notes.txt",
      "content-type": "text/plain",
    },
    body: "fixture content",
  });
  expect(put.status).toBe(201);
  const own = await connect(server, second.cookie);
  own.send("own", "agent/run", {
    sessionId: "files",
    task: "read",
    uploadIds: ["file-123456"],
    attachments: [{ absPath: "/etc/passwd" }],
  });
  const attachments = (await own.wait((m) => m.id === "own")).result.echo.attachments;
  expect(attachments).toHaveLength(1);
  expect(attachments[0].absPath).toStartWith(
    join(realpathSync(cwd), ".code-shell", "attachments", "files"),
  );
  expect(readFileSync(attachments[0].absPath, "utf8")).toBe("fixture content");
  own.send("replay", "agent/run", {
    sessionId: "files",
    task: "again",
    uploadIds: ["file-123456"],
  });
  expect((await own.wait((m) => m.id === "replay")).error).toBeDefined();
});

test("removing a draft upload releases it only for its owner", async () => {
  const { server } = await fixture();
  const first = await login(server, true);
  const second = await login(server);
  const request = (cookie: string, method: string, body?: string) =>
    fetch(server.url + "/api/v1/uploads/draft-123456", {
      method,
      headers: {
        cookie,
        origin: server.url,
        "x-file-name": "notes.txt",
        "content-type": "text/plain",
      },
      ...(body === undefined ? {} : { body }),
    });
  expect((await request(first.cookie, "PUT", "draft")).status).toBe(201);
  expect((await request(second.cookie, "DELETE")).status).toBe(204);
  const own = await connect(server, first.cookie);
  own.send("still-owned", "agent/run", {
    sessionId: "files",
    task: "read",
    uploadIds: ["draft-123456"],
  });
  expect((await own.wait((m) => m.id === "still-owned")).error.message).toMatch(/not found/);
  expect((await request(first.cookie, "PUT", "replacement")).status).toBe(201);
  expect((await request(first.cookie, "DELETE")).status).toBe(204);
  own.send("discarded", "agent/run", {
    sessionId: "files",
    task: "read",
    uploadIds: ["draft-123456"],
  });
  expect((await own.wait((m) => m.id === "discarded")).error.message).toMatch(/not found/);
});

test("a duplicate launch that cannot bind keeps the running Hub's uploads", async () => {
  const { server, dir } = await fixture();
  const { cookie } = await login(server, true);
  const put = await fetch(server.url + "/api/v1/uploads/live-123456", {
    method: "PUT",
    headers: { cookie, origin: server.url, "x-file-name": "a.txt", "content-type": "text/plain" },
    body: "live",
  });
  expect(put.status).toBe(201);
  const occupied = await startHeadlessServer({
    cwd: join(dir, "workspace"),
    dataDir: join(dir, "data"),
    workerEntryPath: join(dir, "worker.cjs"),
    authMode: "hub",
    port: server.port,
  }).then(
    (duplicate) => duplicate,
    (error: unknown) => error,
  );
  expect(occupied).toBeInstanceOf(Error);
  const client = await connect(server, cookie);
  client.send("live", "agent/run", {
    sessionId: "files",
    task: "read",
    uploadIds: ["live-123456"],
  });
  const attachments = (await client.wait((m) => m.id === "live")).result.echo.attachments;
  expect(attachments).toHaveLength(1);
  expect(readFileSync(attachments[0].absPath, "utf8")).toBe("live");
});

test("upload path traversal and workspace attachment symlinks cannot overwrite outside files", async () => {
  const { server, cwd, dir } = await fixture();
  const { cookie } = await login(server, true);
  const headers = {
    cookie,
    origin: server.url,
    "content-type": "text/plain",
    "x-file-name": "..%2Fescape",
  };
  expect(
    (
      await fetch(server.url + "/api/v1/uploads/file-123456", {
        method: "PUT",
        headers,
        body: "data",
      })
    ).status,
  ).toBe(400);
  headers["x-file-name"] = "safe.txt";
  expect(
    (
      await fetch(server.url + "/api/v1/uploads/..%2Fescape", {
        method: "PUT",
        headers,
        body: "data",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await fetch(server.url + "/api/v1/uploads/file-123456", {
        method: "PUT",
        headers,
        body: "data",
      })
    ).status,
  ).toBe(201);
  mkdirSync(join(cwd, ".code-shell"));
  symlinkSync(dir, join(cwd, ".code-shell", "attachments"));
  const client = await connect(server, cookie);
  client.send("symlink", "agent/run", {
    sessionId: "files",
    task: "read",
    uploadIds: ["file-123456"],
  });
  expect((await client.wait((m) => m.id === "symlink")).error).toBeDefined();
});

test("worker spawn failure rejects long-running request instead of leaving UI pending", async () => {
  const { server } = await fixture({ execPath: "/nonexistent/codeshell-node" });
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  client.send("spawn", "agent/run", { sessionId: "failure", task: "hi" });
  expect((await client.wait((m) => m.id === "spawn")).error.message).toMatch(/worker/);
  expect(server.pendingResponseCount()).toBe(0);
});

test("approval error after submitting tab disconnects restores the card for another device", async () => {
  const script = WORKER.replace(
    "notify('test/decision', m.params);",
    "notify('test/decision', m.params); setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'retry decision'}})+'\\n'), 150); return;",
  );
  const { server } = await fixture({ script });
  const { cookie } = await login(server, true);
  const first = await connect(server, cookie);
  first.send("run", "agent/run", { sessionId: "approval-session", task: "approval" });
  await first.wait((m) => m.method === "agent/approvalRequest");
  const other = await connect(server, cookie);
  first.send("decision", "agent/approve", {
    sessionId: "approval-session",
    requestId: "test-approval",
    decision: { approved: true },
  });
  await first.wait((m) => m.method === "test/decision");
  first.ws.terminate();
  const initialSnapshots = other.received.filter(
    (m) => m.method === "serve/approvalSnapshot",
  ).length;
  await other.wait(
    (m) =>
      m.method === "serve/approvalSnapshot" &&
      other.received.filter((n) => n.method === "serve/approvalSnapshot").length > initialSnapshots,
  );
  const snapshots = other.received.filter((m) => m.method === "serve/approvalSnapshot");
  expect(snapshots.at(-1).params.approvals).toHaveLength(1);
});

test("worker failure releases an upload reservation so the same draft can be retried", async () => {
  const { server } = await fixture({ execPath: "/nonexistent/codeshell-node" });
  const { cookie } = await login(server, true);
  const put = await fetch(server.url + "/api/v1/uploads/retry-123456", {
    method: "PUT",
    headers: {
      cookie,
      origin: server.url,
      "x-file-name": "retry.txt",
      "content-type": "text/plain",
    },
    body: "keep this draft",
  });
  expect(put.status).toBe(201);
  const client = await connect(server, cookie);
  for (const id of ["first-attempt", "retry-attempt"]) {
    client.send(id, "agent/run", { sessionId: "retry", task: "read", uploadIds: ["retry-123456"] });
    expect((await client.wait((message) => message.id === id)).error.message).toMatch(/worker/);
  }
});

test("default host diagnostics omit raw task text", async () => {
  const logs: unknown[] = [];
  const { server } = await fixture({ log: (event, data) => logs.push({ event, data }) });
  const { cookie } = await login(server, true);
  const client = await connect(server, cookie);
  client.send("private", "agent/run", { sessionId: "private", task: "SENSITIVE_TASK_CONTENT_123" });
  await client.wait((message) => message.id === "private");
  expect(logs.length).toBeGreaterThan(0);
  expect(JSON.stringify(logs)).not.toContain("SENSITIVE_TASK_CONTENT_123");
});

test("Hub replay and run authorization reject unsafe or oversized persisted records without overwriting them", async () => {
  const { server, dir, cwd } = await fixture();
  const { cookie } = await login(server, true);
  const tab = await connect(server, cookie);
  const sessionId = "bounded-history";
  tab.send("seed-bounded", "agent/run", { sessionId, task: "Original task" });
  await tab.wait((message) => message.id === "seed-bounded");
  const root = join(dir, "data", "worker", "sessions", sessionId);
  const transcript = join(root, "transcript.jsonl");
  const originalTranscript = readFileSync(transcript);
  const state = join(root, "state.json");
  const originalState = readFileSync(state);
  const outside = join(dir, "private-other-workspace.jsonl");
  writeFileSync(
    outside,
    JSON.stringify({ type: "message", data: { role: "user", content: "FOREIGN_PRIVATE_TEXT" } }) +
      "\n",
  );
  rmSync(transcript);
  symlinkSync(outside, transcript);
  tab.send("hello", "initialize", { sessionVersions: [3] });
  const { hostId } = (await tab.wait((m) => m.id === "hello")).result;
  tab.send("unsafe-detail", "session-v2/sessions/open", { hostId, sessionId });
  const unsafeDetail = await tab.wait((message) => message.id === "unsafe-detail");
  expect(unsafeDetail.error).toBeDefined();
  expect(JSON.stringify(unsafeDetail)).not.toContain("FOREIGN_PRIVATE_TEXT");
  tab.send("unsafe-run", "agent/run", { sessionId, task: "Must not overwrite outside history" });
  expect((await tab.wait((message) => message.id === "unsafe-run")).error).toBeDefined();
  expect(readFileSync(outside, "utf8")).toContain("FOREIGN_PRIVATE_TEXT");
  rmSync(transcript);
  writeFileSync(transcript, originalTranscript);
  truncateSync(transcript, 33 * 1024 * 1024);
  tab.send("oversized-detail", "session-v2/sessions/open", { hostId, sessionId });
  expect((await tab.wait((m) => m.id === "oversized-detail")).error.code).toBe(-32010);
  writeFileSync(transcript, originalTranscript);
  writeFileSync(state, "{broken");
  tab.send("broken-run", "agent/run", { sessionId, task: "Must not recreate corrupt session" });
  expect((await tab.wait((message) => message.id === "broken-run")).error).toBeDefined();
  expect(readFileSync(state, "utf8")).toBe("{broken");
  writeFileSync(
    state,
    JSON.stringify({ ...JSON.parse(originalState.toString()), cwd: join(dir, "other-workspace") }),
  );
  tab.send("foreign-detail", "session-v2/sessions/open", { hostId, sessionId });
  expect((await tab.wait((message) => message.id === "foreign-detail")).error).toBeDefined();
  writeFileSync(state, originalState);
  tab.send("healthy-again", "agent/run", { sessionId, task: "Continues after repair" });
  expect((await tab.wait((message) => message.id === "healthy-again")).result.echo.cwd).toBe(cwd);
});

test("environment discovery is authenticated, origin-bound, and stable across restarts", async () => {
  const f = await fixture();
  expect((await fetch(f.server.url + "/api/v1/environment")).status).toBe(401);
  const { cookie } = await login(f.server, true);
  const response = await fetch(f.server.url + "/api/v1/environment", { headers: { cookie } });
  expect(response.status).toBe(200);
  const environment = (await response.json()) as any;
  expect(environment.kind).toBe("hub");
  expect(environment.entryPath).toBe("/");
  expect(Object.keys(environment).sort()).toEqual(
    ["version", "id", "name", "kind", "entryPath"].sort(),
  );
  expect(
    (
      await fetch(f.server.url + "/api/v1/environment", {
        headers: { cookie, origin: "https://wrong.example" },
      })
    ).status,
  ).toBe(403);
  await f.server.close();
  const restarted = await f.boot();
  const again = await login(restarted);
  const result = await fetch(restarted.url + "/api/v1/environment", {
    headers: { cookie: again.cookie },
  });
  expect(((await result.json()) as any).id).toBe(environment.id);
});

test("Hub can finish a failed directory commit after unlink without reopening the session", async () => {
  const { server, root, cookie, parent } = await quickChatFixture();
  const catalog = new Database(join(root, "..", "session-v2", "directory.sqlite"));
  const attachments = join(root, "..", "..", "workspace", ".code-shell", "attachments", parent.sessionId);
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(attachments, "sample.txt"), "private");
  const remove = (auth: string) => fetch(server.url + "/api/v1/sessions/" + parent.sessionId, {
    method: "DELETE", headers: { cookie: auth, origin: server.url },
  });
  const pending = () => catalog.query("SELECT sessionId FROM session_deletions").all();
  try {
    catalog.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON registered_sessions BEGIN SELECT RAISE(ABORT,'storage failed'); END");
    expect((await remove(cookie)).status).toBe(500);
    expect(existsSync(join(root, "sessions", parent.sessionId))).toBe(false);
    expect(pending()).toHaveLength(1);
    catalog.exec("DROP TRIGGER fail_cleanup");
    expect((await remove("")).ok).toBe(false);
    expect(pending()).toHaveLength(1);
    expect((await remove(cookie)).status).toBe(200);
    expect(existsSync(attachments)).toBe(false);
    expect(pending()).toHaveLength(0);
    expect((await remove(cookie)).status).toBe(404);
  } finally {
    catalog.close();
  }
});
