/* Persisted native cloud projects remain usable without a chat runtime switcher. */
/* global document, window */
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { HubV3Fixture } from "../../web/app/hub-v3.fixture.ts";
import { bounded } from "./cloud-chooser-fixture.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  assert,
  captureRendererErrors,
  expandSidebar,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
  seedWorkbenchSessions,
  waitForAsyncFunction,
} from "./electron-harness.mjs";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isolated = await makeIsolatedElectronHome("codeshell-native-cloud-e2e-");
const screenshotDir = process.env.CODESHELL_PROJECT_LOCATION_SCREENSHOT_DIR;
const localPath = join(isolated.home, "Existing project");
const sessionId = "shared-local-and-cloud-session";
const localTitle = "已有本地会话";
const cloudTitle = "已有云端会话";
const localText = "仅保存在此计算机的历史消息。";
const cloudText = "仅保存在云端的历史消息。";
const environmentId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const cookie = `cs_hub_session=${"a".repeat(43)}`;
const password = "native-test-password";
const rpcCalls = [];
const sockets = new Set();
const wss = new WebSocketServer({ noServer: true });
const hub = new HubV3Fixture("fixture-hub-host", projectId);
hub.live = true;
hub.session(sessionId, [{ user: "云端已有问题", answer: cloudText }], { title: cloudTitle });
let app, win, origin;
let processLog = "";
let authenticated = true;
let confinement, guardReceipt, electronClosed;
let passed = false;
const failures = [];
function history(id, user, assistant) {
  const now = Date.now();
  return [
    { id: `${id}-meta`, type: "session_meta", timestamp: now, data: { sessionId: id } },
    {
      id: `${id}-user`,
      type: "message",
      timestamp: now,
      data: { role: "user", content: user },
    },
    { id: `${id}-turn`, type: "turn_boundary", timestamp: now, data: {} },
    {
      id: `${id}-assistant`,
      type: "message",
      timestamp: now,
      data: { role: "assistant", content: assistant },
    },
  ];
}
const submitMethod = "session-v2/sessions/submitInput";
const server = createServer(async (req, res) => {
  const reply = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (req.url === "/api/v1/auth/status")
    return reply(200, {
      initialized: true,
      authenticated: authenticated && req.headers.cookie === cookie,
    });
  if (req.url === "/api/v1/auth/login" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (input.username !== "owner" || input.password !== password)
      return reply(401, { error: "Invalid login" });
    authenticated = true;
    res.setHeader("set-cookie", `${cookie}; HttpOnly; SameSite=Strict; Path=/`);
    return reply(200, { ok: true });
  }
  if (!authenticated || req.headers.cookie !== cookie)
    return reply(401, { error: "Authentication required" });
  if (req.url === "/api/v1/environment")
    return reply(200, {
      version: 1,
      id: environmentId,
      name: "Cloud fixture",
      kind: "project-host",
      entryPath: "/",
    });
  if (req.url === "/api/v1/projects")
    return reply(200, {
      projects: [
        {
          id: projectId,
          name: "Existing remote project",
          status: "running",
          generation: 1,
          createdAt: 123,
          updatedAt: 123,
        },
      ],
    });
  if (req.url === `/p/${projectId}/api/v1/sessions`)
    return reply(200, {
      sessions: [...hub.rows].map(([sessionId, row]) => ({
        sessionId,
        title: row.title,
        startedAt: 123,
        lastActiveAt: 123,
        running: row.runState === "running",
      })),
    });
  if (req.url === `/p/${projectId}/api/v1/configuration`)
    return reply(200, {
      workspace: { path: "/remote/workspace", settingsScope: "local", skillDirectories: [] },
      defaults: {},
      connections: [],
      catalog: [],
      skills: [],
      mcpServers: [],
      restartRequired: false,
    });
  const upload = req.url.match(new RegExp(`^/p/${projectId}/api/v1/uploads/([\\w-]+)$`));
  if (upload && req.method === "PUT") {
    let size = 0;
    for await (const chunk of req) size += chunk.length;
    return reply(200, { id: upload[1], size });
  }
  return reply(404, { error: "Unknown fixture route" });
});
server.on("upgrade", (req, socket, head) => {
  if (
    !authenticated ||
    req.url !== `/p/${projectId}/ws` ||
    req.headers.cookie !== cookie ||
    req.headers.origin !== origin
  )
    return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
});
wss.on("connection", (ws) => {
  sockets.add(ws);
  ws.on("close", () => sockets.delete(ws));
  const notify = (method, params) => ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  const pendingRuns = new Map();
  const status = (sessionId, subscriptionId, n) =>
    notify("session-v2/session/status", {
      subscriptionId,
      n,
      status: {
        sessionId,
        runState: hub.rows.get(sessionId).runState,
        pending: { questions: [], approvals: [] },
      },
    });
  const finish = (id) => {
    const run = pendingRuns.get(id);
    assert(run?.subscriptionId, "A cloud run has a live v3 subscription");
    pendingRuns.delete(id);
    hub.runState(id, true);
    hub.rows.get(id).runState = "idle";
    notify("agent/approvalResolved", { sessionId: id, requestId: `approval-${id}` });
    status(id, run.subscriptionId, 2);
  };
  ws.on("message", (data) => {
    const message = JSON.parse(data.toString());
    rpcCalls.push(message);
    const { method, params = {}, id } = message;
    const response = (value) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: value }));
    if (method === submitMethod) {
      const { input, channel: _channel, ...key } = params;
      const { sessionId, inputId } = key;
      assert(
        !("cwd" in input) && !("model" in input) && !("permissionMode" in input),
        "Native local authority cannot cross the cloud transport",
      );
      const turn = { user: input.task, answer: "云端原生流式回复", clientMessageId: inputId };
      const existing = hub.rows.get(sessionId);
      if (existing) {
        hub.publish(sessionId, turn);
        existing.runState = "running";
      } else hub.session(sessionId, [turn], { title: input.task, runState: "running" });
      pendingRuns.set(sessionId, {});
      hub.runState(sessionId, false);
      response({
        receipt: { ...key, status: "accepted", turnId: hub.turns.get(sessionId).at(-1).turnId },
      });
      // A watched Session reads its new turn again; a new one is opened by its receipt.
      if (existing) notify("host/streamResync", { sessionIds: [sessionId] });
      notify("serve/sessionsChanged", {});
      return;
    }
    if (method === "session-v2/sessions/control") {
      const running = hub.turns.get(params.sessionId)?.at(-1);
      const stopped =
        running?.status === "inProgress" && params.action.expectedRunId === running.turnId;
      response({ kind: "completed", value: { ok: true, stopped } });
      if (stopped) finish(params.sessionId);
      return;
    }
    const reply = hub.respond(message);
    if (reply) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", ...reply }));
      if (method !== "session-v2/sessions/subscribe") return;
      // Refresh opens a new subscription even if the turn completed on the previous one.
      status(params.sessionId, reply.result.subscriptionId, 1);
      ws.emit("subscribed", params.sessionId);
      const run = pendingRuns.get(params.sessionId);
      if (!run) return;
      run.subscriptionId = reply.result.subscriptionId;
      notify("agent/approvalRequest", {
        sessionId: params.sessionId,
        requestId: `approval-${params.sessionId}`,
        request: {
          toolName: "Shell",
          args: { command: "echo remote" },
          description: "云端审批测试",
        },
      });
      return;
    }
    if (method === "agent/approve") {
      response({ ok: true });
      finish(params.sessionId);
      return;
    }
    response({});
  });
});
const sidebar = () => win.locator("aside");
async function assertNoRuntimeSwitcher() {
  assert(
    (await win
      .getByRole("button", { name: "运行位置：" })
      .or(win.getByRole("button", { name: "Work in:" }))
      .count()) === 0,
    "Chat cannot switch the project's execution location",
  );
}
// Keep exercising persisted native cloud bindings from earlier versions. New
// cloud projects are opened through the project chooser in e2e-cloud-workbench.
async function seedLegacyRuntimeSelection(localProjectId, bindingId) {
  await win.evaluate((input) => window.codeshell.cloudEnvironment.select(input), {
    localProjectId,
    bindingId,
  });
  await win.reload();
  await dismissTrust();
  await assertNoRuntimeSwitcher();
}
async function newProjectChooser() {
  await expandSidebar(win);
  await sidebar().getByRole("button", { name: "新项目", exact: true }).first().click();
  return win.getByRole("dialog", { name: "新项目", exact: true });
}
async function expandExistingProject() {
  await expandSidebar(win);
  const project = sidebar().getByRole("button", { name: "Existing project", exact: true });
  if ((await project.getAttribute("aria-expanded")) === "false") await project.click();
}
async function dismissTrust() {
  const viewOnly = win
    .getByRole("button", { name: "仅查看" })
    .or(win.getByRole("button", { name: "View only" }));
  if (
    await viewOnly.waitFor({ state: "visible", timeout: 1500 }).then(
      () => true,
      () => false,
    )
  )
    await viewOnly.click();
}
async function screenshot(step) {
  if (screenshotDir)
    await win.screenshot({
      path: join(screenshotDir, `native-cloud-${step}.png`),
      animations: "disabled",
      scale: "css",
    });
}
try {
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  await mkdir(localPath, { recursive: true });
  await mkdir(isolated.codeShellHome, { recursive: true });
  await writeFile(join(localPath, "README.md"), "# Existing local project\n");
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({ autoUpdates: false }),
  );
  await seedViewOnlyWorkbench(isolated, [localPath]);
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const nodeGuard = join(isolated.home, "existing-cloud-node-guard.mjs");
  await writeFile(
    nodeGuard,
    `import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
await import(${JSON.stringify(new URL("../../../scripts/runtime-cost-smoke-isolation.mjs", import.meta.url).href)});
const guardedRequest = http.request;
http.request = function (input, ...args) {
  // ws supplies its ordinary TCP connector even when the application did not
  // request one. Use Node's default connector for this exact fixture upgrade;
  // the existing HTTP guard still checks origin and all transport options.
  if (input && typeof input === "object" && !(input instanceof URL) &&
      input.host === "127.0.0.1" && String(input.port) === ${JSON.stringify(new URL(origin).port)} &&
      input.path === ${JSON.stringify(`/p/${projectId}/ws`)} && input.method === "GET" &&
      input.headers?.Connection === "Upgrade" && input.headers?.Upgrade === "websocket" &&
      input.headers?.Origin === ${JSON.stringify(origin)} && input.headers?.Cookie === ${JSON.stringify(cookie)})
    return guardedRequest.call(this, { ...input, createConnection: undefined }, ...args);
  return guardedRequest.call(this, input, ...args);
};
syncBuiltinESMExports();
assert.throws(() => http.request({ host: "127.0.0.1", port: ${JSON.stringify(new URL(origin).port)}, path: "/other", createConnection() {} }), /custom HTTP transport/);
assert.throws(() => fetch("https://external.invalid/"), /non-fixture request/);
appendFileSync(process.env.CODESHELL_COST_SMOKE_GUARD_LOG, JSON.stringify({
  pid: process.pid, ppid: process.ppid, origin: process.env.CODESHELL_COST_SMOKE_ORIGIN,
  homeId: createHash("sha256").update(process.env.HOME).digest("hex"),
  existingCloudWebSocketGuard: true, negativeProbes: 2,
}) + "\\n", { mode: 0o600 });
`,
    { mode: 0o600 },
  );
  confinement = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin,
    guardModule: pathToFileURL(nodeGuard).href,
    guardReceiptReady: (receipt) => receipt.existingCloudWebSocketGuard === true,
  });
  const mainBootstrap = join(isolated.home, "existing-cloud-browser-guard.cjs");
  await writeFile(
    mainBootstrap,
    `const { app } = require("electron");
const configured = new WeakSet();
globalThis.existingCloudBlockedRequests = 0;
const configure = (browserSession) => {
  if (configured.has(browserSession)) return;
  configured.add(browserSession);
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    if (url.protocol === "ws:") url.protocol = "http:";
    const local = ["file:", "data:", "blob:", "about:", "devtools:", "codeshell-resource:", "codeshell-attachment:"].includes(url.protocol);
    const allowed = local || url.origin === ${JSON.stringify(origin)};
    if (!allowed) globalThis.existingCloudBlockedRequests++;
    callback({ cancel: !allowed });
  });
};
app.on("session-created", configure);
app.on("web-contents-created", (_event, contents) => configure(contents.session));
`,
    { mode: 0o600 },
  );
  app = await launchCodeShellElectron({
    appDir,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    mainEntry: confinement.mainEntry,
    mainBootstrap,
    env: confinement.env,
  });
  const electronChild = app.process();
  electronClosed = new Promise((done) =>
    electronChild.once("close", (code, signal) => done({ code, signal })),
  );
  app.process().stderr?.on("data", (chunk) => {
    processLog = (processLog + chunk.toString()).slice(-12000);
  });
  win = await findCodeShellWindow(app);
  await confinement.assertWorker(app, { requireWorker: false });
  const errors = captureRendererErrors(win);
  await dismissTrust();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, localPath);
  const localChooser = await newProjectChooser();
  await localChooser.getByRole("button", { name: "此计算机", exact: true }).click();
  await localChooser.waitFor({ state: "hidden" });
  await waitForAsyncFunction(
    win,
    async () => (await window.codeshell.projectRegistry.list()).length === 1,
  );
  await dismissTrust();
  const project = (await win.evaluate(() => window.codeshell.projectRegistry.list()))[0];
  const directory = join(isolated.codeShellHome, "sessions", sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      sessionId,
      title: localTitle,
      cwd: localPath,
      origin: "desktop",
      kind: "work",
      parentSessionId: null,
      status: "completed",
      startedAt: 123,
    }),
  );
  await writeFile(
    join(directory, "transcript.jsonl"),
    history(sessionId, "本地已有问题", localText).map(JSON.stringify).join("\n") + "\n",
  );
  await win.evaluate((root) => window.codeshell.setTrust(root, "trusted"), localPath);
  await seedWorkbenchSessions(win, {
    [project.id]: {
      sessions: [
        {
          id: sessionId,
          engineSessionId: sessionId,
          title: localTitle,
          turn: { user: "本地已有问题", assistant: localText },
          createdAt: 123,
          updatedAt: 123,
        },
      ],
      activeSessionId: null,
    },
  });
  await win.reload();
  await dismissTrust();
  await expandExistingProject();
  await sidebar().getByRole("button", { name: localTitle, exact: true }).click();
  await win.getByText(localText, { exact: true }).waitFor();
  await assertNoRuntimeSwitcher();
  const registryBefore = await win.evaluate(() => window.codeshell.projectRegistry.list());
  const readLocalSessions = () =>
    win.evaluate((id) => window.codeshell.sessionV3.listProject(id, 64), project.id);
  const catalogBefore = await readLocalSessions();
  assert(
    catalogBefore?.sessions.some((row) => row.sessionId === sessionId),
    "The local workbench lists the original session",
  );
  const binding = await win.evaluate(
    async ({ origin, password, localProjectId, environmentId, remoteProjectId }) => {
      const api = window.codeshell.cloudEnvironment;
      await api.login({ origin, username: "owner", password });
      return api.bind({ localProjectId, origin, environmentId, remoteProjectId });
    },
    { origin, password, localProjectId: project.id, environmentId, remoteProjectId: projectId },
  );
  await seedLegacyRuntimeSelection(project.id, binding.id);
  await win.locator('[data-runtime="cloud"]').waitFor();
  await expandExistingProject();
  await sidebar().getByRole("button", { name: cloudTitle, exact: true }).click();
  await win.getByText(cloudText, { exact: true }).waitFor();
  assert(
    app.windows().length === 1 && !win.url().startsWith(origin),
    "Cloud stays in the existing native window",
  );
  assert(
    (await win.getByText(localText, { exact: true }).count()) === 0,
    "Equal local/cloud engine IDs cannot mix transcripts",
  );
  await screenshot("history");
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  });
  let chooser = await newProjectChooser();
  await chooser.getByRole("button", { name: "此计算机", exact: true }).click();
  await chooser.waitFor({ state: "hidden" });
  assert(
    (await win.evaluate((id) => window.codeshell.cloudEnvironment.getSelection(id), project.id))
      .bindingId === binding.id,
    "Canceling the local folder picker preserves the legacy cloud selection",
  );
  await win.getByText(cloudText, { exact: true }).waitFor();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, localPath);
  chooser = await newProjectChooser();
  await chooser.getByRole("button", { name: "此计算机", exact: true }).click();
  await chooser.waitFor({ state: "hidden" });
  await win.getByText(localText, { exact: true }).waitFor();
  await assertNoRuntimeSwitcher();
  chooser = await newProjectChooser();
  // This isolated Hub has no account service. Supply its chooser state only.
  // e2e-cloud-workbench covers the account login and policy refresh.
  const features = await win.evaluate(() => window.codeshell.accountFeatures.snapshot());
  const remoteProject = chooser.getByRole("button", {
    name: "打开云端项目：Existing remote project",
    exact: true,
  });
  // The application's own refresh can replace the supplied state before the click.
  for (let attempt = 0; attempt < 10 && !(await remoteProject.count()); attempt++) {
    await app.evaluate(
      ({ BrowserWindow }, snapshot) =>
        BrowserWindow.getAllWindows()[0].webContents.send("accountFeatures:changed", snapshot),
      { ...features, "cloud.projects": { id: "cloud.projects", state: "ready" } },
    );
    await chooser
      .getByRole("button", { name: "云端", exact: true })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await remoteProject.waitFor({ timeout: 2_000 }).catch(() => {});
  }
  await remoteProject.click();
  await chooser.waitFor({ state: "hidden" });
  await win.locator('[data-runtime="cloud"]').waitFor();
  await expandExistingProject();
  await sidebar().getByRole("button", { name: cloudTitle, exact: true }).click();
  await win.getByText(cloudText, { exact: true }).waitFor();
  await sidebar().getByRole("button", { name: "在 Existing project 中开始新对话" }).click();
  const composer = win.locator("textarea").last();
  const feed = win.locator('[data-runtime="cloud"] [data-session-feed]');
  await composer.fill("请在云端执行");
  await composer.press("Enter");
  await win.getByText("云端原生流式回复", { exact: true }).waitFor();
  await feed.getByText("云端审批测试", { exact: true }).waitFor();
  await screenshot("stream-approval");
  await feed.getByRole("button", { name: "仅本次批准", exact: true }).click();
  await win.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
  assert(
    rpcCalls.filter((row) => row.method === submitMethod).length === 1,
    "One native send produces one cloud run",
  );
  assert(
    rpcCalls.some((row) => row.method === "agent/approve"),
    "Native approval reaches the cloud",
  );
  await sidebar().getByRole("button", { name: "在 Existing project 中开始新对话" }).click();
  await composer.fill("请在云端取消");
  await composer.press("Enter");
  await feed.getByText("云端审批测试", { exact: true }).waitFor();
  await win.getByRole("button", { name: "停止", exact: true }).click();
  await win.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
  const cancel = rpcCalls.find((row) => row.method === "session-v2/sessions/control");
  assert(
    cancel && cancel.params.sessionId !== sessionId && cancel.params.action.expectedRunId,
    "Native stop names the turn of the captured cloud session",
  );
  // The Session above was first written elsewhere (the Hub's Web workbench).
  await sidebar().getByRole("button", { name: cloudTitle, exact: true }).click();
  await win.getByText(cloudText, { exact: true }).waitFor();
  await win
    .locator('[data-runtime="cloud"] input[type="file"]')
    .first()
    .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
  await win.getByText("notes.txt", { exact: true }).first().waitFor();
  await composer.fill("桌面接着网页的会话");
  await composer.press("Enter");
  await feed.getByRole("button", { name: "仅本次批准", exact: true }).click();
  await win.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
  await feed.getByText("桌面接着网页的会话", { exact: true }).waitFor();
  const continued = rpcCalls.filter((row) => row.method === submitMethod).at(-1).params;
  assert(
    continued.sessionId === sessionId && continued.input.uploadIds?.length === 1,
    "A Session first written in the Web continues from the desktop with its attachment",
  );
  assert(
    !rpcCalls.some((row) => row.method === "agent/run" || row.method === "agent/cancel"),
    "The desktop never falls back to the old run commands",
  );
  await screenshot("continue-web-session");
  const firstRunCount = rpcCalls.filter((row) => row.method === submitMethod).length;
  // The last answer remains visible while offline. Wait for the new socket
  // to subscribe to the same session before testing a second disconnection.
  const reconnected = new Promise((resolve) =>
    wss.once("connection", (socket) => socket.once("subscribed", resolve)),
  );
  for (const socket of sockets) socket.terminate();
  await win.getByRole("button", { name: "重新连接", exact: true }).click();
  assert(
    (await bounded(reconnected, "Cloud session resubscription")) === sessionId,
    "Reconnect subscribes to the selected cloud session",
  );
  await win.getByText("云端原生流式回复", { exact: true }).waitFor();
  assert(
    rpcCalls.filter((row) => row.method === submitMethod).length === firstRunCount,
    "Reconnect never resends an executed command",
  );
  authenticated = false;
  for (const socket of sockets) socket.terminate();
  await win.getByRole("button", { name: "重新登录", exact: true }).click();
  const signIn = win.getByRole("dialog", { name: "重新登录云端", exact: true });
  assert(
    (await signIn.getByLabel("云端服务地址", { exact: true }).inputValue()) === origin &&
      (await signIn.getByLabel("云端服务地址", { exact: true }).getAttribute("readonly")) !== null,
    "Reauthentication is bound to the current cloud origin",
  );
  await assertNoRuntimeSwitcher();
  await signIn.getByLabel("用户名", { exact: true }).fill("owner");
  await signIn.getByLabel("密码", { exact: true }).fill("incorrect-password");
  await signIn.getByRole("button", { name: "登录", exact: true }).click();
  await signIn.getByRole("alert").waitFor();
  assert(
    (await signIn.getByLabel("密码", { exact: true }).inputValue()) === "",
    "A failed sign-in clears the password and permits retry",
  );
  await signIn.getByLabel("密码", { exact: true }).fill(password);
  await screenshot("sign-in");
  await signIn.getByRole("button", { name: "登录", exact: true }).click();
  await signIn.waitFor({ state: "hidden" });
  await win.waitForFunction(
    () => !document.querySelector('[data-runtime="cloud"] textarea')?.disabled,
  );
  assert(
    rpcCalls.filter((row) => row.method === submitMethod).length === firstRunCount,
    "Reauthentication never replays a task",
  );
  assert(
    JSON.stringify(await win.evaluate(() => window.codeshell.projectRegistry.list())) ===
      JSON.stringify(registryBefore),
    "Remote runtime leaves local roots intact",
  );
  assert(
    JSON.stringify(await readLocalSessions()) === JSON.stringify(catalogBefore),
    "Cloud history never writes local session catalog",
  );
  await win.reload();
  await win.locator('[data-runtime="cloud"]').waitFor();
  assert(
    (await win.evaluate((id) => window.codeshell.cloudEnvironment.getSelection(id), project.id))
      .bindingId === binding.id,
    "Legacy cloud selection persists across reload",
  );
  await assertNoRuntimeSwitcher();
  await sidebar().getByRole("button", { name: cloudTitle, exact: true }).click();
  await win.getByText(cloudText, { exact: true }).waitFor();
  await win.setViewportSize({ width: 390, height: 844 });
  await screenshot("390-zh");
  assert(
    await win.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    "Native cloud fits a narrow window",
  );

  await seedLegacyRuntimeSelection(project.id, null);
  await win.getByText(localText, { exact: true }).waitFor();
  assert(
    (await readFile(join(directory, "transcript.jsonl"), "utf8")).includes(localText),
    "Local durable transcript survives cloud work",
  );
  await win.setViewportSize({ width: 1280, height: 800 });
  await win.evaluate(() => window.localStorage.setItem("codeshell.uiLanguage", "en"));
  await win.reload();
  await win.getByText(localText, { exact: true }).waitFor();
  await assertNoRuntimeSwitcher();
  await seedLegacyRuntimeSelection(project.id, binding.id);
  await win.locator('[data-runtime="cloud"]').waitFor();
  await assertNoRuntimeSwitcher();
  await screenshot("1280-en");
  assert(errors.length === 0, `Renderer errors: ${errors.join("\n")}`);
  guardReceipt = await confinement.assertWorker(app, { requireWorker: false });
  assert(
    (await app.evaluate(() => globalThis.existingCloudBlockedRequests)) === 0,
    "Native existing-project acceptance attempted a non-fixture browser request",
  );
  passed = true;
} catch (error) {
  failures.push(error);
  if (win)
    console.error(
      "Native existing-project diagnostic:",
      JSON.stringify(
        await win
          .evaluate(() => ({
            sidebar: document.querySelector("aside")?.textContent?.slice(0, 4000),
            runtime: document.querySelector('[data-runtime="cloud"]')?.textContent?.slice(0, 4000),
            buttons: [...document.querySelectorAll("aside button")].map((button) => ({
              text: button.textContent,
              label: button.getAttribute("aria-label"),
              expanded: button.getAttribute("aria-expanded"),
            })),
          }))
          .catch(() => ({ unavailable: true })),
      ),
    );
  if (screenshotDir && win) await screenshot("failure").catch(() => {});
  if (processLog) console.error(processLog);
} finally {
  if (app) {
    try {
      await bounded(app.close(), "Existing-project Electron close");
      const result = await bounded(electronClosed, "Existing-project Electron process exit");
      assert(result.code === 0 && !result.signal, "Native Electron did not close cleanly");
    } catch (error) {
      failures.push(error);
    }
  }
  for (const socket of sockets) socket.terminate();
  try {
    await bounded(new Promise((resolve) => wss.close(resolve)), "Existing-project WebSocket close");
    server.closeAllConnections();
    await bounded(new Promise((resolve) => server.close(resolve)), "Existing-project HTTP close");
  } catch (error) {
    failures.push(error);
  }
  if (passed && failures.length === 0) await isolated.cleanup();
  else console.error(`Native existing-project evidence preserved: ${isolated.home}`);
}
if (failures.length)
  throw new AggregateError(failures, "Native existing-project cloud acceptance failed", {
    cause: failures[0],
  });
console.log(
  JSON.stringify({
    passed,
    scenario: "existing-project-native-cloud",
    guardReceipt,
    rpcCalls: rpcCalls.map(({ method }) => method),
    homeCleaned: true,
  }),
);
