/**
 * The actual Workbench renders a v3 feed read from a synthetic loopback Hub and
 * opens a history attachment through the Hub's own route. Scope: the Session
 * feed is bound by this fixture over the Hub WebSocket (the production binding
 * belongs to useHubController); attachment bytes come from the real Hub, except
 * the `/p/<project>` routing case, which is fulfilled by the browser route
 * mock because the standalone Hub has no project gateway.
 *
 * Usage: node packages/web/scripts/test-hub-session-items-browser.mjs [evidence-dir]
 */
/* global window */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const evidence = path.resolve(
  process.argv[2] ?? mkdtempSync(join(tmpdir(), "hub-items-evidence-")),
);
mkdirSync(evidence, { recursive: true });
const requireDesktop = createRequire(join(repo, "packages/desktop/package.json"));
const { build } = requireDesktop("esbuild");
const { chromium } = requireDesktop("playwright");
const fromRepo = (file) => import(pathToFileURL(join(repo, file)).href);

const { installFixtureNetworkGuard } = await fromRepo("tests/helpers/network-fixture.ts");
const guard = installFixtureNetworkGuard();
const { SessionManager } = await import("@cjhyy/code-shell-core");
const { SessionOutputJournal, historyAttachmentInput } =
  await import("@cjhyy/code-shell-core/internal");
const { sessionV3, sessionItem } = await import("@cjhyy/code-shell-core/session-v2");
const { SessionV2Directory } = await fromRepo("packages/host/dist/index.session-v2.js");
const { environmentIdentity } = await fromRepo("packages/server/dist/environment-identity.js");
const { stageFileBytes } = await fromRepo("packages/server/dist/attachment-service.js");
const { startHeadlessServer } = await fromRepo("packages/server/dist/serve/headless-server.js");

const attachmentPath = "/api/v1/session-attachments/content";
const log = { steps: [], requests: [], refused: [], pageErrors: [], console: [] };
const step = (name, data = {}) => {
  log.steps.push({ name, ...data });
  console.log("STEP", name, JSON.stringify(data));
};
const cleanups = [];
const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-items-")));
cleanups.push(() => rmSync(dir, { force: true, recursive: true }));

