import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  installReviewedLocalPanelApp,
  previewLocalPanelApp,
  SettingsManager,
} from "@cjhyy/code-shell-core";
import { decisionEventPublisher, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { HubAuthStore } from "../hub/auth-store.js";
import { HubOutboundTransport } from "../hub/outbound-transport.js";
import { HubUploads } from "../hub/uploads.js";
import { startHeadlessServer, type HeadlessServer } from "./headless-server.js";

const PASSWORD = "only-a-test-password";
const MiB = 1024 * 1024;
/** A model-free worker that records turns the way Core does: state first, then appended rows. */
const WORKER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(process.env.CODE_SHELL_DATA_ROOT, 'sessions');
const send = (frame) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...frame}) + '\n');
const held = new Map();
const append = (file, row) => {
  const fd = fs.openSync(file, 'a+');
  const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
  if (size) fs.readSync(fd, last, 0, 1, size - 1);
  fs.appendFileSync(fd, (size && last[0] !== 10 ? '\n' : '') + JSON.stringify(row) + '\n');
  fs.closeSync(fd);
};
const commit = (sessionId, change) => {
  const file = path.join(root, sessionId, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file + '.tmp', JSON.stringify({...state, ...change, stateRevision: state.stateRevision + 1}));
  fs.renameSync(file + '.tmp', file);
  send({method: 'host/sessionIndexChanged', params: {ids: [sessionId]}});
};
const run = ({id, params: p}) => {
  const dir = path.join(root, p.sessionId), state = path.join(dir, 'state.json');
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.mkdirSync(dir, {recursive: true});
  if (!fs.existsSync(state)) {
    fs.writeFileSync(state, JSON.stringify({
      sessionId: p.sessionId, cwd: p.cwd, startedAt: 123, sessionV2CreatedAt: 123, model: 'test',
      kind: 'work', parentSessionId: null, stateRevision: 1, status: 'completed',
      project: {projectId: p.workspaceContext.projectId, mainRootId: p.workspaceContext.sessionMainRootId},
    }));
    append(transcript, {id: 'meta', type: 'session_meta', timestamp: 123, turnNumber: 0, data: {}});
  }
  commit(p.sessionId, {status: 'active', runId: 'run-' + p.clientMessageId});
  append(transcript, {
    id: 'turn-' + p.clientMessageId, type: 'message', timestamp: 123, turnNumber: 0,
    data: {role: 'user', content: p.task, clientMessageId: p.clientMessageId, sessionInputToken: p.sessionInputToken},
  });
  send({method: 'agent/runAccepted', params: {sessionId: p.sessionId, requestId: id}});
  held.set(p.sessionId, id);
  if (p.task === 'approval') ask(p.sessionId);
  else if (p.task === 'until told') {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root, '../end-turn'))) return;
      clearInterval(timer);
      finish(p.sessionId, 'completed');
    }, 20);
  }
  else if (p.task !== 'hold') finish(p.sessionId, 'completed');
};
const ask = (sessionId) => send({method: 'agent/approvalRequest', params: {
  sessionId, requestId: 'approval-' + sessionId, connectionId: 'worker', generation: 1, recorded: true,
  request: {toolName: 'Write', args: {}, description: 'Write a file', riskLevel: 'medium'},
}});
const finish = (sessionId, reason) => {
  commit(sessionId, {status: 'completed'});
  if (held.has(sessionId)) send({id: held.get(sessionId), result: {reason}});
  else turn(sessionId, 'turn_complete');
  held.delete(sessionId);
};
const turn = (sessionId, type) => send({method: 'agent/streamEvent', params: {sessionId, event: {type}}});
require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
  const {id, method, params} = JSON.parse(line);
  if (method === 'agent/run') return run({id, params});
  if (method === 'agent/configure' && fs.existsSync(path.join(root, '../refuse-settings'))) {
    // Background results also continue conversations nobody is sending to.
    for (const sessionId of ['asking', 'busy']) turn(sessionId, 'session_started');
    ask('asking');
    return send({id, error: {code: -32000, message: 'busy'}});
  }
  if (id !== undefined) send({id, result: {ok: true}});
  if (method === 'agent/approve') {
    send({method: 'agent/approvalResolved', params: {sessionId: params.sessionId, requestId: params.requestId}});
    finish(params.sessionId, params.decision.approved ? 'completed' : 'denied');
  } else if (method === 'agent/cancel') finish(params.sessionId, 'aborted_streaming');
});
`;

const homes: string[] = [];
const servers: HeadlessServer[] = [];
const sockets: WebSocket[] = [];
let restoreHome = () => {};
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  restoreHome();
});

async function hub() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cs-hub-degraded-")));
  homes.push(dir);
  const cwd = join(dir, "workspace");
  const dataDir = join(dir, "data");
  const workerEntryPath = join(dir, "worker.cjs");
  mkdirSync(cwd);
  writeFileSync(workerEntryPath, WORKER);
  restoreHome = setTestHome(join(dir, "home"));
  const start = async () => {
    const server = await startHeadlessServer({
      cwd,
      dataDir,
      workerEntryPath,
      authMode: "hub",
      port: 0,
      execPath: process.execPath,
      authRecheckMs: 20,
    });
    servers.push(server);
    return server;
  };
  const server = await start();
  const transcript = (id: string) => join(dataDir, "worker/sessions", id, "transcript.jsonl");
  return { dir, cwd, dataDir, server, start, transcript, cookie: await signIn(server, true) };
}

function request(
  server: HeadlessServer,
  method: string,
  path: string,
  cookie = "",
  body?: unknown,
) {
  return fetch(server.url + path, {
    method,
    headers: { "content-type": "application/json", origin: server.url, cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function signIn(server: HeadlessServer, setup = false) {
  const response = await request(server, "POST", `/api/v1/auth/${setup ? "setup" : "login"}`, "", {
    token: server.bootstrapToken,
    username: "admin",
    password: PASSWORD,
    deviceName: "fixture",
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";", 1)[0]!;
}

async function until<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(10)) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`Timed out: ${label}`);
}

/** One signed-in browser tab, already past the Session protocol handshake. */
async function open(server: HeadlessServer, cookie: string) {
  const ws = new WebSocket(server.url.replace("http:", "ws:") + "/ws", {
    headers: { cookie, origin: server.url },
  });
  sockets.push(ws);
  const received: any[] = [];
  let closeCode: number | undefined;
  ws.on("message", (frame) => received.push(JSON.parse(String(frame))));
  ws.on("close", (code) => (closeCode = code));
  ws.on("error", () => {});
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  let next = 0;
  const ask = (method: string, params: unknown) => {
    const id = `ask-${next++}`;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return until(() => received.find((frame) => frame.id === id), `${method} reply`);
  };
  const { hostId } = (
    await ask("initialize", { sessionVersions: [3], inputReceipts: true, ordinaryInput: true })
  ).result;
  const { projectId } = (await ask("session-v2/projects/list", { hostId })).result.projects[0];
  const submit = async (sessionId: string, task: string) => {
    const key = { inputId: `input-${next}`, operationId: `operation-${next}` };
    const reply = await ask("session-v2/sessions/submitInput", {
      ...{ hostId, projectId, sessionId, ...key },
      channel: "native",
      input: { task },
    });
    return reply.result?.receipt ?? reply.error;
  };
  const running = async (sessionId: string) =>
    (await ask("serve/sessionRunStatus", { sessionIds: [sessionId] })).result.sessions[0].running;
  const idle = (sessionId: string) => until(async () => !(await running(sessionId)), "idle");
  const stop = (sessionId: string) =>
    ask("session-v2/sessions/control", { hostId, sessionId, action: { kind: "stop" } });
  const approval = (sessionId: string) =>
    until(
      () =>
        received.find(
          (frame) =>
            frame.method === "agent/approvalRequest" && frame.params.sessionId === sessionId,
        )?.params.requestId as string | undefined,
      "approval request",
    );
  const approve = (sessionId: string, requestId: string) =>
    ask("agent/approve", { sessionId, requestId, decision: { approved: true } });
  return {
    ...{ ws, received, hostId, ask, submit, running, idle, stop, approval, approve },
    closed: () => closeCode,
  };
}

const row = (text: string) =>
  JSON.stringify({ id: "row", type: "message", data: { role: "assistant", content: text } }) + "\n";
const cut = '{"id":"cut","type":"message","data":{"role":"assistant","content":"half a rec';

test.each([
  ["a damaged line", cut + "\n" + row("after the damage"), 1],
  ["an unfinished last line", cut, 1],
  ["over 32 MiB and an unfinished last line", row("x".repeat(MiB)).repeat(33) + cut, undefined],
])("a Session whose record holds %s still takes messages", async (_name, tail, skipped) => {
  const { server, cookie, transcript } = await hub();
  const tab = await open(server, cookie);
  expect(await tab.submit("chat", "before")).toMatchObject({ status: "accepted" });
  await tab.idle("chat");
  appendFileSync(transcript("chat"), tail);
  for (const task of ["first after", "second after"]) {
    expect(await tab.submit("chat", task)).toMatchObject({ status: "accepted" });
    await tab.idle("chat");
  }
  // Only the export is bounded, and it says what it had to leave out.
  const exported = await request(server, "GET", "/api/v1/sessions/chat/export?format=json", cookie);
  expect(exported.status).toBe(skipped ? 200 : 413);
  if (!skipped) return;
  const { transcript: events, skippedRecords } = (await exported.json()) as any;
  expect(skippedRecords).toBe(skipped);
  expect(JSON.stringify(events)).toContain("second after");
  expect(readFileSync(transcript("chat"), "utf8")).toContain(cut);
});

/** Every signed-in device was last seen two minutes ago, so its next check wants to save. */
function ageLogins(dataDir: string) {
  const file = join(dataDir, "hub/auth.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  for (const login of record.sessions) {
    login.createdAt -= 120_000;
    login.lastSeenAt -= 120_000;
  }
  writeFileSync(file, JSON.stringify(record));
}

test("a full disk signs nobody out, and a running task can still be answered and stopped", async () => {
  const { server, cookie, dataDir } = await hub();
  const tab = await open(server, cookie);
  await tab.submit("held", "hold");
  await tab.submit("asking", "approval");
  const requestId = await tab.approval("asking");
  const full = spyOn(HubAuthStore.prototype as any, "write").mockImplementation(() => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  try {
    ageLogins(dataDir);
    await until(() => full.mock.calls.length > 0, "a login check that wants to save");
    await Bun.sleep(100);
    expect(tab.closed()).toBeUndefined();
    expect((await tab.approve("asking", requestId)).error).toBeUndefined();
    await tab.idle("asking");
    expect((await tab.stop("held")).error).toBeUndefined();
    await tab.idle("held");
    // One attempt a minute is enough for a time nobody depends on.
    expect(full).toHaveBeenCalledTimes(1);

    const again = await request(server, "POST", "/api/v1/auth/login", "", {
      username: "admin",
      password: PASSWORD,
    });
    expect(again.status).toBe(503);
    expect(((await again.json()) as any).error).toContain("磁盘已满");
  } finally {
    full.mockRestore();
  }
  const status = await request(server, "GET", "/api/v1/auth/status", cookie);
  expect(await status.json()).toMatchObject({ authenticated: true });
  expect(tab.closed()).toBeUndefined();
});

test("a login file that cannot be read refuses requests until it can, and a real sign-out still closes the page", async () => {
  const { server, cookie, dataDir, transcript } = await hub();
  const tab = await open(server, cookie);
  const read = () => tab.ask("session-v2/sessions/open", { hostId: tab.hostId, sessionId: "chat" });
  await tab.submit("chat", "before");
  await tab.idle("chat");
  expect((await read()).error).toBeUndefined();
  await tab.submit("busy", "until told");
  const subscribed = await tab.ask("session-v2/sessions/subscribeDirectory", {
    hostId: tab.hostId,
  });
  expect(subscribed.error).toBeUndefined();
  const file = join(dataDir, "hub/auth.json");
  const saved = readFileSync(file);
  // It goes while the page is reading a conversation, which it still gets.
  const identity = SessionV2Directory.prototype.historyIdentity;
  const reading = spyOn(SessionV2Directory.prototype, "historyIdentity").mockImplementation(
    function (this: SessionV2Directory, ...args) {
      writeFileSync(file, "");
      return identity.apply(this, args);
    },
  );
  try {
    expect((await read()).error).toBeUndefined();
  } finally {
    reading.mockRestore();
  }
  // The other turn ends meanwhile, which updates the page's list without any request.
  writeFileSync(join(dataDir, "worker/end-turn"), "");
  await until(
    () =>
      tab.received.some(
        ({ method, params }) =>
          method === "session-v2/session/upserted" &&
          params.session.sessionId === "busy" &&
          params.session.runState === "idle",
      ),
    "the end of the turn in the page's list",
  );
  expect(tab.closed()).toBeUndefined();
  // Refused by its own id and as not sent, so the page keeps the text and can offer it again.
  expect(await tab.submit("chat", "during")).toMatchObject({
    message: expect.stringContaining("暂时无法核验登录"),
    data: { delivery: "not_sent" },
  });
  writeFileSync(file, saved);
  expect(await tab.submit("chat", "after")).toMatchObject({ status: "accepted" });
  await tab.idle("chat");
  // The same when it goes while the message is being prepared.
  const prepare = HubUploads.prototype.prepare;
  const staging = spyOn(HubUploads.prototype, "prepare").mockImplementation(function (
    this: HubUploads,
    ...args
  ) {
    writeFileSync(file, "");
    return prepare.apply(this, args);
  });
  try {
    expect(await tab.submit("chat", "halfway")).toMatchObject({
      status: "rejected",
      message: expect.stringContaining("暂时无法核验登录"),
    });
  } finally {
    staging.mockRestore();
    writeFileSync(file, saved);
  }
  expect(readFileSync(transcript("chat"), "utf8")).not.toContain("halfway");

  new HubAuthStore({ dataDir }).revokeAllSessions();
  await until(() => tab.closed(), "the confirmed sign-out");
  expect(tab.closed()).toBe(4401);
});

async function saveConnection(server: HeadlessServer, cookie: string, id: string) {
  const response = await request(server, "PUT", "/api/v1/configuration/connections", cookie, {
    ...{ id, catalogId: "openai", model: "gpt-4o", apiKey: `FAKE-KEY-${id}` },
    expectedRevision: null,
  });
  return response.ok ? "saved" : ((await response.json()) as any).error;
}

test("a page dropped while it sends leaves its conversation free for the next one", async () => {
  const { server, cookie, transcript } = await hub();
  const behind = await open(server, cookie);
  const send = HubOutboundTransport.prototype.send;
  // What the transport does to a page that stopped reading, at the moment its run is announced.
  const drop = spyOn(HubOutboundTransport.prototype, "send").mockImplementation(function (
    this: HubOutboundTransport,
    tab,
    line,
    drained,
  ) {
    if (!/"serve\/sessionStatus".*"running":true/.test(line))
      return send.call(this, tab, line, drained);
    tab.terminate();
    return false;
  });
  try {
    void behind.submit("chat", "from the slow page").catch(() => {});
    await until(() => behind.closed(), "the dropped page");
  } finally {
    drop.mockRestore();
  }
  const next = await open(server, cookie);
  await next.idle("chat");
  expect(await next.submit("chat", "from the next page")).toMatchObject({ status: "accepted" });
  await next.idle("chat");
  expect(readFileSync(transcript("chat"), "utf8").match(/from the (slow|next) page/g)).toEqual([
    "from the slow page",
    "from the next page",
  ]);
  expect(await saveConnection(server, cookie, "web")).toBe("saved");
});

test("settings the worker has not taken hold back new messages, never answers or Stop", async () => {
  const { server, cookie, dataDir } = await hub();
  const tab = await open(server, cookie);
  for (const id of ["asking", "busy"]) {
    await tab.submit(id, "before");
    await tab.idle(id);
  }
  const refuse = join(dataDir, "worker/refuse-settings");
  writeFileSync(refuse, "");
  expect(await saveConnection(server, cookie, "first")).toContain("未能生效");
  rmSync(refuse);
  expect(await tab.submit("other", "new work")).toMatchObject({
    status: "rejected",
    message: expect.stringContaining("重新保存配置"),
  });
  // Turns the worker started by itself are running tasks too.
  expect(await saveConnection(server, cookie, "second")).toContain("等待当前任务完成");
  expect((await tab.approve("asking", await tab.approval("asking"))).error).toBeUndefined();
  await tab.idle("asking");
  expect((await tab.stop("busy")).error).toBeUndefined();
  await tab.idle("busy");
  expect(await saveConnection(server, cookie, "second")).toBe("saved");
  expect(await tab.submit("other", "new work")).toMatchObject({ status: "accepted" });
});

test("a second Hub on the same data directory is refused and leaves the first one's request waiting", async () => {
  const { server, start, cookie, dataDir } = await hub();
  const tab = await open(server, cookie);
  await tab.submit("chat", "before");
  await tab.idle("chat");
  decisionEventPublisher(() => join(dataDir, "worker/sessions"))("chat", {
    ...{ type: "approval_requested", requestId: "approval-chat" },
    ...{ toolName: "Write", action: "Write a file" },
  });
  await tab.submit("chat", "approval");
  const requestId = await tab.approval("chat");
  const ledger = join(dataDir, "session-v2/live-decisions.json");
  const history = join(dataDir, "worker/sessions/chat/output-journal.jsonl");
  const record = () => [ledger, history].map((file) => readFileSync(file, "utf8"));
  const waiting = record();
  expect(waiting[0]).toContain(requestId);

  const second = await start().then(
    () => "started",
    (error: Error) => error.message,
  );
  expect(record()).toEqual(waiting);
  expect(second).toContain("这个数据目录正被另一个 Hub 使用");
  expect((await tab.approve("chat", requestId)).error).toBeUndefined();
  await tab.idle("chat");
  expect(record()).toEqual(["[]", waiting[1]!]);

  // The next Hub still ends what one that died left waiting.
  await server.close();
  writeFileSync(ledger, waiting[0]!);
  await start();
  expect(record()[0]).toBe("[]");
  expect(record()[1]).toContain('"decision":"expired"');
});

/** A reviewed panel that asks for scheduled tasks. */
async function installPanel(dir: string) {
  const path = join(dir, "panel");
  mkdirSync(join(path, ".codeshell-panel"), { recursive: true });
  mkdirSync(join(path, "app"));
  writeFileSync(join(path, "app/index.html"), "<!doctype html><html><head></head></html>");
  writeFileSync(
    join(path, ".codeshell-panel/panel.json"),
    JSON.stringify({
      ...{ schemaVersion: 1, id: "schedule", version: "1.0.0", title: { default: "Schedule" } },
      ...{ entry: "app/index.html", icon: "panel", placement: "right-dock", singleton: true },
      permissions: ["context.workspace", "context.session", "automations.manage"],
    }),
  );
  const { reviewToken } = await previewLocalPanelApp({ kind: "dir", path });
  await installReviewedLocalPanelApp({ kind: "dir", path }, reviewToken, new Date().toISOString());
}

test.each([
  ["belong to another project", "属于另一个项目", { cwd: "/another/project" }],
  ["cannot be read", "无法使用", undefined],
])("a Hub whose scheduled tasks %s runs without them", async (_name, reason, job) => {
  const { dir, dataDir, server, start } = await hub();
  await server.close();
  await installPanel(dir);
  const file = join(dataDir, "panel-automations/records/cron.json");
  const due = { schedule: "1m", enabled: true, createdAt: 1, nextRun: 1, runCount: 0 };
  const saved = job
    ? JSON.stringify({
        version: 1,
        jobs: [{ id: "job", name: "Job", prompt: "Go", ...due, ...job }],
      })
    : "";
  writeFileSync(file, saved);

  const next = await start();
  const cookie = await signIn(next);
  const tab = await open(next, cookie);
  expect(await tab.submit("chat", "hello")).toMatchObject({ status: "accepted" });
  const { panels } = (await (await request(next, "GET", "/api/v1/panels", cookie)).json()) as any;
  expect(panels).toMatchObject([{ id: "schedule", compatibility: { supported: true } }]);
  expect(panels[0].compatibility.reasons).toEqual([expect.stringContaining(reason)]);
  expect(readFileSync(file, "utf8")).toBe(saved);
});

test("a connection saved in the browser never copies the server's own keys into the project", async () => {
  const { dir, cwd, server, cookie } = await hub();
  const project = join(cwd, ".code-shell/settings.local.json");
  const defaults = join(dir, "home/.code-shell/settings.json");
  mkdirSync(join(dir, "home/.code-shell"), { recursive: true });
  const useKey = (apiKey: string) =>
    writeFileSync(
      defaults,
      JSON.stringify({
        credentials: [{ id: "server", catalogId: "openai", apiKey }],
        modelConnections: [
          { id: "default", catalogId: "openai", tag: "text", model: "m", credentialId: "server" },
        ],
      }),
    );
  useKey("FAKE-SERVER-KEY");
  expect(await saveConnection(server, cookie, "web")).toBe("saved");
  const saved = readFileSync(project, "utf8");
  expect(saved).toContain("FAKE-KEY-web");
  expect(saved).not.toContain("FAKE-SERVER-KEY");

  // Both connections still find their key, and a key replaced on the server counts at once.
  useKey("FAKE-REPLACED-KEY");
  const settings = new SettingsManager(cwd, "full").get();
  const keyOf = (id: string) => {
    const { credentialId } = settings.modelConnections.find((entry) => entry.id === id)!;
    return settings.credentials.find((entry) => entry.id === credentialId)?.apiKey;
  };
  expect([keyOf("default"), keyOf("web")]).toEqual(["FAKE-REPLACED-KEY", "FAKE-KEY-web"]);

  // Settings that cannot be read are not the same as none.
  writeFileSync(defaults, "{");
  expect(await saveConnection(server, cookie, "later")).toContain(defaults);
  expect(readFileSync(project, "utf8")).toBe(saved);
});
