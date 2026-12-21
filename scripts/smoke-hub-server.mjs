/**
 * Native Node deployment check against the built CLI and the real Core worker.
 * The only model endpoint is an in-process loopback fixture. All settings,
 * credentials, sessions and tool writes are confined to a fresh temporary tree.
 * Run `bun run build:server` first, then `bun run test:server-smoke`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http, { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createBunTestEnvironment } from "./bun-test-completion.mjs";
import {
  confinedWorkerEnvironment,
  installLocalNetworkGuard,
} from "./runtime-cost-smoke-isolation.mjs";
import { stopSmokeProcess } from "./fixtures/hub-smoke-lifecycle.mjs";

assert.ok(
  process.env.CODE_SHELL_TEST_HOME &&
    process.env.CODE_SHELL_TEST_HOME === process.env.CODE_SHELL_HOME,
  "Run through bun run test:server-smoke to isolate the driver before importing Core",
);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "packages/server/dist/bin/code-shell-serve.js");
assert.ok(existsSync(entry), "Build the server first: bun run build:server");
const require = createRequire(new URL("../packages/server/package.json", import.meta.url));
const { WebSocket } = require("ws");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-hub-smoke-")));
const workspace = join(scratch, "workspace");
const dataDir = join(scratch, "data");
const isolatedHome = join(scratch, "home");
const proofFile = join(workspace, "approved.txt");
const fixtureKey = "local-hub-smoke-only";
const password = "local-smoke-password-12345";
const firstReply = "Native Hub streaming completed.";
const resumedReply = "Native Hub resumed the saved conversation.";
const approvalReply = "The approved write completed.";
const modelRequests = [];
const sockets = new Set();
const processes = new Set();
const hostPids = [];
const controlNonce = randomUUID();
let modelOrigin;
let serverPort = 0;
let contracts;
let driverGuardInstalled = false;
// ws always passes createConnection, which the shared guard correctly rejects.
// This private identity requests Node's standard transport through that guard;
// it never opens a socket or authorizes another custom connection callback.
const fixtureWebSocketTransport = () => assert.fail("Use the guarded standard HTTP transport");
let lastLogs = "";
let lastRpc;

function chunk(model, delta, finishReason = null) {
  return {
    id: "chatcmpl-hub-native-smoke",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function sse(res, item) {
  res.write(`data: ${JSON.stringify(item)}\n\n`);
}

function foregroundRequest(marker) {
  // Background title requests may arrive after the foreground reply.
  const request = modelRequests.findLast(
    (body) =>
      body.tools?.length &&
      body.messages.some(
        (message) => message.role === "user" && JSON.stringify(message.content).includes(marker),
      ),
  );
  assert.ok(request, `Missing foreground provider request for ${marker}`);
  return request;
}

const modelServer = createServer((req, res) => {
  void (async () => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    assert.equal(body.stream, true);
    modelRequests.push(body);
    const messages = body.messages ?? [];
    const userIndex = messages.findLastIndex(
      (message) => message.role === "user" && JSON.stringify(message.content).includes("SMOKE_"),
    );
    const task = JSON.stringify(messages[userIndex]?.content ?? "");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    if (task.includes("SMOKE_CANCEL")) {
      sse(res, chunk(body.model, { role: "assistant", content: "Waiting for cancellation." }));
      // Keep the stream open so agent/cancel must abort an actual model request.
      return;
    }
    if (
      task.includes("SMOKE_APPROVAL") &&
      !messages
        .slice(userIndex)
        .some((m) => m.role === "tool" && m.tool_call_id === "call_hub_smoke_write")
    ) {
      const tools = new Set((body.tools ?? []).map((tool) => tool.function.name));
      const writeActive = tools.has("Write");
      const selectionReceipt = body.messages.findLast(
        (message) =>
          message.role === "tool" && message.tool_call_id === "call_hub_smoke_discover_write",
      );
      if (selectionReceipt) {
        assert.equal(writeActive, false, "Discovery must keep the top tool list frozen");
        assert.ok(tools.has("CallTool"));
        assert.equal(typeof selectionReceipt.content, "string");
        assert.match(selectionReceipt.content, /schemaRef: select:Write/);
        const definition = JSON.parse(
          selectionReceipt.content.split("\n").find((line) => line.startsWith("{")),
        );
        assert.equal(definition.name, "Write");
        assert.equal(definition.inputSchema.type, "object");
        assert.equal(definition.inputSchema.properties.file_path.type, "string");
        assert.equal(definition.inputSchema.properties.content.type, "string");
        assert.deepEqual(definition.inputSchema.required, ["file_path", "content"]);
      }
      const writeReady = writeActive || !!selectionReceipt;
      if (!writeReady) assert.ok(tools.has("ToolSearch"));
      const writeArgs = { file_path: proofFile, content: "approved by Hub\n" };
      const call = writeActive
        ? { name: "Write", args: writeArgs }
        : selectionReceipt
          ? { name: "CallTool", args: { name: "Write", args: writeArgs } }
          : { name: "ToolSearch", args: { query: "select:Write" } };
      sse(
        res,
        chunk(body.model, {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: writeReady ? "call_hub_smoke_write" : "call_hub_smoke_discover_write",
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.args),
              },
            },
          ],
        }),
      );
      sse(res, chunk(body.model, {}, "tool_calls"));
    } else {
      const reply = task.includes("SMOKE_RESUME")
        ? resumedReply
        : task.includes("SMOKE_APPROVAL")
          ? approvalReply
          : firstReply;
      const split = Math.floor(reply.length / 2);
      sse(res, chunk(body.model, { role: "assistant", content: reply.slice(0, split) }));
      sse(res, chunk(body.model, { content: reply.slice(split) }));
      sse(res, chunk(body.model, {}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  })().catch((error) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: error.message } }));
  });
});

class RpcClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.waiters = new Set();
    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      this.messages.push(message);
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      }
      for (const waiter of this.waiters) {
        if (waiter.predicate(message)) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          waiter.resolve(message);
        }
      }
    });
    ws.on("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("WebSocket closed before RPC completion"));
      }
      this.pending.clear();
      for (const waiter of this.waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("WebSocket closed before notification"));
      }
      this.waiters.clear();
    });
    ws.on("error", () => {});
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timed out: ${method}`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  waitFor(predicate, label) {
    const seen = this.messages.find(predicate);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`Notification timed out: ${label}`));
      }, 30_000);
      this.waiters.add(waiter);
    });
  }

  text(sessionId) {
    return this.messages
      .filter(
        (m) =>
          m.method === "agent/streamEvent" &&
          m.params.sessionId === sessionId &&
          m.params.event.type === "text_delta",
      )
      .map((m) => m.params.event.text)
      .join("");
  }
}

async function boot() {
  const needsSetup = !existsSync(join(dataDir, "hub/auth.json"));
  // Only the owned model origin is reachable from the Host and its workers.
  // The inherited preload runs before either process imports production code.
  const env = {
    ...confinedWorkerEnvironment(
      createBunTestEnvironment(process.env, scratch),
      isolatedHome,
      modelOrigin,
      new URL("./fixtures/hub-smoke-guard.mjs", import.meta.url).href,
    ),
    NODE_ENV: "production",
    DISABLE_AUTOUPDATER: "1",
    CODESHELL_SELF_UPDATE_CHECK: "0",
    CODESHELL_HUB_SMOKE_CONTROL: controlNonce,
  };
  const child = spawn(
    process.execPath,
    [
      entry,
      "--auth",
      "hub",
      "--host",
      "127.0.0.1",
      "--port",
      String(serverPort),
      "--cwd",
      workspace,
      "--data-dir",
      dataDir,
    ],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
    },
  );
  processes.add(child);
  hostPids.push(child.pid);
  let logs = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Node Hub startup timed out")), 20_000);
    child.on("error", (error) => {
      processes.delete(child);
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      processes.delete(child);
      clearTimeout(timer);
      reject(new Error(`Node Hub exited during startup (${code})`));
    });
    const receive = (data) => {
      logs = (logs + data).slice(-30_000);
      lastLogs = logs;
      const url = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(logs)?.[1];
      if (url && (!needsSetup || /#setup=[A-Za-z0-9_-]+/.test(logs))) {
        clearTimeout(timer);
        resolve({ child, url, logs: () => logs });
      }
    };
    child.stdout.on("data", receive);
    child.stderr.on("data", receive);
  });
  const server = await ready;
  // Reuse this exact owned endpoint across restart, without widening the guard
  // to other loopback ports. Core imports happen only after driver confinement.
  serverPort = Number(new URL(server.url).port);
  installLocalNetworkGuard(server.url);
  if (!driverGuardInstalled) {
    const guardedRequest = http.request;
    http.request = function (input, ...args) {
      const options =
        input?.createConnection === fixtureWebSocketTransport
          ? { ...input, createConnection: undefined }
          : input;
      return guardedRequest.call(this, options, ...args);
    };
    syncBuiltinESMExports();
    driverGuardInstalled = true;
  }
  assert.throws(() => fetch(modelOrigin), /refused a non-fixture request/);
  assert.throws(() => fetch("https://example.invalid/denied"), /refused a non-fixture request/);
  assert.throws(
    () => http.request(server.url, { createConnection: () => {} }),
    /refused a custom HTTP transport/,
  );
  contracts ??= (await import("../packages/core/dist/index.js")).CONTRACTS;
  const health = await (await fetch(`${server.url}/health`)).json();
  assert.deepEqual(
    { status: health.status, mode: health.mode, keys: Object.keys(health).sort() },
    { status: "ok", mode: "hub", keys: ["contracts", "mode", "status"] },
  );
  assert.deepEqual(health.contracts, JSON.parse(JSON.stringify(contracts)));
  return server;
}

async function stop(child, cleanup = false) {
  await stopSmokeProcess(child, {
    cleanup,
    requestStop: () =>
      process.platform === "win32"
        ? child.send({ action: "hub-smoke-shutdown", nonce: controlNonce })
        : child.kill("SIGTERM"),
    forceStop: () => {
      if (process.platform === "win32") child.kill("SIGKILL");
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    },
  });
}

async function connect(server, cookie) {
  const ws = new WebSocket(`${server.url.replace("http:", "ws:")}/ws`, {
    headers: { cookie, origin: server.url },
    createConnection: fixtureWebSocketTransport,
    followRedirects: false,
  });
  sockets.add(ws);
  const rpc = new RpcClient(ws);
  lastRpc = rpc;
  await once(ws, "open");
  return rpc;
}

async function auth(server, action, body) {
  const response = await fetch(`${server.url}/api/v1/auth/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${action}: ${await response.text()}`);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie?.startsWith("cs_hub_session="));
  return cookie;
}

try {
  for (const dir of [join(workspace, ".code-shell"), isolatedHome, dataDir])
    mkdirSync(dir, { recursive: true });
  modelServer.listen(0, "127.0.0.1");
  await once(modelServer, "listening");
  const modelPort = modelServer.address().port;
  modelOrigin = `http://127.0.0.1:${modelPort}`;
  const settings = JSON.parse(readFileSync(join(root, "deploy/settings.example.json"), "utf8"));
  settings.credentials[0].apiKey = fixtureKey;
  settings.credentials[0].baseUrl = `${modelOrigin}/v1`;
  settings.modelConnections[0].model = "gpt-4o-mini";
  settings.permissions.rules = [{ tool: "Write", decision: "ask" }];
  writeFileSync(join(workspace, ".code-shell/settings.local.json"), JSON.stringify(settings), {
    mode: 0o600,
  });
  const skillDir = join(workspace, ".code-shell/skills/deployment-smoke");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: deployment-smoke\ndescription: HUB_SKILL_DISCOVERY_MARKER\n---\nUse the local fixture.\n",
  );

  let server = await boot();
  const token = /#setup=([A-Za-z0-9_-]+)/.exec(server.logs())?.[1];
  assert.ok(token, "First launch must print an administrator initialization link");
  const cookie = await auth(server, "setup", { token, username: "smoke-admin", password });
  const shell = await fetch(server.url);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /<script[^>]*src=.*assets\//);
  let rpc = await connect(server, cookie);
  console.log("PASS: Node CLI, Web build, health, administrator setup and authenticated WebSocket");

  async function negotiate(socket) {
    const { hostId, sessionVersion } = await socket.request("initialize", {
      sessionVersions: [3],
      ordinaryInput: true,
      inputReceipts: true,
    });
    assert.equal(sessionVersion, 3);
    const { projects } = await socket.request("session-v2/projects/list", { hostId });
    return { hostId, projectId: projects[0].projectId };
  }
  const scope = await negotiate(rpc);
  const submit = async (sessionId, inputId, task) => {
    const start = rpc.messages.length;
    const key = { ...scope, sessionId, inputId, operationId: inputId };
    const { receipt } = await rpc.request("session-v2/sessions/submitInput", {
      ...key,
      channel: "native",
      input: { task },
    });
    assert.ok(["unknown", "accepted"].includes(receipt.status));
    assert.equal(receipt.inputId, inputId);
    await rpc.waitFor(
      (m) =>
        rpc.messages.indexOf(m) >= start &&
        m.method === "serve/sessionStatus" &&
        m.params.sessionId === sessionId &&
        !m.params.running,
      "run completion",
    );
    const confirmed = await rpc.request("session-v2/sessions/getInputReceipt", key);
    assert.equal(confirmed.status, "accepted");
    const { turns } = await rpc.request("session-v2/sessions/open", {
      hostId: scope.hostId,
      sessionId,
    });
    const turn = turns.find((turn) => turn.turnId === confirmed.turnId);
    assert.ok(turn);
    return turn.status;
  };
  const read = async (socket, sessionId) => {
    const key = { hostId: scope.hostId, sessionId };
    const view = await socket.request("session-v2/sessions/open", key);
    const { data: items, nextCursor } = await socket.request("session-v2/items/list", key);
    assert.equal(nextCursor, undefined);
    assert.equal(new Set(items.map((item) => item.itemId)).size, items.length);
    return {
      view,
      items,
      users: items.filter((item) => item.type === "userMessage"),
      text: items
        .filter((item) => item.type === "agentMessage")
        .map((item) => item.text.text)
        .join(""),
    };
  };
  const sessionId = "hub-smoke-stream";
  const result = await submit(sessionId, "smoke-first", "SMOKE_STREAM: reply briefly.");
  assert.equal(result, "completed");
  assert.equal(rpc.text(sessionId), firstReply);
  assert.equal((await read(rpc, sessionId)).text, firstReply);
  assert.ok(existsSync(join(dataDir, "worker/sessions", sessionId, "state.json")));
  console.log("PASS: real Core worker, local model SSE, streamed reply and persisted transcript");

  const beforeSkillDisable = foregroundRequest("SMOKE_STREAM:").messages;
  assert.ok(JSON.stringify(beforeSkillDisable).includes("HUB_SKILL_DISCOVERY_MARKER"));
  const configure = async (section, body) => {
    const response = await fetch(`${server.url}/api/v1/configuration/${section}`, {
      method: "PUT",
      headers: { cookie, origin: server.url, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const snapshot = await response.json();
    assert.equal(response.status, 200, JSON.stringify(snapshot));
    assert.ok(
      !JSON.stringify(snapshot).includes(fixtureKey),
      "Configuration must not return credentials",
    );
    return snapshot;
  };
  const changedSkills = await configure("skills", { name: "deployment-smoke", enabled: false });
  assert.equal(
    changedSkills.skills.find((skill) => skill.name === "deployment-smoke").enabled,
    false,
  );
  await configure("connections", {
    id: settings.modelConnections[0].id,
    catalogId: "openai",
    model: "gpt-4o",
  });
  const settingsRun = await submit(sessionId, "smoke-settings", "SMOKE_SETTINGS: reply briefly.");
  assert.equal(settingsRun, "completed");
  const updatedRequest = foregroundRequest("SMOKE_SETTINGS:");
  assert.equal(updatedRequest.model, "gpt-4o");
  const afterSkillDisable = updatedRequest.messages;
  // This scenario also switches models, which changes the system identity.
  assert.equal(beforeSkillDisable[0].role, "system");
  assert.equal(afterSkillDisable[0].role, "system");
  assert.deepEqual(
    afterSkillDisable.slice(1, beforeSkillDisable.length),
    beforeSkillDisable.slice(1),
    "Disabling a skill must preserve already-sent conversation and context",
  );
  const addedContext = afterSkillDisable.slice(beforeSkillDisable.length);
  const addedText = addedContext
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
    )
    .join("\n");
  assert.ok(!addedText.includes("HUB_SKILL_DISCOVERY_MARKER"));
  assert.ok(
    addedText.includes('<context-section-removed key="skills" />') ||
      addedText.includes(
        '<context-update section="skills">\nRemoved: "deployment-smoke"\n</context-update>',
      ),
    "The same session must receive an explicit skill withdrawal in its appended context",
  );
  console.log(
    "PASS: Web settings change the real worker model and Skill prompt in the same existing session without restarting",
  );

  const approvalSession = "hub-smoke-approval";
  const approvedRun = rpc.request("agent/run", {
    sessionId: approvalSession,
    task: "SMOKE_APPROVAL: write the requested fixture.",
  });
  void approvedRun.catch(() => {});
  const approval = await rpc.waitFor(
    (m) => m.method === "agent/approvalRequest" && m.params.sessionId === approvalSession,
    "tool approval",
  );
  assert.equal(existsSync(proofFile), false, "Write must wait for approval");
  await rpc.request("serve/approval.claim", { requestId: approval.params.requestId });
  await rpc.request("agent/approve", {
    sessionId: approvalSession,
    requestId: approval.params.requestId,
    decision: { approved: true },
  });
  assert.equal((await approvedRun).reason, "completed");
  assert.ok(
    !JSON.stringify(foregroundRequest("SMOKE_APPROVAL:").messages).includes(
      "HUB_SKILL_DISCOVERY_MARKER",
    ),
    "A new session must not receive the disabled skill in its initial context",
  );
  assert.equal(readFileSync(proofFile, "utf8"), "approved by Hub\n");
  assert.equal(rpc.text(approvalSession), approvalReply);
  console.log(
    "PASS: tool waits for a Hub approval lease, then writes only the temporary workspace",
  );

  const cancelSession = "hub-smoke-cancel";
  const cancelledRun = submit(
    cancelSession,
    "smoke-cancel-client-message",
    "SMOKE_CANCEL: stream until stopped.",
  );
  void cancelledRun.catch(() => {});
  const firstDelta = await rpc.waitFor(
    (m) =>
      m.method === "agent/streamEvent" &&
      m.params.sessionId === cancelSession &&
      m.params.event.type === "text_delta",
    "stream before cancellation",
  );
  const viewer = await connect(server, cookie);
  assert.deepEqual(await negotiate(viewer), scope);
  const acceptance = await viewer.request("session-v2/sessions/getInputReceipt", {
    ...scope,
    sessionId: cancelSession,
    inputId: "smoke-cancel-client-message",
    operationId: "smoke-cancel-client-message",
  });
  assert.equal(acceptance.status, "accepted");
  const active = await read(viewer, cancelSession);
  assert.equal(active.view.session.runState, "running");
  assert.equal(active.users.length, 1);
  assert.equal(active.users[0].clientMessageId, "smoke-cancel-client-message");
  assert.equal(active.users[0].text.text, "SMOKE_CANCEL: stream until stopped.");
  if (firstDelta.params.event.outputCursor) assert.equal(active.text, "Waiting for cancellation.");
  else assert.ok(["", "Waiting for cancellation."].includes(active.text));
  viewer.ws.close();
  console.log("PASS: the fresh viewer sees the accepted input once and all durable text");
  assert.equal((await rpc.request("agent/cancel", { sessionId: cancelSession })).ok, true);
  assert.equal(await cancelledRun, "interrupted");
  const finalViewer = await connect(server, cookie);
  assert.deepEqual(await negotiate(finalViewer), scope);
  const final = await read(finalViewer, cancelSession);
  assert.notEqual(final.view.session.runState, "running");
  assert.equal(final.view.incarnation, active.view.incarnation);
  assert.ok(final.view.watermark >= active.view.watermark);
  const changes = await finalViewer.request("session-v2/sessions/changes", {
    hostId: scope.hostId,
    sessionId: cancelSession,
    incarnation: active.view.incarnation,
    since: active.view.watermark,
  });
  assert.equal(changes.reset, false);
  assert.deepEqual(
    final.users.map((item) => item.itemId),
    active.users.map((item) => item.itemId),
  );
  assert.equal(final.text, "Waiting for cancellation.");
  finalViewer.ws.close();
  console.log("PASS: stop interrupts an active model stream and the full reply is read back once");

  const sessionPatch = async (body) => {
    const response = await fetch(`${server.url}/api/v1/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { cookie, origin: server.url, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await sessionPatch({ title: "Smoke deployment conversation" });
  const exported = await fetch(`${server.url}/api/v1/sessions/${sessionId}/export`, {
    headers: { cookie },
  });
  assert.equal(exported.status, 200);
  assert.ok((await exported.text()).includes(firstReply));
  await sessionPatch({ archived: true });
  const hidden = await rpc.request("session-v2/sessions/list", scope);
  assert.ok(!hidden.sessions.some((session) => session.sessionId === sessionId));
  await sessionPatch({ archived: false });
  console.log("PASS: rename, Markdown export, archive and restore operate on real saved sessions");

  rpc.ws.close();
  await stop(server.child);
  server = await boot();
  assert.doesNotMatch(server.logs(), /#setup=/, "Restart must retain the initialized account");
  const savedStatus = await fetch(`${server.url}/api/v1/auth/status`, { headers: { cookie } });
  assert.equal((await savedStatus.json()).authenticated, true);
  const loginCookie = await auth(server, "login", { username: "smoke-admin", password });
  rpc = await connect(server, loginCookie);
  assert.deepEqual(await negotiate(rpc), scope);
  const sessions = await rpc.request("session-v2/sessions/list", scope);
  assert.ok(sessions.sessions.some((session) => session.sessionId === sessionId));
  assert.ok((await read(rpc, sessionId)).text.includes(firstReply));
  assert.equal(
    await submit(sessionId, "smoke-resume", "SMOKE_RESUME: continue the saved conversation."),
    "completed",
  );
  assert.equal(rpc.text(sessionId), resumedReply);
  const resumeRequest = foregroundRequest("SMOKE_RESUME:");
  assert.ok(
    JSON.stringify(resumeRequest.messages).includes(firstReply),
    "Resumed model request must include saved history",
  );
  console.log(
    "PASS: restart preserves administrator, login sessions and conversation history; real Worker resumes it",
  );
  const disposableId = "hub-smoke-delete";
  const disposable = await rpc.request("agent/run", {
    sessionId: disposableId,
    task: "SMOKE_DELETE: create an isolated disposable conversation.",
  });
  assert.equal(disposable.reason, "completed");
  const disposableDir = join(dataDir, "worker/sessions", disposableId);
  assert.ok(existsSync(join(disposableDir, "transcript.jsonl")));
  const disposableUrl = `${server.url}/api/v1/sessions/${disposableId}`;
  const disposableHeaders = { cookie: loginCookie, origin: server.url };
  const deleted = await fetch(disposableUrl, { method: "DELETE", headers: disposableHeaders });
  assert.equal(deleted.status, 200, await deleted.text());
  assert.equal(existsSync(disposableDir), false);
  assert.equal((await fetch(disposableUrl, { headers: disposableHeaders })).status, 404);
  assert.ok(existsSync(join(dataDir, "worker/sessions", sessionId, "state.json")));
  console.log("PASS: the real Worker closes an owned conversation before Hub removes its history");
  rpc.ws.close();
  await stop(server.child);
  const guards = readFileSync(join(isolatedHome, "hub-smoke-guards.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const pid of hostPids) {
    assert.ok(
      guards.some((guard) => guard.pid === pid && guard.origin === modelOrigin),
      "Every native Hub must install its guard before importing production code",
    );
    assert.ok(
      guards.some(
        (guard) =>
          guard.ppid === pid &&
          guard.origin === modelOrigin &&
          /agent-server-stdio\.[cm]?js$/.test(guard.entry),
      ),
      "Every restarted Hub must launch a real worker with the inherited guard",
    );
  }
  console.log("PASS: both native Hubs and workers are confined; both shutdowns exit cleanly");
  console.log("Native Hub deployment smoke passed. No external model service was used.");
} catch (error) {
  console.error(`Native Hub deployment smoke failed: ${error.stack ?? error}`);
  console.error(JSON.stringify(lastRpc?.messages.slice(-12)).slice(-10_000));
  console.error(lastLogs.replace(/#setup=[A-Za-z0-9_-]+/g, "#setup=[redacted]"));
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  const cleanup = await Promise.allSettled([...processes].map((child) => stop(child, true)));
  for (const result of cleanup) {
    if (result.status === "rejected") {
      console.error(`Hub cleanup failed: ${result.reason}`);
      process.exitCode = 1;
    }
  }
  modelServer.closeAllConnections();
  await new Promise((resolve) => modelServer.close(resolve));
  rmSync(scratch, { recursive: true, force: true });
}