try {
  // A registered Session in the Hub directory, published through the real journal.
  const dataDir = join(dir, "data");
  const cwd = join(dir, "workspace");
  const workerDataRoot = join(dir, "runtime");
  const root = join(workerDataRoot, "sessions");
  mkdirSync(cwd);
  mkdirSync(root, { recursive: true });
  const projectId = await environmentIdentity(dataDir);
  const { dev, ino } = statSync(cwd, { bigint: true });
  const identity = JSON.stringify([cwd, String(dev), String(ino)]);
  const rootId = createHash("sha256").update(identity).digest("hex");
  const sessions = new SessionManager(root);
  const directory = new SessionV2Directory(join(dataDir, "session-v2"), root);
  const { hostId } = directory;
  for (const id of ["hub-history", "hub-other"]) {
    const { state } = sessions.create(cwd, "fixture", "fixture", id);
    sessions.saveStateOrUpdateFields(state, {
      project: { projectId, mainRootId: rootId },
      sessionV2CreatedAt: state.startedAt,
    });
    assert.ok(directory.register({ sessionId: id, projectId, createdAt: state.startedAt }));
  }
  directory.close();
  const bytes = Buffer.from("仅用于测试的附件");
  const file = await stageFileBytes({
    cwd,
    sessionId: "hub-history",
    name: "资料.txt",
    bytes,
    origin: "picker",
  });
  const longAnswer = "长".repeat(30_000) + "END-OF-LONG";
  const publish = (sessionId, runId, clientMessageId, prompt, answer, attachments) => {
    sessions.startSessionRun(sessions.readSessionState(sessionId), runId);
    const journal = new SessionOutputJournal(root, sessionId, runId);
    journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
    journal.append({
      type: "session_user_message",
      runId,
      sessionId,
      clientMessageId,
      text: "内部输入",
      ...(attachments
        ? { historyAttachments: historyAttachmentInput(attachments, sessionId, prompt) }
        : { text: prompt }),
    });
    journal.append({ type: "text_delta", text: answer, runId });
    journal.append({ type: "turn_complete", text: answer, reason: "completed", runId });
  };
  publish("hub-history", "first-turn", "user-input", "问题", "HUB-ATTACHMENT-ANSWER", [file]);
  publish("hub-history", "second-turn", "user-input", "第二问", longAnswer);
  publish("hub-other", "other-turn", "other-input", "别的问题", "OTHER-ANSWER");

  const server = await startHeadlessServer({
    authMode: "hub",
    host: "127.0.0.1",
    port: 0,
    cwd,
    dataDir,
    workerDataRoot,
    workerEntryPath: join(dir, "synthetic.cjs"),
  });
  cleanups.push(() => server.close());
  const origin = server.url;
  guard.allowOrigin(origin);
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
  const cookie = setup.headers.get("set-cookie").split(";", 1)[0];

  // The fixture's Session reads: one v3 WebSocket, every reply checked by the public schema.
  // Node's own WebSocket: the fixture guard refuses custom HTTP transports.
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws", { headers: { origin, cookie } });
  cleanups.push(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("Hub WebSocket refused")), { once: true });
  });
  let sequence = 0;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const receive = (event) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id) return;
        ws.removeEventListener("message", receive);
        if (reply.error) reject(Object.assign(new Error(reply.error.message), reply.error));
        else
          resolve(
            method in sessionV3 ? sessionV3[method].result.parse(reply.result) : reply.result,
          );
      };
      ws.addEventListener("message", receive);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const hello = await rpc("initialize", { sessionVersions: [3] });
  assert.equal(hello.sessionVersion ?? 3, 3);
  const open = async (sessionId) => {
    const opened = await rpc("session-v2/sessions/open", {
      hostId,
      sessionId,
      initialTurnsPage: { itemsView: "full", limit: 10 },
    });
    const turns = opened.turns.map(({ items: _items, ...turn }) => turn);
    const items = opened.turns.flatMap((turn) => turn.items ?? []);
    return {
      hostId,
      sessionId,
      generation: opened.incarnation,
      phase: opened.turns.length ? "ready" : "empty",
      turns,
      items,
    };
  };
  const feeds = { main: await open("hub-history"), other: await open("hub-other") };
  const userItems = feeds.main.items.filter((item) => item.type === "userMessage");
  step("opened", {
    turns: feeds.main.turns.map((turn) => turn.turnId),
    items: feeds.main.items.map((item) => [item.turnId, item.itemId, item.type]),
  });
  const first = userItems.find((item) => item.turnId === "first-turn");
  assert.equal(first.text.text, "问题");
  const address = {
    hostId,
    sessionId: "hub-history",
    turnId: first.turnId,
    itemId: first.itemId,
    attachmentId: first.attachments[0].attachmentId,
  };

  const source = `import React from 'react';import{createRoot}from'react-dom/client';import{Workbench}from'./Workbench';import{setApiProject}from'./api-context';
const noop=()=>{};const root=createRoot(document.getElementById('root'));window.openedSubAgents=[];
const bind=(f)=>({...f,readItems:(r)=>window.hubRpc('session-v2/items/read',{hostId:f.hostId,sessionId:f.sessionId,...r}).then(x=>({data:x.data,missing:x.missing})),readRange:(turnId,itemId,range)=>window.hubRpc('session-v2/items/read',{hostId:f.hostId,sessionId:f.sessionId,turnId,itemIds:[itemId],range}).then(x=>({part:x.range})),openSubAgent:(i)=>window.openedSubAgents.push(i.itemId)});
function Fixture(){const[feed,setFeed]=React.useState(()=>bind(window.__feeds.main)),[workspace,setWorkspace]=React.useState('hub-workspace');
window.showFeed=(name,key)=>{setWorkspace(key);setFeed(bind(window.__feeds[name]))};window.patchItems=(items,turns)=>setFeed(f=>({...f,items,turns:turns??f.turns}));window.setProject=(id)=>setApiProject(id);
const controller={panelSessionId:feed.sessionId,host:'hub',workspaceApi:true,connection:'open',activeId:feed.sessionId,chat:{items:[{kind:'user',id:'legacy',text:'内部输入'}],run:'idle'},sessionFeed:feed,sessions:[],workspaceCwd:'/hub-fixture',workspaceName:'Hub fixture',workspaceKey:workspace,title:'Hub fixture',configuration:null,configurationVersion:0,sessionsVersion:0,draft:'',files:[],uploading:false,uploadBusy:false,hasUnsent:false,uncertain:false,running:false,localDrafts:[],approvals:[],approvalCount:()=>0,approvalContent:null,error:'',clearError:noop,setDraft:noop,removeFile:noop,selectSession:noop,newSession:noop,send:()=>false,stop:noop,addFiles:noop,refreshSessions:noop,refreshConfiguration:noop,onAuthLost:noop};
return <Workbench controller={controller}/>}
root.render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  const bundle = await build({
    stdin: { contents: source, resolveDir: join(repo, "packages/web/app"), loader: "tsx" },
    bundle: true,
    write: false,
    outdir: dir,
    platform: "browser",
    format: "iife",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const script = bundle.outputFiles.find((f) => f.path.endsWith(".js")).text;
  const css = bundle.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script>window.__feeds=${JSON.stringify(feeds).replace(/</g, "\\u003c")};</script><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CODESHELL_TEST_CHROMIUM,
    chromiumSandbox: true,
  });
  cleanups.push(() => browser.close());
  const context = await browser.newContext({
    serviceWorkers: "block",
    acceptDownloads: true,
    locale: "zh-CN",
    viewport: { width: 1320, height: 890 },
  });
  const [name, ...value] = cookie.split("=");
  await context.addCookies([
    { url: origin, name, value: value.join("="), httpOnly: true, sameSite: "Strict" },
  ]);
  let mode = "pass";
  let held;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      log.refused.push(url.protocol);
      return route.abort();
    }
    if (url.pathname === "/fixture") return route.fulfill({ contentType: "text/html", body: html });
    const attachment = url.pathname.endsWith(attachmentPath);
    log.requests.push({
      path: url.pathname,
      query: attachment ? [...url.searchParams.entries()] : undefined,
      mode: attachment ? mode : undefined,
    });
    if (!attachment) return route.fulfill({ status: 404, body: "" });
    if (mode === "hold") {
      held = route;
      return;
    }
    if (mode === "deny") return route.fulfill({ status: 401, body: "" });
    if (mode === "project-mock")
      return route.fulfill({ status: 200, body: bytes, headers: { "cache-control": "no-store" } });
    return route.continue();
  });
  await context.routeWebSocket("**/*", (socket) => {
    log.refused.push("socket");
    socket.close();
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => log.pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") log.console.push(message.text());
  });
  const downloads = [];
  page.on("download", (download) => downloads.push(download));
  await page.exposeFunction("hubRpc", (method, params) => rpc(method, params));
  await page.goto(origin + "/fixture");

  const users = page.locator(".msg.user");
  const firstUser = users.filter({ hasText: "问题" }).first();
  await page
    .locator(".msg.assistant")
    .filter({ hasText: "HUB-ATTACHMENT-ANSWER" })
    .waitFor({ timeout: 10_000 });
  assert.equal(await users.count(), 2);
  const firstText = await firstUser.innerText();
  assert.ok(firstText.includes("问题") && firstText.includes("资料.txt"));
  assert.ok(!(await page.locator("body").innerText()).includes("内部输入"));
  assert.ok(!firstText.includes(cwd) && !firstText.includes(file.sha256));
  await firstUser.screenshot({ path: join(evidence, "user-row.png"), animations: "disabled" });
  step("rendered", { firstText, users: await users.allInnerTexts() });

  // Keyboard operation reads the attachment through the Hub's route and saves the same bytes.
  const button = firstUser.getByRole("button", { name: /资料\.txt/ });
  assert.equal(await button.count(), 1);
  assert.equal(log.requests.filter((r) => r.query).length, 0, "nothing is prefetched");
  // Observe the very response consumed as a Blob. Chromium can return zero
  // bytes to DevTools for a no-store download even when the page got the file.
  await page.evaluate((endpoint) => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (new URL(response.url).pathname === endpoint) {
        window.fetch = fetch;
        window.attachmentBytes = response
          .clone()
          .arrayBuffer()
          .then((buffer) => Array.from(new Uint8Array(buffer)));
      }
      return response;
    };
  }, attachmentPath);
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === attachmentPath);
  const downloaded = page.waitForEvent("download");
  await button.focus();
  await page.keyboard.press("Enter");
  const reply = await response;
  assert.equal(reply.status(), 200);
  assert.equal(reply.headers()["cache-control"], "no-store");
  const saved = await downloaded;
  const observed = await page.evaluate(() => window.attachmentBytes);
  step("response-bytes", { page: observed.length, saved: statSync(await saved.path()).size });
  assert.deepEqual(Buffer.from(observed), bytes);
  assert.equal(saved.suggestedFilename(), "资料.txt");
  assert.deepEqual(readFileSync(await saved.path()), bytes);
  const sent = log.requests.filter((r) => r.query);
  assert.deepEqual(sent.at(-1).query, Object.entries(address));
  assert.equal(sent.at(-1).path, attachmentPath);
  step("attachment", { query: sent.at(-1).query, status: reply.status(), bytes: bytes.length });

  // Cross-turn items with the same id stay separate; the long answer is read by its address.
  const second = page.locator(".msg.assistant").filter({ hasText: "END-OF-LONG" });
  assert.equal(await second.count(), 0);
  await page.getByRole("button", { name: "显示完整内容" }).first().click();
  await second.waitFor({ timeout: 10_000 });
  const fullText = await second.innerText();
  assert.ok(fullText.includes("长".repeat(1000)) && fullText.includes("END-OF-LONG"));
  step("full-text", { length: fullText.length });

  // Live delta then completion update the same node.
  const turnId = "live-turn";
  const live = (text, status) =>
    sessionItem.parse({
      itemId: "answer-live",
      turnId,
      ordinal: 900,
      ordinalInFrame: 0,
      updatedOrdinal: 900 + text.length,
      status,
      source: { channel: "native" },
      type: "agentMessage",
      text: { text },
    });
  const base = feeds.main.items;
  await page.evaluate(
    ([items]) => window.patchItems(items),
    [[...base, live("LIVE-", "inProgress")]],
  );
  const liveNode = await page
    .locator(".msg.assistant")
    .filter({ hasText: "LIVE-" })
    .elementHandle();
  await page.evaluate(
    ([items]) => window.patchItems(items),
    [[...base, live("LIVE-COMPLETE", "completed")]],
  );
  await page.locator(".msg.assistant").filter({ hasText: "LIVE-COMPLETE" }).waitFor();
  assert.equal(await liveNode.evaluate((node) => node.isConnected), true);
  assert.ok((await liveNode.innerText()).includes("LIVE-COMPLETE"));
  step("live", { sameNode: true });

  // A late reply after switching Session and project is not shown or saved.
  mode = "hold";
  await button.click();
  for (let i = 0; i < 50 && !held; i++) await page.waitForTimeout(20);
  assert.ok(held, "the attachment request is in flight");
  const before = downloads.length;
  await page.evaluate(() => window.showFeed("other", "other-workspace"));
  await page.locator(".msg.assistant").filter({ hasText: "OTHER-ANSWER" }).waitFor();
  await held.continue().catch(() => {});
  await page.waitForTimeout(1500);
  assert.equal(downloads.length, before);
  assert.equal(await page.locator("[role=alert]").count(), 0);
  assert.ok(!(await page.locator("body").innerText()).includes("资料.txt"));
  step("late-reply", { downloads: downloads.length - before });

  // Revoked access reports in the message without saving anything.
  mode = "deny";
  await page.evaluate(() => window.showFeed("main", "hub-workspace"));
  const again = page.locator(".msg.user").filter({ hasText: "问题" }).first();
  await again.getByRole("button", { name: /资料\.txt/ }).click();
  await again.locator("[role=alert]").waitFor();
  assert.ok((await again.innerText()).includes("已无权读取此附件"));
  assert.equal(downloads.length, before);
  step("revoked", {});

  // The project route prefixes the same five fields (browser route mock, see header).
  mode = "project-mock";
  const project = "00000000-0000-4000-8000-0000000000aa";
  // Selecting a project re-keys the workbench, as the Hub app does.
  await page.evaluate((id) => {
    window.setProject(id);
    window.showFeed("main", "project-workspace");
  }, project);
  const scoped = page.locator(".msg.user").filter({ hasText: "问题" }).first();
  await scoped.locator("[role=alert]").waitFor({ state: "detached" });
  const projectDownload = page.waitForEvent("download");
  await scoped.getByRole("button", { name: /资料\.txt/ }).click();
  assert.deepEqual(readFileSync(await (await projectDownload).path()), bytes);
  const routed = log.requests.filter((r) => r.query).at(-1);
  assert.equal(routed.path, `/p/${project}${attachmentPath}`);
  assert.deepEqual(routed.query, Object.entries(address));
  step("project-route", { path: routed.path });

  assert.deepEqual(log.refused, []);
  assert.deepEqual(log.pageErrors, []);
  await page.screenshot({ path: join(evidence, "workbench.png"), animations: "disabled" });
  step("done", { attachmentRequests: log.requests.filter((r) => r.query).length });
} finally {
  await writeFile(join(evidence, "hub-items-log.json"), JSON.stringify(log, null, 2));
  for (const cleanup of cleanups.reverse()) await cleanup();
  guard.restore();
}
console.log("hub session items browser acceptance passed; evidence:", evidence);
