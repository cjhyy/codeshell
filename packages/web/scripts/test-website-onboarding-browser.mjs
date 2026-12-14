/** Real website / project / workbench UI, with owned Account, runtime and model responses.
 * No production accounts, providers or credentials. Use run-isolated-node-smoke.mjs.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated smoke runner");
assert.equal(process.env.CODE_SHELL_TEST_HOME, path.join(process.env.HOME, ".code-shell"));
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(path.join(repo, "packages/desktop/package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
const output = await mkdtemp(path.join(tmpdir(), "codeshell-website-onboarding-"));
const bundle = await build({
  stdin: {
    contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {WebsiteEntry} from './WebsiteShell.js';
      import {ProtocolClient} from './protocol.js';
      // Whether this Web build reads authoritative run-status snapshots from the Hub.
      window.hubRunStatusClient=typeof ProtocolClient.prototype.sessionRunStatus==='function';
      window.fixtureRuns=[];window.fixtureReceipts=[];window.fixtureUnexpected=[];window.fixtureRunStatus=[];
      // Mirrors the cloud Hub (packages/server/src/serve/hub-session-input.ts):
      // ordinary input is a session-v2 submission; the Hub answers once the run
      // is dispatched with an unknown receipt, then confirms it from the transcript.
      // This Hub advertises no shared output reads, so the reply arrives as stream events.
      const hostId='fixture-hub-host',projectId='fixture-hub-project',accepted=new Map();
      // Run state as the Hub reports it: serve/sessionStatus notifications and
      // serve/sessionRunStatus snapshots share one per-process revision.
      const running=new Set(),statusId=/^(?!.*\\.\\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;let revision=0;
      const status=(sessionId,value)=>{value?running.add(sessionId):running.delete(sessionId);return {method:'serve/sessionStatus',params:{sessionId,running:value,revision:++revision}};};
      class OwnedSocket {
        static OPEN=1;readyState=0;
        constructor(url){if(new URL(url).hostname!=='codeshell.site')throw Error('Unexpected socket origin');this.timer=setTimeout(()=>{if(this.readyState===3)return;this.readyState=1;this.onopen?.()},0)}
        close(){clearTimeout(this.timer);this.readyState=3}
        send(raw){const m=JSON.parse(raw),p=m.params||{};let result,events=[];
          const key=({hostId,projectId,sessionId,operationId,inputId})=>({hostId,projectId,sessionId,operationId,inputId});
          if(m.method==='agent/query')result={type:'sessions',data:[]};
          else if(m.method==='serve/approval.snapshot')result={approvals:[],leases:[]};
          else if(m.method==='initialize'&&p.sessionVersions?.includes(2)&&p.inputReceipts&&p.ordinaryInput)
            result={sessionVersion:2,hostId,capabilities:{methods:['session-v2/projects/list'],maxPageFrames:64,inputReceipts:true,ordinaryInput:true}};
          else if(m.method==='session-v2/resolve'&&p.hostId===hostId&&p.allowFresh===true)
            result=accepted.has(p.sessionId)?{kind:'v2',projectId}:{kind:'fresh',projectId};
          else if(m.method==='session-v2/sessions/submitInput'&&p.hostId===hostId&&p.projectId===projectId&&p.channel==='native'&&typeof p.input?.task==='string'){
            window.fixtureRuns.push(p);accepted.set(p.sessionId,key(p));result={receipt:{...key(p),status:'unknown'}};
            events=[status(p.sessionId,true),...[{type:'text_delta',text:'这是隔离测试的回复。'},{type:'turn_complete',reason:'completed'}].map(event=>({method:'agent/streamEvent',params:{sessionId:p.sessionId,event}})),status(p.sessionId,false)];}
          else if(m.method==='serve/sessionRunStatus'&&Array.isArray(p.sessionIds)&&p.sessionIds.length>=1&&p.sessionIds.length<=64&&p.sessionIds.every(id=>typeof id==='string'&&statusId.test(id))){
            window.fixtureRunStatus.push([...p.sessionIds]);
            result={revision,sessions:[...new Set(p.sessionIds)].map(sessionId=>({sessionId,running:running.has(sessionId)}))};}
          else if(m.method==='session-v2/sessions/getInputReceipt'&&JSON.stringify(accepted.get(p.sessionId))===JSON.stringify(key(p))){
            window.fixtureReceipts.push(p.inputId);result={...key(p),status:'accepted',turnId:'fixture-turn'};}
          else{window.fixtureUnexpected.push(m.method);throw Error('Unexpected RPC '+m.method);}
          queueMicrotask(()=>{this.onmessage?.({data:JSON.stringify({jsonrpc:'2.0',id:m.id,result})});
            for(const notice of events)this.onmessage?.({data:JSON.stringify({jsonrpc:'2.0',...notice})});
          });
        }
      }
      window.WebSocket=OwnedSocket;createRoot(document.getElementById('root')).render(<WebsiteEntry setupToken=""/>);`,
    resolveDir: path.join(repo, "packages/web/app"),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  outdir: output,
  platform: "browser",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
});
const js = bundle.outputFiles.find((file) => file.path.endsWith(".js")).text;
const css = bundle.outputFiles.find((file) => file.path.endsWith(".css"))?.text || "";
const origin = "https://codeshell.site";
const installationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const projectId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const account = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  username: "fixture-user",
  displayName: "测试账号",
  role: "member",
};
const features = {
  "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin: origin } },
};
const errors = [],
  blocked = [],
  screenshots = [];
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
});
let context;
async function mount(width, theme) {
  await context?.close();
  context = await browser.newContext({
    viewport: { width, height: width < 760 ? 844 : 960 },
    colorScheme: theme,
    serviceWorkers: "block",
  });
  const calls = [];
  const state = {
    accountOffline: false,
    confirmLeave: false,
    dialogs: [],
    signedIn: false,
    failStart: true,
    projects: [],
    dialogsById: new Map(),
    tasksById: new Map(),
    chatModel: null,
    configuration: {
      workspace: { path: "/owned", settingsScope: "local", skillDirectories: [] },
      defaults: {},
      connections: [],
      catalog: [
        {
          id: "owned",
          displayName: "测试模型服务",
          adapterKind: "openai",
          defaultBaseUrl: "https://owned.invalid/v1",
          needsKey: true,
        },
      ],
      skills: [],
      mcpServers: [],
      restartRequired: false,
    },
  };
  const session = () => ({
    authenticated: state.signedIn,
    refreshRequired: false,
    cloudTarget: { enabled: true, cloudOrigin: origin, accountOrigin: origin, installationId },
    ...(state.signedIn
      ? {
          account,
          csrfToken: "C".repeat(43),
          session: { id: sessionId, expiresAt: Date.now() + 900000 },
          overview: {
            account,
            security: { hasPassword: true, githubLinked: false },
            capabilities: { sessions: true, passwordChange: true, admin: false, links: false },
            stats: { activeSessions: 1, loginMethods: 1 },
            features,
          },
        }
      : {}),
  });
  await context.routeWebSocket("**/*", (socket) => {
    blocked.push(socket.url());
    socket.close();
  });
  await context.route("**/*", async (route) => {
    const request = route.request(),
      url = new URL(request.url());
    if (url.origin !== origin) {
      blocked.push(url.href);
      return route.abort();
    }
    const pathname = url.pathname;
    if (pathname === "/assets/codeshell-studio-1.webp" || pathname === "/assets/beian.png")
      return route.fulfill({ path: path.join(repo, "packages/web/app/public", pathname) });

    calls.push({ path: pathname, method: request.method() });
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: js });
    if (pathname === "/fixture.css") return route.fulfill({ contentType: "text/css", body: css });
    if (["/", "/login", "/signup", "/app"].includes(pathname))
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script></html>',
      });
    if (pathname === "/api/v1/cloud-browser/capabilities")
      return json({
        version: 1,
        mode: "cloud-browser",
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId,
      });
    if (pathname === "/api/v1/account/status")
      return json({ registrationAllowed: true, githubEnabled: false, features });
    if (pathname === "/api/v1/account/register")
      return json({
        account,
        sessionId,
        accessToken: "A".repeat(43),
        refreshToken: "R".repeat(43),
        accessTokenExpiresAt: Date.now() + 600000,
      });
    if (pathname === "/api/v1/account/web/session") {
      if (state.accountOffline) return json({ error: "owned account unavailable" }, 503);
      if (request.method() === "POST") {
        assert.equal(request.headers().authorization, "Bearer " + "A".repeat(43));
        state.signedIn = true;
      }
      return json(session());
    }
    assert.equal(request.headers().authorization, undefined);
    if (pathname === "/api/v1/account/web/logout") {
      state.signedIn = false;
      return json({ ok: true });
    }
    if (pathname === "/api/v1/cloud-browser/logout") return json({ ok: true });
    if (pathname === "/api/v1/account/web/overview") return json(session().overview);
    if (pathname === "/api/v1/account/web/chat/model") {
      assert.equal(request.method(), "PUT");
      const body = request.postDataJSON();
      assert.equal(body.model, "fixture-model");
      assert.equal(body.provider, "deepseek");
      assert.equal(body.key, "sk-isolated-browser-fixture");
      state.chatModel = body.model;
      return json({ model: state.chatModel, provider: "deepseek" });
    }
    const isTask = pathname.startsWith("/api/v1/account/web/chat/tasks");
    const threads = isTask ? state.tasksById : state.dialogsById;
    if (pathname === "/api/v1/account/web/chat" || pathname === "/api/v1/account/web/chat/tasks")
      return json({
        model: state.chatModel,
        provider: state.chatModel ? "deepseek" : null,
        tasksAvailable: true,
        dialogs: [...threads].map(([id, turns]) => ({
          id,
          title: turns[0].prompt,
          turnCount: turns.length,
          model: "fixture-model",
          created: 1000,
          updated: Date.now() - 600000,
        })),
      });
    if (isTask || pathname.startsWith("/api/v1/account/web/chat/dialogs/")) {
      const id = pathname.split("/").at(-1);
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        assert.equal(state.chatModel, "fixture-model");
        assert.equal(body.key, undefined);
        const turns = threads.get(id) ?? [];
        turns.push({
          id: body.turnId,
          seq: turns.length + 1,
          prompt: body.text,
          reply: isTask ? "计算结果为 42。" : "这是一条普通云端回复。",
          ...(isTask ? { sandboxUsed: true } : {}),
        });
        threads.set(id, turns);
        return json({ turns });
      }
      return json({ turns: threads.get(id) ?? [] });
    }
    if (pathname === "/api/v1/account/web/cloud-tickets")
      return json({
        ticket: "T".repeat(43),
        expiresAt: Date.now() + 60000,
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId,
      });
    if (["/api/v1/cloud-browser/session", "/api/v1/cloud-browser/status"].includes(pathname))
      return json({
        authenticated: true,
        mode: "cloud-account",
        session: {
          id: sessionId,
          kind: "cloud-management",
          audience: origin,
          installationId,
          accountOrigin: origin,
          accountId: account.id,
          managementEpoch: installationId,
          expiresAt: Date.now() + 600000,
        },
      });
    if (pathname === "/api/v1/cloud-browser/environment") return json({});
    if (pathname === "/api/v1/projects") {
      if (request.method() === "POST") {
        assert.equal(state.projects.length, 0, "Startup retries must not create another project");
        state.projects.push({
          id: projectId,
          name: request.postDataJSON().name,
          status: "stopped",
          generation: 1,
          createdAt: Date.now(),
        });
        return json({ project: state.projects[0] });
      }
      return json({ runtime: "docker", available: true, projects: state.projects });
    }
    if (pathname === `/api/v1/projects/${projectId}/start`) {
      if (state.failStart) {
        state.failStart = false;
        return json({ error: "owned startup unavailable" }, 503);
      }
      state.projects[0].status = "running";
      return json({ project: state.projects[0] });
    }
    if (pathname === `/p/${projectId}/api/v1/sessions`) return json({ sessions: [] });
    if (pathname === `/p/${projectId}/api/v1/configuration`) return json(state.configuration);
    if (
      pathname === `/p/${projectId}/api/v1/configuration/connections` &&
      request.method() === "PUT"
    ) {
      const { apiKey, ...connection } = request.postDataJSON();
      assert.equal(apiKey, "owned-fixture-key");
      state.configuration.connections = [
        { ...connection, tag: "text", hasApiKey: true, needsKey: true, revision: "a".repeat(64) },
      ];
      return json(state.configuration);
    }
    if (
      pathname === `/p/${projectId}/api/v1/configuration/defaults` &&
      request.method() === "PUT"
    ) {
      state.configuration.defaults = { ...state.configuration.defaults, ...request.postDataJSON() };
      return json(state.configuration);
    }
    blocked.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", async (dialog) => {
    state.dialogs.push({ type: dialog.type(), message: dialog.message() });
    if (state.confirmLeave) await dialog.accept();
    else await dialog.dismiss();
  });
  return { page, calls, state };
}
async function shot(page, name) {
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
    "Page must fit the viewport",
  );
  const file = path.join(output, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  screenshots.push(file);
}
try {
  for (const [width, theme] of [
    [1440, "light"],
    [390, "dark"],
  ]) {
    const { page, calls, state } = await mount(width, theme);
    const prefix = `${width}-${theme}`;
    state.accountOffline = true;
    await page.goto(origin);
    await page.getByRole("heading", { name: /云端与桌面/ }).waitFor();
    assert.equal(await page.getByLabel("用户名", { exact: true }).count(), 0);
    assert.ok(
      !calls.some((call) => call.path.includes("cloud") || call.path.endsWith("/status")),
      "Homepage never probes Cloud or waits for Account",
    );
    await page.getByRole("link", { name: "使用邀请码注册" }).first().waitFor();
    const filing = page.getByRole("link", { name: "沪公网安备31011502408442号", exact: true });
    await filing.locator("img").evaluate((img) => img.decode());
    await shot(page, `${prefix}-00-home`);
    await page.screenshot({ path: path.join(output, `${prefix}-first-screen.png`) });
    assert.equal(
      await page.getByRole("link", { name: /桌面控制/ }).getAttribute("href"),
      "/app?target=choose",
    );
    const preview = page.getByRole("figure", { name: "网页工作台预览" });
    await preview.getByRole("button", { name: "云端对话" }).click();
    await preview.getByText("整理季度产品计划").waitFor();
    await preview.getByRole("button", { name: "桌面控制" }).click();
    await preview.getByText("检查订单导出权限").waitFor();
    const migration = page.locator("#mac-upgrade");
    await migration.locator("summary").click();
    await migration.getByText(/Apple 芯片选 arm64/).waitFor();
    assert.equal(
      await migration.getByRole("link", { name: "发布页" }).getAttribute("href"),
      "https://github.com/cjhyy/codeshell/releases",
    );
    await migration.locator("summary").click();
    await page.getByRole("button", { name: "产品与内容", exact: true }).click();
    await page
      .getByRole("heading", { name: "让讨论，有可以接着做的成果。", exact: true })
      .waitFor();
    state.accountOffline = false;
    await page
      .getByRole("navigation", { name: "官网导航" })
      .locator("..")
      .getByRole("link", { name: "登录", exact: true })
      .click();
    await page.getByRole("link", { name: "没有账号？创建账号" }).waitFor();
    // Sign-in offers the same system / light / dark choice as the workbench.
    const appearance = page.getByRole("group", { name: "外观", exact: true });
    assert.equal(
      await appearance
        .getByRole("button", { name: "跟随系统", exact: true })
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await page.evaluate(() => globalThis.document.documentElement.dataset.theme),
      undefined,
    );
    await shot(page, `${prefix}-01-login`);
    await page.getByRole("link", { name: "没有账号？创建账号" }).click();
    await page.getByLabel("用户名", { exact: true }).fill("fixture-user");
    await page.getByLabel("密码", { exact: true }).fill("test-only-password");
    const visibility = page.getByRole("button", { name: "显示密码" });
    await visibility.click();
    assert.equal(await page.getByLabel("密码", { exact: true }).getAttribute("type"), "text");
    await visibility.click();
    await shot(page, `${prefix}-02-register`);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await page.getByLabel("任务内容", { exact: true }).waitFor();
    const modelLabel = page.getByRole("button", { name: "连接模型", exact: true }).locator("span");
    assert.ok(
      await modelLabel.evaluate((node) => node.clientWidth >= node.scrollWidth),
      "the model connection label fits on one line",
    );
    await shot(page, `${prefix}-workspace-free`);
    const starter = page.getByRole("button", { name: "制定计划", exact: true });
    await starter.click();
    assert.match(await page.getByLabel("任务内容", { exact: true }).inputValue(), /每周计划/);
    assert.equal(state.dialogsById.size, 0);
    assert.equal(await starter.count(), 0);
    await page.getByLabel("任务内容", { exact: true }).fill("先问一个普通问题");
    assert.equal(new URL(page.url()).searchParams.has("target"), false);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByLabel("模型服务", { exact: true }).selectOption("deepseek");
    await page.getByLabel("模型名称", { exact: true }).fill("fixture-model");
    await page.getByLabel("API Key", { exact: true }).fill("sk-isolated-browser-fixture");
    await page
      .getByRole("dialog", { name: "连接模型服务" })
      .getByRole("button", { name: "保存模型", exact: true })
      .click();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    assert.ok(
      !calls.some(
        (call) => call.path.endsWith("/cloud-tickets") || call.path.startsWith("/api/v1/projects"),
      ),
    );
    const rail = page.getByRole("navigation", { name: "主要功能" });
    async function openFromRail(label) {
      if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
      await rail.getByRole("button", { name: label, exact: true }).click();
    }
    await page.getByLabel("任务内容", { exact: true }).fill("保留在聊天里的草稿");
    if (width > 760) {
      await page.keyboard.press("Control+f");
      const find = page.getByRole("search", { name: "在对话中查找" });
      await find.getByRole("textbox").fill("普通");
      await find.getByText("1 / 2").waitFor();
      await page.keyboard.press("Enter");
      await find.getByText("2 / 2").waitFor();
      await page.keyboard.press("Shift+Enter");
      await find.getByText("1 / 2").waitFor();
      await find.getByRole("textbox").fill(".*");
      await find.getByText("无匹配").waitFor();
      await page.keyboard.press("Escape");
      await find.waitFor({ state: "hidden" });
      const composer = page.getByLabel("任务内容", { exact: true });
      assert.equal(await composer.inputValue(), "保留在聊天里的草稿");
      assert.ok(await composer.evaluate((node) => node === node.ownerDocument.activeElement));
    }
    for (const label of ["文件", "Skills", "面板"]) {
      await openFromRail(label);
      await page.getByRole("heading", { name: label, exact: true }).waitFor();
      await page.getByRole("button", { name: "打开云端项目", exact: true }).waitFor();
    }
    await openFromRail("设置");
    await page.getByRole("dialog").getByLabel("昵称", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { name: "面板", exact: true }).waitFor();
    await openFromRail("历史对话");
    const savedHistory = page.getByRole("region", { name: "历史对话", exact: true });
    await savedHistory.getByRole("button", { name: "先问一个普通问题", exact: true }).click();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    const input = page.getByLabel("任务内容", { exact: true });
    assert.equal(await input.inputValue(), "保留在聊天里的草稿");
    await input.fill("");
    const projectRequests = calls.filter(
      ({ path }) =>
        path.endsWith("/cloud-tickets") ||
        path.startsWith("/api/v1/projects") ||
        path.startsWith("/p/"),
    );
    assert.deepEqual(
      projectRequests,
      [],
      "chat, saved history, settings and tool navigation require no running project",
    );
    await shot(page, `${prefix}-chat`);
    const originalChat = page.url();
    assert.ok(new URL(originalChat).searchParams.get("chat"));
    const modes = page.getByRole("navigation", { name: "工作模式" });
    await modes.getByRole("button", { name: "云端任务", exact: true }).click();
    await page.getByRole("heading", { name: "你想完成什么云端任务？" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("target"), "tasks");
    assert.equal(state.tasksById.size, 0);
    await shot(page, `${prefix}-tasks`);
    await page.getByLabel("任务内容", { exact: true }).fill("计算 6 × 7");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    const taskId = new URL(page.url()).searchParams.get("task");
    assert.ok(taskId && state.tasksById.has(taskId));
    assert.equal(await page.getByLabel("任务内容", { exact: true }).inputValue(), "");
    const originalTask = page.url();
    await modes.getByRole("button", { name: "聊天", exact: true }).click();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    assert.equal(page.url(), originalChat);
    await page.goBack();
    await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    assert.equal(page.url(), originalTask);
    await page.goForward();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    await modes.getByRole("button", { name: "云端任务", exact: true }).click();
    await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    const resumed = await page.context().newPage();
    try {
      await resumed.goto(page.url(), { waitUntil: "domcontentloaded" });
      await resumed.getByText("计算结果为 42。", { exact: true }).waitFor();
    } finally {
      await resumed.close();
    }
    assert.equal(
      calls.filter((c) => c.method === "POST" && c.path.includes("/chat/tasks/")).length,
      1,
    );
    assert.ok(
      !calls.some(
        (c) => c.path.endsWith("/cloud-tickets") || c.path.startsWith("/api/v1/projects"),
      ),
    );
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.getByRole("button", { name: "云端项目", exact: true }).click();
    await page.getByRole("heading", { name: "云端项目", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("target"), "projects");
    await page.getByLabel("工作区名称", { exact: true }).fill("我的第一个工作区");
    await shot(page, `${prefix}-03-project`);
    await page.getByRole("button", { name: "创建并打开", exact: true }).click();
    await page.getByText(/工作区已创建，启动尚未完成/).waitFor();
    await page.getByRole("button", { name: "启动并打开", exact: true }).click();
    await page.getByRole("heading", { name: "连接模型，开始对话" }).waitFor();
    await shot(page, `${prefix}-04-model`);
    await page.getByLabel("任务内容", { exact: true }).fill("帮我整理一个学习计划");
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.locator(".website-account-menu > summary:visible").click();
    await page.getByRole("button", { name: "返回官网", exact: true }).click();
    assert.equal(new URL(page.url()).pathname, "/app");
    await page.getByRole("button", { name: "退出登录", exact: true }).click();
    assert.equal(calls.filter((call) => call.path.endsWith("/logout")).length, 0);
    assert.equal(
      await page.getByLabel("任务内容", { exact: true }).inputValue(),
      "帮我整理一个学习计划",
    );
    await page.getByRole("button", { name: "账号设置", exact: true }).click();
    await page.getByRole("heading", { name: "账号资料", exact: true }).waitFor();
    await page.getByRole("dialog", { name: "账号设置" }).waitFor();
    await shot(page, `${prefix}-account-dialog`);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "账号设置" }).waitFor({ state: "detached" });
    assert.equal(
      await page.getByLabel("任务内容", { exact: true }).inputValue(),
      "帮我整理一个学习计划",
    );
    await page.getByRole("button", { name: "配置第一个模型" }).click();
    await page.getByRole("button", { name: "添加连接", exact: true }).click();
    await page.getByLabel("连接名称", { exact: true }).fill("owned-model");
    await page.getByLabel("模型名称", { exact: true }).fill("fixture-model");
    await page.getByLabel("API Key", { exact: true }).fill("owned-fixture-key");
    await page.getByRole("button", { name: "保存连接", exact: true }).click();
    await page.getByRole("button", { name: "默认对话模型", exact: true }).click();
    await page.getByRole("option", { name: "fixture-model · owned-model", exact: true }).click();
    await page.getByRole("button", { name: "保存默认模型", exact: true }).click();
    await page.getByText("设置已保存，下次运行任务时生效。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    assert.equal(
      await page.getByLabel("任务内容", { exact: true }).inputValue(),
      "帮我整理一个学习计划",
    );
    await page.getByRole("heading", { name: "今天想完成什么？" }).waitFor();
    assert.equal(await page.locator(".website-model-setup").count(), 0);
    await shot(page, `${prefix}-05-ready`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("这是隔离测试的回复。", { exact: true }).waitFor();
    const delivered = await page.evaluate(() => ({
      runs: globalThis.fixtureRuns,
      receipts: globalThis.fixtureReceipts,
      unexpected: globalThis.fixtureUnexpected,
    }));
    assert.equal(delivered.runs.length, 1, "The user input is submitted exactly once");
    assert.equal(delivered.runs[0].input.task, "帮我整理一个学习计划");
    assert.deepEqual(delivered.unexpected, []);
    await page.waitForFunction(() => globalThis.fixtureReceipts.length > 0);
    assert.ok(
      (await page.evaluate(() => globalThis.fixtureReceipts)).every(
        (id) => id === delivered.runs[0].inputId,
      ),
    );
    assert.equal(await page.evaluate(() => globalThis.fixtureRuns.length), 1);
    // A run-status reading Web asks the Hub only about the Session it shows.
    const runStatus = await page.evaluate(() => ({
      supported: globalThis.hubRunStatusClient,
      calls: globalThis.fixtureRunStatus,
    }));
    if (runStatus.supported) {
      assert.ok(
        runStatus.calls.length > 0,
        "the selected Session's run state is read from the Hub",
      );
      assert.ok(
        runStatus.calls.every((ids) => ids.length === 1 && ids[0] === delivered.runs[0].sessionId),
        JSON.stringify(runStatus.calls),
      );
    } else assert.deepEqual(runStatus.calls, []);
    assert.deepEqual(await page.evaluate(() => globalThis.fixtureUnexpected), []);
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.getByLabel("打开账号菜单", { exact: true }).click();
    await page.getByRole("button", { name: "返回官网", exact: true }).click();
    await page.getByRole("heading", { name: /云端与桌面/ }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    const homepageCalls = calls.length;
    await page
      .getByRole("navigation", { name: "官网导航" })
      .locator("..")
      .getByRole("link", { name: "进入聊天", exact: true })
      .waitFor();
    assert.ok(
      !calls
        .slice(homepageCalls)
        .some((call) => call.path.includes("cloud") || call.path.endsWith("/projects")),
    );
    await page
      .getByRole("navigation", { name: "官网导航" })
      .locator("..")
      .getByRole("link", { name: "进入聊天", exact: true })
      .click();
    await page.getByLabel("任务内容", { exact: true }).waitFor();
    const recent = page.locator(".cloud-recent").getByRole("button", { name: /先问一个普通问题/ });
    await recent.waitFor();
    await shot(page, `${prefix}-recent`);
    await recent.click();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.getByRole("button", { name: "云端项目", exact: true }).click();
    await page.getByLabel("任务内容", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/app");
    assert.equal(
      await page.locator(".website-model-setup").count(),
      0,
      "Returning user bypasses setup",
    );
    assert.equal(
      calls.filter((call) => call.path === "/api/v1/projects" && call.method === "POST").length,
      1,
    );
    assert.equal(await page.evaluate(() => globalThis.sessionStorage.length), 0);
    await page.getByLabel("任务内容", { exact: true }).fill("只在确认后丢弃的草稿");
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.locator(".website-account-menu > summary:visible").click();
    state.confirmLeave = true;
    await page.getByRole("button", { name: "退出登录", exact: true }).click();
    await page.getByRole("heading", { name: "继续你的工作", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/login");
    assert.equal(calls.filter((call) => call.path === "/api/v1/account/web/logout").length, 1);
    assert.equal(calls.filter((call) => call.path === "/api/v1/cloud-browser/logout").length, 1);
    assert.deepEqual(
      state.dialogs.map((dialog) => dialog.type),
      ["beforeunload", "confirm", "confirm"],
    );
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log(
    JSON.stringify(
      {
        results: [
          "register → ordinary chat → lazy cloud task → restore task history without project startup → cloud project → first task → startup retry → model connection → default → retained draft → owned reply → returning user",
          "desktop light and mobile dark fit the viewport",
        ],
        errors,
        blocked,
        screenshots,
      },
      null,
      2,
    ),
  );
} finally {
  await context?.close();
  await browser.close();
}
