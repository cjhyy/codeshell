/** Real website / project / workbench UI, with owned Account, runtime and model responses.
 * No production accounts, providers or credentials. Use run-isolated-node-smoke.mjs.
 */
import { workspaceToolSnapshot, exerciseWorkspaceTools } from "./fixtures/workspace-tools.mjs";
import { websiteArtwork } from "./fixtures/website-artwork.mjs";
import assert from "node:assert/strict";
import { browserDeviceResponse } from "./fixtures/browser-device.mjs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Published `cloud.chat` parameters; the website opens account chat only when they are offered.
const chatParams = {
  streaming: true,
  stop: true,
  attachments: {
    maxFiles: 4,
    maxBytes: 512 * 1024,
    maxTextBytes: 48 * 1024,
    textTypes: ["text/plain", "text/markdown"],
    imageTypes: ["image/png", "image/jpeg"],
    imageProviders: ["openai", "openrouter"],
  },
};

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
      // As main.tsx: apply the stored appearance before the first render.
      import {initWebsiteTheme} from './website-theme.js';initWebsiteTheme(new URL(window.location.href));
      import {ProtocolClient} from './protocol.js';
      // Whether this Web build reads authoritative run-status snapshots from the Hub.
      window.hubRunStatusClient=typeof ProtocolClient.prototype.sessionRunStatus==='function';
      window.fixtureRuns=[];window.fixtureReceipts=[];window.fixtureUnexpected=[];window.fixtureRunStatus=[];
      import {HubV3Fixture} from './hub-v3.fixture.ts';
      const hub=new HubV3Fixture();
      if(new URL(window.location.href).searchParams.has("project"))
        hub.session("project-meeting",[{user:"项目计划",answer:"本周先做原型。"}],{title:"项目计划",lastActivityAt:Date.now()});
      const {hostId,projectId}=hub,accepted=new Map();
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
          if(m.method==='serve/approval.snapshot')result={approvals:[],leases:[]};
          else if(m.method==='session-v2/sessions/submitInput'&&p.hostId===hostId&&p.projectId===projectId&&p.channel==='work'&&typeof p.input?.task==='string'){
            window.fixtureRuns.push(p);accepted.set(p.sessionId,key(p));result={receipt:{...key(p),status:'unknown'}};
            hub.session(p.sessionId,[{clientMessageId:p.inputId,user:p.input.task,answer:"这是隔离测试的回复。"}]);
            events=[status(p.sessionId,true),status(p.sessionId,false)];}
          else if(m.method==='serve/sessionRunStatus'&&Array.isArray(p.sessionIds)&&p.sessionIds.length>=1&&p.sessionIds.length<=64&&p.sessionIds.every(id=>typeof id==='string'&&statusId.test(id))){
            window.fixtureRunStatus.push([...p.sessionIds]);
            result={revision,sessions:[...new Set(p.sessionIds)].map(sessionId=>({sessionId,running:running.has(sessionId)}))};}
          else if(m.method==='session-v2/sessions/getInputReceipt'&&JSON.stringify(accepted.get(p.sessionId))===JSON.stringify(key(p))){
            window.fixtureReceipts.push(p.inputId);result={...key(p),status:'accepted',turnId:'fixture-turn'};}
          else if(m.method==='initialize'||m.method.startsWith("session-v2/"))result=hub.respond(m).result;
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
  "cloud.chat": { version: 1, enabled: true, params: chatParams },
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
    hasTouch: width < 760,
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
    modelDefaults: {
      openai: "gpt-5.4-mini",
      deepseek: "deepseek-flash",
      openrouter: "openai/gpt-5.4-mini",
    },
    chatModel: null,
    chatProvider: null,
    chatPosts: [],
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
    const artwork = websiteArtwork(request);
    if (artwork) return route.fulfill({ path: artwork });
    const pathname = url.pathname;

    calls.push({ path: pathname, method: request.method() });
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: js });
    if (pathname === "/fixture.css") return route.fulfill({ contentType: "text/css", body: css });
    if (["/", "/login", "/signup", "/app"].includes(pathname))
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafbff"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#171821"><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script></html>',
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
      return json({
        registrationAllowed: true,
        invitationRequired: width < 760,
        githubEnabled: false,
        features,
      });
    if (pathname === "/api/v1/account/register")
      return json({
        account,
        sessionId,
        accessToken: "A".repeat(43),
        refreshToken: "R".repeat(43),
        accessTokenExpiresAt: Date.now() + 600000,
      });
    if (pathname === "/api/v1/account/web/device") return json(browserDeviceResponse(request));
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
      if (request.method() === "DELETE") {
        state.chatProvider = state.chatModel = null;
        return json({ ok: true });
      }
      assert.equal(request.method(), "PUT");
      const body = request.postDataJSON();
      if (body.expectedModel) {
        assert.deepEqual(Object.keys(body).sort(), ["expectedModel", "model", "provider"]);
        assert.equal(body.provider, state.chatProvider);
        assert.equal(body.expectedModel, state.chatModel);
      } else {
        assert.equal(body.key, "sk-isolated-browser-fixture");
        if (!state.chatModel && body.provider === "deepseek" && state.modelDefaults)
          assert.deepEqual(Object.keys(body).sort(), ["key", "provider"]);
      }
      const requestedModel = body.model ?? state.modelDefaults?.[body.provider];
      assert.ok(
        {
          deepseek: ["deepseek-flash", "deepseek-v4-pro"],
          openai: ["gpt-5.4-mini"],
          openrouter: ["provider/fixture-model:custom"],
        }[body.provider].includes(requestedModel),
      );
      if (state.rejectModel) return json({ error: "chat_model_required" }, 400);
      state.chatModel = requestedModel;
      state.chatProvider = body.provider;
      return json({ model: state.chatModel, provider: state.chatProvider });
    }
    const isTask = pathname.startsWith("/api/v1/account/web/chat/tasks");
    const threads = isTask ? state.tasksById : state.dialogsById;
    if (pathname === "/api/v1/account/web/chat" || pathname === "/api/v1/account/web/chat/tasks")
      return json({
        model: state.chatModel,
        modelDefaults: state.modelDefaults,
        provider: state.chatModel ? state.chatProvider : null,
        tasksAvailable: true,
        inlineCalculation: !isTask,
        taskDialogs: [...state.tasksById].map(([id, turns]) => ({
          id,
          title: turns[0].prompt,
          turnCount: turns.length,
          model: state.chatModel,
          created: 1000,
          updated: 1000,
        })),
        dialogs: [...threads].map(([id, turns]) => ({
          id,
          title: turns[0].prompt,
          turnCount: turns.length,
          model: state.chatModel,
          created: 1000,
          updated: Date.now() - 600000,
        })),
      });
    if (isTask || pathname.startsWith("/api/v1/account/web/chat/dialogs/")) {
      const id = pathname.split("/").at(-1);
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        assert.ok(state.chatModel);
        assert.equal(body.key, undefined);
        state.chatPosts.push({ provider: state.chatProvider, body });
        const turns = threads.get(id) ?? [];
        const attachments = body.attachments?.map(({ name, mime, content }) => ({
          name,
          mime,
          size: Buffer.from(content, "base64").length,
        }));
        turns.push({
          id: body.turnId,
          seq: turns.length + 1,
          prompt: body.text,
          reply:
            isTask || body.calculation
              ? "计算结果为 42。"
              : attachments
                ? "已查看图片。\n\n```text\n" + "sample ".repeat(42) + "check_last_column\n```"
                : "这是一条普通云端回复。",
          ...(isTask || body.calculation ? { sandboxUsed: true } : {}),
          ...(attachments ? { attachments } : {}),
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
    if (pathname.startsWith("/p/" + projectId + "/") && request.method() === "GET") {
      const tool = workspaceToolSnapshot(pathname.slice(("/p/" + projectId).length), "/owned");
      if (tool) return json(tool);
    }
    if (pathname === `/p/${projectId}/api/v1/sessions`) return json({ sessions: [] });
    if (state.projects.some((item) => pathname === `/p/${item.id}/api/v1/configuration`))
      return json(state.configuration);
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
/** Actual rendered homepage colours: page background, text, controls and the example area. */
async function homeTheme(page) {
  await page.evaluate(() =>
    Promise.all(globalThis.document.getAnimations().map((animation) => animation.finished)),
  );
  return page.evaluate(() => {
    const doc = globalThis.document;
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const rgba = (value) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    const luminance = ({ r, g, b }) => {
      const channel = (v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const backdrop = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const color = rgba(globalThis.getComputedStyle(current).backgroundColor);
        if (color.a > 0.95) return color;
      }
      return rgba(globalThis.getComputedStyle(doc.documentElement).backgroundColor);
    };
    const contrast = (node) => {
      const fg = luminance(rgba(globalThis.getComputedStyle(node).color));
      const bg = luminance(backdrop(node));
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    };
    const visible = (selector) =>
      [...doc.querySelectorAll(selector)].filter((node) => node.getClientRects().length > 0);
    const sample = {
      title: visible("#public-title"),
      lead: visible(".public-lead"),
      eyebrow: visible(".public-eyebrow"),
      muted: visible(".public-surfaces p, .public-footer p"),
      buttons: visible(".public-actions a, .public-nav-action"),
      themeToggle: visible(".theme-toggle button"),
      demo: visible(".public-demo-question, .public-demo-workspace-name"),
    };
    const site = doc.querySelector(".public-site");
    return {
      attribute: doc.documentElement.dataset.theme ?? null,
      pageLuminance: luminance(backdrop(site)),
      overflow: doc.documentElement.scrollWidth - globalThis.innerWidth,
      pressed: visible('.theme-toggle button[aria-pressed="true"]').map((node) =>
        node.getAttribute("aria-label"),
      ),
      minimum: Object.fromEntries(
        Object.entries(sample).map(([name, nodes]) => [
          name,
          nodes.length ? Math.min(...nodes.map(contrast)) : null,
        ]),
      ),
    };
  });
}
async function assertHomeTheme(page, expected, label) {
  const report = await homeTheme(page);
  const dark = report.pageLuminance < 0.1;
  assert.equal(dark ? "dark" : "light", expected, `${label}: rendered page background`);
  assert.ok(report.overflow <= 0, `${label}: horizontal overflow ${report.overflow}`);
  for (const [name, ratio] of Object.entries(report.minimum)) {
    assert.ok(ratio !== null, `${label}: ${name} is visible`);
    // Text needs 4.5:1; buttons and the theme switch icons need at least 3:1.
    const floor = name === "buttons" || name === "themeToggle" ? 3 : 4.5;
    assert.ok(ratio >= floor, `${label}: ${name} contrast ${ratio.toFixed(2)} < ${floor}`);
  }
  return report;
}
const themeReports = [];
async function checkBrowserColor(page, selector) {
  const colors = await page.locator(selector).evaluate((element) => {
    const meta = [...element.ownerDocument.querySelectorAll('meta[name="theme-color"]')].find(
      (tag) => globalThis.matchMedia(tag.media).matches,
    );
    const probe = element.ownerDocument.createElement("div");
    probe.style.backgroundColor = meta.content;
    element.append(probe);
    const chrome = globalThis.getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { chrome, surface: globalThis.getComputedStyle(element).backgroundColor };
  });
  assert.equal(colors.chrome, colors.surface, "Browser tint matches the top edge of " + selector);
}

async function checkHomeAppearance(page, width, system, prefix) {
  const opposite = system === "dark" ? "light" : "dark";
  const names = { system: "跟随系统", light: "浅色", dark: "深色" };
  const choose = (value) =>
    page
      .locator(".theme-toggle:visible")
      .first()
      .getByRole("button", { name: names[value] })
      .click();
  const record = async (expected, step) => {
    const report = await assertHomeTheme(page, expected, `${width} ${step}`);
    await checkBrowserColor(page, ".public-hero");
    const illustration = await page
      .locator(".public-hero .site-scenery img")
      .evaluate(async (img) => {
        await img.decode();
        return img.currentSrc;
      });
    assert.equal(
      illustration,
      origin + "/assets/ridge-" + (expected === "dark" ? "night" : "day") + ".webp",
    );
    themeReports.push({ width, system, step, ...report });
    return report;
  };
  assert.equal((await record(system, "system")).attribute, null);
  if (width === 390) {
    const artwork = page.locator(".public-hero .site-scenery");
    const action = page.locator(".public-actions a.primary");
    const before = await action.boundingBox();
    await page.route(
      origin + "/assets/ridge-night.webp",
      (route) => route.fulfill({ status: 404, body: "" }),
      { times: 1 },
    );
    await page.reload();
    await artwork.locator("svg").waitFor();
    assert.equal(
      await artwork
        .locator("img")
        .evaluate(
          (img) =>
            img.complete && !img.naturalWidth && globalThis.getComputedStyle(img).opacity === "0",
        ),
      true,
    );
    assert.deepEqual(await action.boundingBox(), before);
  }
  await choose(opposite);
  assert.deepEqual((await record(opposite, "manual opposite")).pressed, [names[opposite]]);
  await page.locator('.public-hero .site-scenery[data-ready="true"]').waitFor();
  assert.equal(await page.locator(".public-hero .site-scenery svg").count(), 0);
  await shot(page, `${prefix}-home-manual-${opposite}`);
  await page.reload();
  await page.getByRole("heading", { name: /云端与桌面/ }).waitFor();
  assert.equal((await record(opposite, "manual after reload")).attribute, opposite);
  // A manual choice ignores later system changes.
  await page.emulateMedia({ colorScheme: opposite });
  await record(opposite, "manual, system switched");
  await page.emulateMedia({ colorScheme: system });
  await record(opposite, "manual, system restored");
  // Following the system again tracks each system change without a reload.
  await choose("system");
  assert.equal((await record(system, "follow system")).attribute, null);
  await page.emulateMedia({ colorScheme: opposite });
  await record(opposite, "follow, system switched");
  await shot(page, `${prefix}-home-follow-${opposite}`);
  await page.emulateMedia({ colorScheme: system });
  await record(system, "follow, system restored");
  await page.reload();
  await page.getByRole("heading", { name: /云端与桌面/ }).waitFor();
  await record(system, "follow after reload");
  // A browser can block persistence without blocking the current appearance choice.
  await page.evaluate(() => {
    const storage = globalThis.Storage.prototype;
    const original = storage.setItem;
    storage.setItem = function (key, value) {
      if (key === "codeshell.web.theme") throw new Error("Storage denied by fixture");
      return original.call(this, key, value);
    };
  });
  await choose(opposite);
  assert.deepEqual((await record(opposite, "storage denied")).pressed, [names[opposite]]);
  await page.reload();
  await page.getByRole("heading", { name: /云端与桌面/ }).waitFor();
  await record(system, "reload after storage denied");
}
async function checkFieldError(field) {
  await field.evaluate((node) => {
    const doc = node.ownerDocument;
    const message = doc.getElementById(node.getAttribute("aria-describedby"));
    if (
      doc.activeElement !== node ||
      node.getAttribute("aria-invalid") !== "true" ||
      message?.getAttribute("role") !== "alert" ||
      !message.textContent.trim() ||
      node.getBoundingClientRect().top < 0 ||
      message.getBoundingClientRect().bottom > doc.defaultView.innerHeight
    )
      throw new Error("The invalid field and its explanation must be visible together");
  });
}

async function checkComposerLayout(page) {
  const composer = page.locator(".composer");
  const label = composer.getByRole("button", { name: "连接模型", exact: true }).locator("span");
  assert.ok(
    await label.evaluate((node) => {
      const range = node.ownerDocument.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length === 1 && node.clientWidth >= node.scrollWidth;
    }),
    "Model connection label stays on one line",
  );
  const model = await composer.locator(".cloud-model-button").boundingBox();
  const attach = await composer.locator(".attach-button").first().boundingBox();
  const send = await composer.getByRole("button", { name: "发送", exact: true }).boundingBox();
  const viewport = page.viewportSize();
  for (const control of [model, attach, send]) {
    assert.ok(
      control.x >= 0 && control.x + control.width <= viewport.width,
      "Control fits the width",
    );
    assert.ok(
      control.y >= 0 && control.y + control.height <= viewport.height,
      "Control is visible",
    );
    assert.ok(
      Math.abs(control.y + control.height / 2 - send.y - send.height / 2) < 2,
      "Actions share one row",
    );
  }
  assert.ok(model.x + model.width <= attach.x && attach.x + attach.width <= send.x);
}

// An overlay keyboard reduces the visual viewport while leaving the layout
// viewport and CSS media queries unchanged.
async function checkKeyboardOverlay(input) {
  const draft = "未发送的多行草稿。\n".repeat(18) + "最后一行";
  await input.fill(draft);
  const result = await input.evaluate((field) => {
    const win = field.ownerDocument.defaultView;
    const visual = win.visualViewport;
    const shell = field.closest(".shell");
    const send = shell.querySelector(".composer-submit");
    const initial = shell.getBoundingClientRect().height;
    const resize = (height, offsetTop, scale) => {
      for (const [key, value] of Object.entries({ height, offsetTop, scale })) {
        Object.defineProperty(visual, key, { value, configurable: true });
      }
      visual.dispatchEvent(new win.Event("resize"));
    };
    try {
      const pastedEnd = field.scrollHeight - field.clientHeight - field.scrollTop < 2;
      resize(260, 80, 1);
      const switchModel = shell.querySelector(".cloud-recommendation button");
      const visible =
        (!switchModel || switchModel.getBoundingClientRect().top >= 80) &&
        field.getBoundingClientRect().top >= 80 &&
        send.getBoundingClientRect().bottom <= 340;
      const endVisible = field.scrollHeight - field.clientHeight - field.scrollTop < 2;
      field.scrollTop = 35;
      resize(300, 60, 1);
      const keptScroll = field.scrollTop === 35;
      resize(260, 80, 1.5);
      const zoom = shell.getBoundingClientRect().height === initial;
      resize(260, 80, 1);
      return { pastedEnd, visible, endVisible, keptScroll, zoom };
    } finally {
      for (const key of ["height", "offsetTop", "scale"]) delete visual[key];
      visual.dispatchEvent(new win.Event("resize"));
    }
  });
  assert.deepEqual(result, {
    pastedEnd: true,
    visible: true,
    endVisible: true,
    keptScroll: true,
    zoom: true,
  });
  assert.equal(await input.inputValue(), draft);
  assert.ok(
    await input.evaluate(
      (el) => el.closest(".shell").clientHeight === el.ownerDocument.defaultView.innerHeight,
    ),
  );
  await input.fill("");
}

// A saved key stays on the service, even when changing an old custom model.
async function checkSavedDeepSeek(width) {
  const { page, state, calls } = await mount(width, width === 390 ? "dark" : "light");
  state.signedIn = true;
  state.chatProvider = "deepseek";
  state.chatModel = "custom-name";
  await page.goto(origin + "/app");
  if (width === 320) await page.setViewportSize({ width, height: 568 });
  const input = page.getByLabel("任务内容", { exact: true });
  const model = page.locator(".cloud-model-button");
  const suggestion = page.getByRole("button", { name: "改用 DeepSeek Flash", exact: true });
  await suggestion.waitFor();
  if (width < 400) await checkKeyboardOverlay(input);
  assert.equal(await model.innerText(), "custom-name");
  assert.equal(
    calls.some(({ path }) => path.endsWith("/chat/model")),
    false,
  );
  await input.fill("帮我整理今天的笔记");
  await shot(page, `${width}-saved-deepseek`);
  await model.click();
  const settings = page.getByRole("dialog", { name: "连接模型服务" });
  assert.ok(await settings.getByRole("radio", { name: "DeepSeek" }).isChecked());
  assert.equal(await settings.locator("input[type=password], input[name=model]").count(), 0);
  assert.equal(await settings.getByRole("combobox").inputValue(), "custom-name");
  await shot(page, `${width}-saved-deepseek-settings`);
  if (width === 1440) {
    await settings.getByRole("button", { name: "改用 DeepSeek Flash" }).click();
  } else {
    await settings.getByRole("button", { name: "取消" }).click();
    await settings.waitFor({ state: "detached" });
    if (width === 390) {
      state.rejectModel = true;
      await suggestion.click();
      await page.getByRole("alert").waitFor();
      assert.equal(await input.inputValue(), "帮我整理今天的笔记");
      assert.equal(state.chatModel, "custom-name");
      state.rejectModel = false;
    }
    await suggestion.click();
  }
  await model.getByText("DeepSeek Flash", { exact: true }).waitFor();
  assert.equal(state.chatProvider, "deepseek");
  assert.equal(state.chatModel, "deepseek-flash");
  assert.equal(await suggestion.count(), 0);
  assert.equal(await input.inputValue(), "帮我整理今天的笔记");
  assert.equal(state.chatPosts.length, 0);
  assert.equal(
    calls.filter(({ path }) => path.endsWith("/chat/model")).length,
    width === 390 ? 2 : 1,
  );
  await shot(page, `${width}-deepseek-ready`);
  await input.fill("");
  await page.reload();
  await model.getByText("DeepSeek Flash", { exact: true }).waitFor();
  assert.equal(await suggestion.count(), 0);
  await model.click();
  assert.ok(await settings.getByRole("radio", { name: "DeepSeek" }).isChecked());
  assert.equal(await settings.locator("input[type=password]").count(), 0);
  await settings.getByRole("radio", { name: "OpenAI" }).check();
  assert.equal(await settings.locator("input[type=password]").inputValue(), "");
  assert.equal(await suggestion.count(), 0);
  assert.equal(state.chatPosts.length, 0);
}

function inheritDeepSeek(state) {
  state.chatProvider = "deepseek";
  state.chatModel = "deepseek-flash";
  state.configuration.defaults.text = "codeshell-account";
  state.configuration.connections = [
    {
      id: "codeshell-account",
      accountModel: true,
      catalogId: "custom",
      model: "codeshell-account",
      tag: "text",
      baseUrl: origin + "/p/" + state.projects[0].id + "/api/v1/account-model",
      hasApiKey: true,
      needsKey: true,
    },
  ];
}

async function checkSharedHistory(width) {
  const { page, state, calls } = await mount(width, width === 390 ? "dark" : "light");
  state.signedIn = true;
  state.projects.push({
    id: projectId,
    name: "学习笔记",
    status: "running",
    generation: 1,
    createdAt: Date.now(),
  });
  const second = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  state.projects.push({ ...state.projects[0], id: second, name: "另一个工作区" });
  inheritDeepSeek(state);
  const dialogId = "3ab10c58-14a3-4000-a3d5-000000000000";
  state.dialogsById.set(dialogId, [
    { id: "turn-1", seq: 1, prompt: "整理阅读清单", reply: "清单已准备好。" },
  ]);
  const showRail = async () => {
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  };
  await page.goto(origin + "/app?target=projects&project=" + projectId);
  const model = page.locator(".cloud-model-button:visible");
  await model.getByText("DeepSeek Flash").waitFor();
  assert.equal(await page.locator(".website-model-setup").count(), 0);
  assert.ok(await model.locator("span").evaluate((node) => node.clientWidth >= node.scrollWidth));
  await shot(page, width + "-shared-project");
  const toolDraft = page.getByLabel("任务内容", { exact: true });
  await toolDraft.fill("稍后继续编辑");
  await showRail();
  await exerciseWorkspaceTools(page, width, (label) => shot(page, width + "-project-" + label));
  assert.equal(await toolDraft.inputValue(), "稍后继续编辑");
  await toolDraft.fill("");
  await model.click();
  const dialog = page.getByRole("dialog", { name: "连接模型服务" });
  await dialog.getByText("已保存 API Key").waitFor();
  await dialog.getByRole("combobox").selectOption("deepseek-v4-pro");
  await dialog.getByRole("button", { name: "保存模型", exact: true }).click();
  await model.getByText("DeepSeek V4 Pro").waitFor();
  await showRail();
  const related = page.locator(".related-conversation:visible");
  await related.filter({ hasText: "整理阅读清单" }).waitFor();
  await shot(page, width + "-shared-history");
  await page
    .locator(".rail:visible")
    .getByRole("button", { name: "历史对话", exact: true })
    .click();
  const history = page.locator(".cloud-history:visible");
  await history.getByText("整理阅读清单", { exact: true }).waitFor();
  await history.getByText("项目计划", { exact: true }).waitFor();
  await shot(page, width + "-all-conversations");
  await history.getByText("整理阅读清单", { exact: true }).click();
  await page.getByText("清单已准备好。", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("chat"), dialogId);
  await model.getByText("DeepSeek V4 Pro").waitFor();
  const input = page.getByLabel("任务内容", { exact: true });
  await input.fill("云端草稿");
  await showRail();
  await related.filter({ hasText: "项目计划" }).waitFor();
  await page
    .locator(".rail:visible")
    .getByRole("button", { name: "历史对话", exact: true })
    .click();
  await history.getByText("项目计划", { exact: true }).click();
  await page.getByText("本周先做原型。", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("session"), "project-meeting");
  assert.equal(new URL(page.url()).searchParams.get("project"), projectId);
  assert.equal(await input.inputValue(), "");
  await showRail();
  await page
    .locator(".rail:visible")
    .getByRole("button", { name: "学习笔记", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "项目", exact: true })
    .getByRole("button", { name: /另一个工作区.*运行中/ })
    .click();
  await page
    .locator(".workbench-topbar:visible")
    .getByText("另一个工作区", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("project"), second);
  await showRail();
  await related.filter({ hasText: "学习笔记" }).click();
  await page.getByText("本周先做原型。", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("project"), projectId);
  await showRail();
  await related.filter({ hasText: "整理阅读清单" }).click();
  await page.getByText("清单已准备好。", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "云端草稿");
  assert.equal(await page.evaluate(() => globalThis.fixtureRuns.length), 0);
  assert.equal(state.chatPosts.length, 0);
  assert.equal(calls.filter((call) => call.path.endsWith("/chat/model")).length, 1);
  assert.ok(!calls.some((call) => call.path.includes("/configuration") && call.method !== "GET"));
  // With no saved model the same dialog opens on send. Dismissing it must
  // leave the draft intact and send nothing to the project runtime.
  await input.fill("");
  state.chatProvider = null;
  state.chatModel = null;
  await page.goto(origin + "/app?target=projects&project=" + projectId);
  await model.getByText("连接模型", { exact: true }).waitFor();
  await input.fill("等我连接后再发送");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await dialog.getByRole("button", { name: "取消" }).click();
  assert.equal(await input.inputValue(), "等我连接后再发送");
  assert.equal(await page.evaluate(() => globalThis.fixtureRuns.length), 0);
  assert.equal(await page.locator(".website-model-setup").count(), 0);
}

// Filtering after a touch scroll must reveal the result that Enter will open.
async function checkMobileSearch() {
  const { page, state } = await mount(390, "light");
  state.signedIn = true;
  for (let i = 0; i < 60; i++) {
    const id = `3ab10c58-14a3-4000-a3d5-${String(i).padStart(12, "0")}`;
    state.dialogsById.set(id, [
      { id: "turn-1", seq: 1, prompt: `评审 ${i} · ${"移动端测试".repeat(15)}`, reply: "已完成" },
    ]);
  }
  await page.goto(origin + "/app");
  await page.locator(".cloud-recent .home-row").first().waitFor();
  await page.getByRole("button", { name: "展开侧栏", exact: true }).tap();
  await page.getByRole("button", { name: "搜索对话", exact: true }).tap();
  const picker = page.getByRole("dialog", { name: "搜索对话", exact: true });
  const list = picker.getByRole("listbox");
  const end = await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  assert.ok(end > 0);
  const field = picker.getByRole("combobox");
  await field.fill("评审");
  await page.waitForFunction(() => {
    const list = globalThis.document.querySelector(".command-dialog [role=listbox]");
    const row = list.querySelector('[aria-selected="true"]');
    const bounds = row.getBoundingClientRect();
    const label = row.querySelector("span").getBoundingClientRect();
    return list.scrollTop === 0 && bounds.top <= label.top && bounds.bottom >= label.bottom;
  });
  // All fixture IDs also contain "58", and row 58 is outside the initial cap.
  await field.fill("评审 58");
  const selected = await picker.getByRole("option", { selected: true }).innerText();
  assert.match(selected, /^评审 58/);
  assert.equal(await picker.getByRole("option").count(), 1);
  await field.press("Enter");
  await page.getByRole("heading", { name: selected, exact: true }).waitFor();
  assert.equal(state.chatPosts.length, 0);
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
  for (const width of [390, 1440]) await checkSharedHistory(width);
  for (const width of [320, 390, 1440]) await checkSavedDeepSeek(width);
  for (const [width, theme] of [
    [1440, "light"],
    [390, "dark"],
  ]) {
    const { page, calls, state } = await mount(width, theme);
    // Exercise the entire mobile flow without the newer signal combiner.
    if (width === 390) {
      await page.addInitScript(() => {
        Object.defineProperty(globalThis.AbortSignal, "any", {
          configurable: true,
          value: undefined,
        });
      });
    }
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
    await checkHomeAppearance(page, width, theme, prefix);
    await filing.locator("img").evaluate((img) => img.decode());
    await page.screenshot({ path: path.join(output, `${prefix}-first-screen.png`) });
    assert.equal(
      await page.getByRole("link", { name: /连接电脑 继续电脑上的会话/ }).getAttribute("href"),
      "/app?target=choose",
    );
    if (width < 760) {
      const menu = page.getByRole("button", { name: "展开导航" });
      const examples = page.getByRole("link", { name: "工作区示例", exact: true });
      await menu.click();
      await examples.focus();
      await page.keyboard.press("Escape");
      assert.ok(await menu.evaluate((node) => node.ownerDocument.activeElement === node));
      // Dismissing the menu over the primary CTA must not open the workspace.
      const action = await page.locator(".public-actions a.primary").boundingBox();
      await menu.tap();
      await page.touchscreen.tap(action.x + action.width / 2, action.y + action.height / 2);
      await menu.waitFor();
      assert.equal(new URL(page.url()).pathname, "/");
      await menu.tap();
      await examples.tap();
      assert.equal(new URL(page.url()).hash, "#workspace");
      assert.equal(await examples.isVisible(), false);
    }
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
    await page.getByRole("heading", { name: "从访谈记录到需求草案", exact: true }).waitFor();
    const initialRequests = calls.length;
    const file = page.getByRole("button", { name: "访谈摘要.md", exact: true });
    await file.focus();
    await page.keyboard.press("Enter");
    const previewDialog = page.getByRole("dialog", { name: "示例文件", exact: true });
    await previewDialog.getByRole("heading", { name: "注册后，用户在找什么？" }).waitFor();
    const nextFile = previewDialog.getByRole("button", { name: "首次导入需求.md" });
    const before = await nextFile.boundingBox();
    await nextFile.click();
    await previewDialog.getByRole("heading", { name: "让已有项目的用户直接开始" }).waitFor();
    assert.equal(await nextFile.getAttribute("aria-pressed"), "true");
    const after = await nextFile.boundingBox();
    assert.ok(Math.abs(after.y - before.y) < 1 && Math.abs(after.x - before.x) < 1);
    await page.keyboard.press("Escape");
    await previewDialog.waitFor({ state: "detached" });
    assert.ok(await file.evaluate((node) => node.ownerDocument.activeElement === node));
    assert.equal(
      calls.length,
      initialRequests,
      "Reading examples never requests account or project data",
    );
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
    await checkBrowserColor(page, ".site-sign-in");
    await shot(page, `${prefix}-01-login`);
    await page.getByRole("link", { name: "没有账号？创建账号" }).click();
    const username = page.getByLabel("用户名", { exact: true });
    const password = page.getByLabel("密码", { exact: true });
    const register = page.getByRole("button", { name: "创建账号", exact: true });
    if (width < 760) {
      const original = page.viewportSize();
      await page.setViewportSize({ width: 320, height: 568 });
      const invite = page.getByLabel("邀请码", { exact: true });
      await invite.fill("incomplete");
      await username.fill("_invalid");
      await password.fill("short");
      await register.click();
      await checkFieldError(invite);
      await invite.fill("CS-" + "A".repeat(22));
      await register.click();
      await checkFieldError(username);
      await username.fill("fixture-user");
      await register.click();
      await checkFieldError(password);
      assert.ok(!calls.some(({ path }) => path === "/api/v1/account/register"));
      await page.setViewportSize(original);
    }
    await username.fill("fixture-user");
    await password.fill("test-only-password");
    assert.equal(await page.locator('form [aria-invalid="true"]').count(), 0);
    const visibility = page.getByRole("button", { name: "显示密码" });
    await visibility.click();
    assert.equal(await page.getByLabel("密码", { exact: true }).getAttribute("type"), "text");
    await visibility.click();
    await shot(page, `${prefix}-02-register`);
    await register.click();
    await page.getByLabel("任务内容", { exact: true }).waitFor();
    await checkComposerLayout(page);
    if (width < 760) {
      const original = page.viewportSize();
      await page.setViewportSize({ width: 320, height: 568 });
      await checkComposerLayout(page);
      const input = page.getByLabel("任务内容", { exact: true });
      await input.focus();
      await checkKeyboardOverlay(input);
      await page.setViewportSize({ width: 320, height: 336 });
      await checkComposerLayout(page);
      await page.setViewportSize({ width: 480, height: 300 });
      await checkComposerLayout(page);
      assert.equal(await page.locator(".messages").evaluate((el) => el.tabIndex), -1);
      await page.getByRole("heading", { level: 1, name: "今天想完成什么？" }).waitFor();
      await input.blur();
      // Focusing a toolbar control must not move it away from the pointer mid-click.
      await page.setViewportSize({ width: 568, height: 320 });
      await page.locator(".cloud-model-button").tap();
      const setup = page.getByRole("dialog", { name: "连接模型服务" });
      await setup.waitFor();
      assert.ok((await setup.getByRole("radio", { name: "DeepSeek" }).boundingBox()).height >= 44);
      await setup.getByRole("button", { name: "更换模型" }).click();
      await setup.getByLabel("模型名称", { exact: true }).selectOption("");
      const modelId = setup.getByLabel("模型 ID", { exact: true });
      const key = setup.getByLabel("API Key", { exact: true });
      const save = setup.getByRole("button", { name: "保存模型", exact: true });
      await modelId.fill("   ");
      await key.fill("   ");
      await save.click();
      await checkFieldError(modelId);
      await modelId.fill("fixture-model");
      await save.click();
      await checkFieldError(key);
      assert.ok(!calls.some(({ path }) => path === "/api/v1/account/web/chat/model"));
      await setup.getByRole("button", { name: "关闭", exact: true }).click();
      await setup.waitFor({ state: "hidden" });
      await page.setViewportSize(original);
    }
    await checkBrowserColor(page, ".website-workbench-root .shell");
    await shot(page, `${prefix}-workspace-free`);
    const starter = page.getByRole("button", { name: "制定计划", exact: true });
    await starter.click();
    assert.match(await page.getByLabel("任务内容", { exact: true }).inputValue(), /每周计划/);
    assert.equal(state.dialogsById.size, 0);
    assert.equal(await starter.count(), 0);
    await page.getByLabel("任务内容", { exact: true }).fill("先问一个普通问题");
    assert.equal(new URL(page.url()).searchParams.has("target"), false);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "连接模型服务" });
    const choice = setup.getByLabel("模型名称", { exact: true });
    const custom = setup.getByLabel("模型 ID", { exact: true });
    const key = setup.getByLabel("API Key", { exact: true });
    const provider = (name) => setup.getByRole("radio", { name, exact: true });
    const save = setup.getByRole("button", { name: /^保存(模型|密钥)$/ });
    const manual = () => setup.getByRole("button", { name: "更换模型" }).click();
    const open = () => page.locator(".cloud-model-button").click();
    const saveChatModel = async (service, model) => {
      await key.fill("sk-isolated-browser-fixture");
      await save.click();
      await setup.waitFor({ state: "detached" });
      assert.equal(state.chatProvider, service);
      assert.equal(state.chatModel, model);
    };

    // The default path requires only the provider and key. No model ID lookup or provider request.
    await setup.getByText("自动选用 GPT-5.4 mini", { exact: true }).waitFor();
    await provider("DeepSeek").check();
    await setup.getByText("自动选用 DeepSeek Flash", { exact: true }).waitFor();
    assert.equal(await choice.count(), 0);
    assert.equal(await custom.count(), 0);
    assert.equal(await key.inputValue(), "");
    assert.equal(
      await setup.getByRole("link", { name: "获取密钥" }).getAttribute("href"),
      "https://platform.deepseek.com/api_keys",
    );
    await shot(page, `${prefix}-model-picker`);
    if (width < 760) {
      const original = page.viewportSize();
      await page.setViewportSize({ width: 320, height: 568 });
      assert.ok(await setup.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(page, "320-dark-model-picker");
      await page.setViewportSize(original);
    }
    await key.fill("sk-short");
    await save.click();
    await checkFieldError(key);
    assert.ok(!calls.some(({ path }) => path === "/api/v1/account/web/chat/model"));
    await saveChatModel("deepseek", "deepseek-flash");
    assert.equal(state.chatPosts.length, 0);
    assert.equal(await page.locator(".cloud-model-button").innerText(), "DeepSeek Flash");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();

    await open();
    assert.ok(await provider("DeepSeek").isChecked());
    assert.equal(await key.count(), 0);
    assert.equal(await choice.inputValue(), "deepseek-flash");
    await choice.selectOption("deepseek-v4-pro");
    await shot(page, `${prefix}-saved-model`);
    await save.click();
    await setup.waitFor({ state: "detached" });
    assert.equal(state.chatModel, "deepseek-v4-pro");
    await open();
    await setup.getByRole("button", { name: "更换密钥" }).click();
    assert.equal(await key.inputValue(), "");
    await key.fill("sk-isolated-browser-fixture");
    await choice.selectOption("deepseek-flash");
    assert.equal(await key.inputValue(), "sk-isolated-browser-fixture");
    await provider("OpenRouter").check();
    assert.equal(await key.inputValue(), "");
    await manual();
    assert.equal(await choice.inputValue(), "openai/gpt-5.4-mini");
    await choice.selectOption("");
    await custom.fill("sk-isolated-browser-fixture");
    await save.click();
    await checkFieldError(custom);
    await custom.fill("provider/fixture-model:custom");
    await key.fill("sk-isolated-browser-fixture");
    state.rejectModel = true;
    await save.click();
    await setup.getByRole("alert").waitFor();
    assert.equal(state.chatModel, "deepseek-v4-pro");
    assert.equal(await key.inputValue(), "sk-isolated-browser-fixture");
    assert.equal(await custom.inputValue(), "provider/fixture-model:custom");
    state.rejectModel = false;
    await saveChatModel("openrouter", "provider/fixture-model:custom");
    await open();
    assert.equal(await custom.inputValue(), "provider/fixture-model:custom");
    await provider("OpenAI").check();
    assert.equal(await custom.count(), 0);
    await page.keyboard.press("Escape");
    await setup.waitFor({ state: "detached" });
    assert.equal(state.chatProvider, "openrouter");
    await open();
    await setup.getByRole("button", { name: "移除模型", exact: true }).click();
    await setup.waitFor({ state: "detached" });
    assert.equal(state.chatModel, null);
    assert.equal(await page.locator(".cloud-model-button").innerText(), "连接模型");

    // An image added under an image-capable model is checked again before submit.
    const changeService = async (name, service, model) => {
      await open();
      await provider(name).check();
      await manual();
      await choice.selectOption(model);
      await saveChatModel(service, model);
    };
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2048, 7)]);
    await changeService("OpenAI", "openai", "gpt-5.4-mini");
    await page.locator('.composer input[type="file"]').first().setInputFiles({
      name: "shot.png",
      mimeType: "image/png",
      buffer: png,
    });
    const imageChip = page.getByRole("button", { name: "移除 shot.png", exact: true });
    await imageChip.waitFor();
    await changeService("DeepSeek", "deepseek", "deepseek-v4-pro");
    const postsBefore = state.chatPosts.length;
    await page.getByLabel("任务内容", { exact: true }).fill("看看这张图");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    // The error banner also holds its close control, so match the message within it.
    await page.getByText("当前模型不支持图片，请更换模型或移除图片。").waitFor();
    assert.equal(state.chatPosts.length, postsBefore);
    assert.equal(await page.getByLabel("任务内容", { exact: true }).inputValue(), "看看这张图");
    assert.equal(await imageChip.count(), 1);
    await shot(page, `${prefix}-chat-image-model-check`);
    await changeService("OpenAI", "openai", "gpt-5.4-mini");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("已查看图片。", { exact: true }).waitFor();
    assert.equal(state.chatPosts.length, postsBefore + 1);
    const imagePost = state.chatPosts.at(-1);
    assert.equal(imagePost.provider, "openai");
    assert.equal(imagePost.body.text, "看看这张图");
    assert.deepEqual(imagePost.body.attachments, [
      { name: "shot.png", mime: "image/png", content: png.toString("base64") },
    ]);
    assert.equal(await imageChip.count(), 0);
    assert.equal(await page.getByLabel("任务内容", { exact: true }).inputValue(), "");
    assert.ok(
      !calls.some(
        (call) => call.path.endsWith("/cloud-tickets") || call.path.startsWith("/api/v1/projects"),
      ),
    );
    const rail = page.getByRole("navigation", { name: "主要功能" });
    async function openFromRail(label) {
      if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
      await page
        .getByRole(width < 760 ? "dialog" : "complementary", { name: "工作台导航", exact: true })
        .waitFor();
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
    } else {
      const original = page.viewportSize();
      await page.getByRole("button", { name: "在对话中查找", exact: true }).tap();
      const find = page.getByRole("search", { name: "在对话中查找" });
      await find.getByRole("textbox").fill("普通");
      await find.getByText("1 / 2").waitFor();
      await page.setViewportSize({ width: 320, height: 320 });
      const next = find.getByRole("button", { name: "下一个匹配项", exact: true });
      assert.ok((await next.boundingBox()).height >= 44);
      await next.tap();
      await find.getByText("2 / 2").waitFor();
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => {
        const result = globalThis.CSS.highlights.get("cs-current")?.values().next().value;
        const rect = result?.getBoundingClientRect();
        const list = globalThis.document.querySelector(".messages").getBoundingClientRect();
        return rect && rect.top >= list.top && rect.bottom <= list.bottom;
      });
      await find.getByText("2 / 2").waitFor();
      await find.getByRole("button", { name: "上一个匹配项", exact: true }).tap();
      await find.getByText("1 / 2").waitFor();
      await find.getByRole("textbox").fill("check_last_column");
      await find.getByText("1 / 1").waitFor();
      await page.waitForFunction(() => {
        const rect = globalThis.CSS.highlights
          .get("cs-current")
          ?.values()
          .next()
          .value?.getBoundingClientRect();
        const pre = globalThis.document.querySelector(".messages pre");
        const box = pre.getBoundingClientRect();
        return rect && pre.scrollLeft > 0 && rect.left >= box.left && rect.right <= box.right;
      });
      await find.getByRole("button", { name: "关闭", exact: true }).tap();
      await find.waitFor({ state: "hidden" });
      await page.setViewportSize(original);
      assert.equal(
        await page.getByLabel("任务内容", { exact: true }).inputValue(),
        "保留在聊天里的草稿",
      );
    }
    await openFromRail("设置");
    await page.getByRole("dialog").getByLabel("昵称", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    await openFromRail("历史对话");
    const savedHistory = page.getByRole("region", { name: "历史对话", exact: true });
    const searchHistory = savedHistory.getByRole("searchbox");
    const savedChat = savedHistory.getByRole("button", { name: /^先问一个普通问题.*2 轮$/ });
    await savedChat.waitFor();
    await searchHistory.fill("不存在的标题");
    await savedHistory
      .getByRole("status")
      .filter({ hasText: /没有匹配/ })
      .waitFor();
    assert.equal(await savedChat.count(), 0);
    await searchHistory.fill("普通");
    await savedChat.click();
    await page.getByRole("heading", { level: 1, name: "先问一个普通问题", exact: true }).waitFor();
    const transcript = page.getByRole("region", { name: "消息列表", exact: true });
    await transcript.waitFor();
    assert.equal(await transcript.evaluate((el) => el.tabIndex), 0);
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
      "chat, saved history and settings require no project authorization",
    );
    await shot(page, `${prefix}-chat`);
    const originalChat = page.url();
    assert.ok(new URL(originalChat).searchParams.get("chat"));
    if (width < 760) {
      await page.locator(".workbench-topbar").getByRole("button", { name: "新对话" }).click();
      await page.getByRole("heading", { name: "今天想完成什么？" }).waitFor();
      assert.ok(!new URL(page.url()).searchParams.has("chat"));
      const blank = page.url();
      const sent = state.chatPosts.length;
      await page
        .locator('.composer input[type="file"]')
        .first()
        .setInputFiles({
          name: "draft-only.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("local-only-note"),
        });
      const remove = page.getByRole("button", { name: "移除 draft-only.txt", exact: true });
      await remove.waitFor();
      await page.goBack();
      await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
      assert.equal(page.url(), originalChat);
      assert.equal(await remove.count(), 0);
      assert.equal(
        await page
          .locator(".sessions .session-title")
          .filter({ hasText: "draft-only.txt" })
          .count(),
        1,
      );
      await page.goForward();
      await remove.waitFor();
      assert.equal(await input.inputValue(), "");
      await input.fill("只留在当前页面的草稿");
      assert.equal(page.url(), blank);
      const entry = await page.evaluate(() => JSON.stringify(globalThis.history.state));
      assert.doesNotMatch(entry, /只留在当前页面的草稿|draft-only|local-only-note/);
      await openFromRail("搜索对话");
      const search = page.getByRole("combobox", { name: "搜索对话", exact: true });
      await search.fill("普通");
      await search.press("Enter");
      await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
      await page.goBack();
      await remove.waitFor();
      assert.equal(page.url(), blank);
      assert.equal(await input.inputValue(), "只留在当前页面的草稿");
      await remove.click();
      await input.fill("");
      await page.goForward();
      await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
      assert.equal(page.url(), originalChat);
      assert.equal(state.chatPosts.length, sent);
    }
    assert.equal(await page.getByRole("navigation", { name: "工作模式" }).count(), 0);
    const topbar = await page.locator(".workbench-topbar").elementHandle();
    const calculate = page.getByRole("button", { name: "沙箱计算", exact: true });
    await input.fill("计算 6 × 7");
    await calculate.click();
    assert.equal(await calculate.getAttribute("aria-pressed"), "true");
    assert.equal(await input.inputValue(), "计算 6 × 7");
    assert.equal(page.url(), originalChat);
    await shot(page, `${prefix}-tasks`);
    const legacyId = randomUUID();
    state.tasksById.set(legacyId, [
      {
        id: randomUUID(),
        seq: 1,
        prompt: "旧记录求和",
        reply: "上次求和为 37。",
        sandboxUsed: true,
      },
    ]);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    assert.equal(await calculate.getAttribute("aria-pressed"), "false");
    assert.equal(state.chatPosts.at(-1).body.calculation, true);
    assert.equal(page.url(), originalChat);
    assert.equal(await input.inputValue(), "");
    await input.fill("从历史返回后保留");
    await openFromRail("搜索对话");
    const searchLegacy = page.getByRole("combobox", { name: "搜索对话", exact: true });
    await searchLegacy.fill("旧记录求和");
    await searchLegacy.press("Enter");
    await page.getByText("上次求和为 37。", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("task"), legacyId);
    await input.fill("继续计算");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    assert.equal(await topbar.evaluate((node) => node.isConnected), true);
    const originalTask = page.url();
    await page.goBack();
    await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "从历史返回后保留");
    await input.fill("");
    assert.equal(page.url(), originalChat);
    await page.goForward();
    await page.getByText("上次求和为 37。", { exact: true }).waitFor();
    assert.equal(page.url(), originalTask);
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
    for (const label of ["文件", "Skills", "面板"]) {
      await openFromRail(label);
      const picker = page.getByRole("dialog", { name: label, exact: true });
      await picker.getByLabel("项目名称").waitFor();
      assert.equal(await page.locator(".projects-page, .cloud-project-guide").count(), 0);
      assert.equal(page.url(), originalTask);
      await page.keyboard.press("Escape");
      await picker.waitFor({ state: "detached" });
      await page.getByText("计算结果为 42。", { exact: true }).waitFor();
    }
    assert.ok(!calls.some((c) => c.method === "POST" && c.path.startsWith("/api/v1/projects")));
    await openFromRail("项目");
    await page.getByLabel("项目名称", { exact: true }).fill("我的第一个工作区");
    await shot(page, `${prefix}-03-project`);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await page.getByText(/工作区已创建，启动尚未完成/).waitFor();
    const inherited = width < 760;
    if (inherited) {
      inheritDeepSeek(state);
    }
    await page.getByRole("button", { name: /我的第一个工作区.*启动/ }).click();
    if (inherited) {
      await page.locator(".cloud-model-button:visible").getByText("DeepSeek Flash").waitFor();
      assert.equal(await page.locator(".website-model-setup").count(), 0);
    } else await page.getByRole("heading", { name: "连接模型，开始对话" }).waitFor();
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
    if (inherited) {
      await page.locator(".cloud-model-button:visible").click();
      const dialog = page.getByRole("dialog", { name: "连接模型服务" });
      await dialog.getByText("已保存 API Key").waitFor();
      assert.equal(await dialog.locator("input[type=password],input[name=model]").count(), 0);
      await dialog.getByRole("button", { name: "取消" }).click();
      assert.ok(
        !calls.some((call) => call.path.includes("/configuration") && call.method !== "GET"),
      );
    } else {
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
    }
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
    const accountMenu = page.getByLabel("打开账号菜单 · 测试账号", { exact: true });
    const homeButton = page.getByRole("button", { name: "返回官网", exact: true });
    await accountMenu.click();
    await homeButton.waitFor();
    await page.locator(".rail-head").click();
    await homeButton.waitFor({ state: "hidden" });
    await accountMenu.click();
    await homeButton.click();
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
    const chatBeforeFiles = page.url();
    const beforeFiles = calls.length;
    await input.fill("看完文件接着写");
    // Catch even a single committed full-page fallback during the handoff.
    await page.evaluate(() => {
      globalThis.blankWorkbench = false;
      globalThis.workbenchObserver = new globalThis.MutationObserver(() => {
        if (!globalThis.document.querySelector(".shell")) globalThis.blankWorkbench = true;
      });
      globalThis.workbenchObserver.observe(globalThis.document.body, {
        childList: true,
        subtree: true,
      });
    });
    for (const remembered of [false, true]) {
      // A unique running project, and then the previous selection among several projects.
      if (remembered)
        state.projects.push({
          ...state.projects[0],
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          name: "另一个项目",
        });
      await openFromRail("文件");
      await page.getByRole("heading", { name: "工作区文件" }).waitFor();
      await page.getByText("notes.md", { exact: true }).first().waitFor();
      const fileUrl = new URL(page.url());
      assert.equal(fileUrl.searchParams.get("project"), projectId);
      assert.equal(fileUrl.searchParams.get("view"), "files");
      assert.equal(
        await page
          .locator(".projects-page, .cloud-project-guide, dialog[data-picker=projects]")
          .count(),
        0,
      );
      if (remembered)
        await page
          .locator(".workbench-topbar")
          .getByRole("button", { name: "返回聊天", exact: true })
          .click();
      else await page.goBack();
      await page.getByText("这是一条普通云端回复。", { exact: true }).waitFor();
      assert.equal(page.url(), chatBeforeFiles);
      assert.equal(await input.inputValue(), "看完文件接着写");
    }
    assert.equal(
      await page.evaluate(() => {
        globalThis.workbenchObserver.disconnect();
        return globalThis.blankWorkbench;
      }),
      false,
      "Switching to project tools must not replace the shell with a loading page",
    );
    assert.ok(
      !calls
        .slice(beforeFiles)
        .some((call) => call.method === "POST" && call.path.startsWith("/api/v1/projects")),
    );
    await input.fill("");
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await page.getByRole("button", { name: "项目", exact: true }).click();
    const projects = page.getByRole("dialog", { name: "项目", exact: true });
    await projects.getByRole("button", { name: /我的第一个工作区.*运行中/ }).click();
    await page.locator('.shell[data-host="hub"]').waitFor();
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
    await input.fill("只在确认后丢弃的草稿");
    const dialogsBeforePicker = state.dialogs.length;
    // Opening the selector on an active project must leave the same workspace mounted.
    const projectShell = await page.locator('.shell[data-host="hub"]').elementHandle();
    await openFromRail("我的第一个工作区");
    await projects.getByRole("button", { name: /我的第一个工作区.*当前/ }).waitFor();
    assert.equal(state.dialogs.length, dialogsBeforePicker);
    await projects.getByRole("button", { name: /另一个项目.*运行中/ }).click();
    assert.equal(state.dialogs.length, dialogsBeforePicker + 1);
    assert.equal(state.dialogs.at(-1).type, "confirm");
    assert.equal(new URL(page.url()).searchParams.get("project"), projectId);
    await page.keyboard.press("Escape");
    await projects.waitFor({ state: "detached" });
    assert.ok(await projectShell.evaluate((node) => node.isConnected));
    assert.equal(await input.inputValue(), "只在确认后丢弃的草稿");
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
      ["beforeunload", "confirm", "confirm", "confirm"],
    );
  }
  await checkMobileSearch();
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log(
    JSON.stringify(
      {
        results: [
          "register → chat with inline calculation → restore existing tasks from shared history without project startup → cloud project → first task → startup retry → model connection → default → retained draft → owned reply → returning user",
          "desktop light and mobile dark fit the viewport",
          "homepage system / manual opposite / reload / system change keeps readable colours at 390 and 1440",
        ],
        errors,
        blocked,
        themeReports: themeReports.map(
          ({ width, system, step, attribute, pageLuminance, minimum }) => ({
            width,
            system,
            step,
            attribute,
            pageLuminance: Number(pageLuminance.toFixed(3)),
            minimum: Object.fromEntries(
              Object.entries(minimum).map(([name, ratio]) => [name, Number(ratio.toFixed(2))]),
            ),
          }),
        ),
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
