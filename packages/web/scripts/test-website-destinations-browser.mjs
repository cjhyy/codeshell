/** Production /app picker with owned Account/Cloud responses; no production identity or credentials. */
import { websiteArtwork } from "./fixtures/website-artwork.mjs";
import assert from "node:assert/strict";
import { browserDeviceResponse } from "./fixtures/browser-device.mjs";
import { createRequire } from "node:module";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { passkeyBrowserFixture } from "./fixtures/passkey-browser.mjs";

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
const output = await mkdtemp(path.join(tmpdir(), "codeshell-destinations-"));
const bundle = await build({
  stdin: {
    contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {WebsiteEntry} from './WebsiteShell.js';import './app.css';createRoot(document.getElementById('root')).render(<WebsiteEntry setupToken=""/>);`,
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
const accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const rootId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const installationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const csrf = "C".repeat(43),
  ticket = "T".repeat(43);
const features = {
  "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin: origin } },
  "cloud.chat": { version: 1, enabled: true, params: chatParams },
  "devices.directory": { version: 1, enabled: true },
  "relay.phone": { version: 1, enabled: true },
};
const hosts = [
  ["11111111-1111-4111-8111-111111111111", "我的 MacBook", true, false],
  ["22222222-2222-4222-8222-222222222222", "家里的电脑", false, false],
  ["33333333-3333-4333-8333-333333333333", "已撤销电脑", true, true],
].map(([hostId, name, online, revoked]) => ({
  hostId,
  name,
  online,
  revoked,
  environmentId: hostId,
  publicOrigin: `https://${hostId}.devices.codeshell.site`,
  protocolVersion: 1,
}));
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
});
const screenshots = [],
  errors = [],
  blocked = [];
let context;
async function mount(width = 1440, initial = "/app?target=choose", projects = []) {
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: 980 }, serviceWorkers: "block" });
  const state = {
    hosts: globalThis.structuredClone(hosts),
    signedIn: true,
    failList: false,
    foreignClaim: false,
    holdClaim: false,
    releaseClaim: null,
    holdList: false,
    releaseList: null,
  };
  const calls = [];
  const passkeys = passkeyBrowserFixture(origin, accountId);
  const account = {
    id: accountId,
    username: "fixture-user",
    displayName: "测试账号",
    role: "member",
  };
  const session = () => ({
    authenticated: state.signedIn,
    refreshRequired: false,
    cloudTarget: { enabled: true, cloudOrigin: origin, accountOrigin: origin, installationId },
    ...(state.signedIn
      ? {
          account,
          session: { id: rootId, expiresAt: Date.now() + 900000 },
          csrfToken: csrf,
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
    if (url.origin === hosts[0].publicOrigin && url.pathname === "/__relay/claim")
      return route.fulfill({
        contentType: "text/html",
        body: "<h1>Owned relay claim destination</h1>",
      });
    if (url.origin !== origin) {
      blocked.push(url.href);
      return route.abort();
    }
    const artwork = websiteArtwork(request);
    if (artwork) return route.fulfill({ path: artwork });
    const entry = {
      path: url.pathname,
      method: request.method(),
      body: request.postDataJSON(),
      headers: request.headers(),
    };
    calls.push(entry);
    assert.equal(
      entry.headers.authorization,
      undefined,
      "Website cookies never become a root bearer",
    );
    assert.ok(!url.search.includes(ticket), "Claim ticket must never enter a query");
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (["/app", "/login", "/settings/account/profile"].includes(url.pathname))
      return route.fulfill({
        contentType: "text/html",
        body: '<html><head><title>CodeShell</title></head><body><div id="root"></div><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script></body></html>',
      });
    if (url.pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: js });
    if (url.pathname === "/fixture.css")
      return route.fulfill({ contentType: "text/css", body: css });
    if (url.pathname === "/favicon.ico") return route.fulfill({ status: 204 });
    if (url.pathname === "/api/v1/account/status")
      return json({ registrationAllowed: true, githubEnabled: false, features });
    if (url.pathname === "/api/v1/account/web/device") return json(browserDeviceResponse(request));
    if (url.pathname === "/api/v1/account/web/session") return json(session());
    if (
      url.pathname === "/api/v1/account/web/chat" ||
      url.pathname === "/api/v1/account/web/chat/tasks"
    )
      return json({ dialogs: [], model: null, tasksAvailable: true });
    if (url.pathname === "/api/v1/account/web/overview") return json(session().overview);
    if (url.pathname === "/api/v1/account/web/passkeys")
      return json({
        passkeys: [{ id: passkeys.id, name: "Fixture Passkey", createdAt: 1770000000000 }],
        bootstrap: { password: false, github: false },
      });
    if (url.pathname === "/api/v1/account/web/passkeys/authentication/options") {
      assert.deepEqual(entry.body, { purpose: "remote-access", target: hosts[0].hostId });
      return json(passkeys.options(entry.body));
    }
    if (url.pathname === "/api/v1/account/web/passkeys/authentication/verify")
      return json(passkeys.verify(entry.body));
    if (url.pathname === "/api/v1/account/web/logout") {
      state.signedIn = false;
      return json({ ok: true });
    }
    if (url.pathname === "/api/v1/account/web/remote-hosts") {
      const listed = globalThis.structuredClone(state.hosts);
      if (state.holdList)
        await new Promise((done) => {
          state.releaseList = done;
        });
      return state.failList ? json({ error: "unavailable" }, 503) : json({ hosts: listed });
    }
    if (url.pathname === `/api/v1/account/web/remote-hosts/${hosts[0].hostId}/client-access`) {
      assert.equal(request.method(), "POST");
      assert.equal(entry.body.client, "browser");
      passkeys.consume(entry.body.stepUpToken, "remote-access", hosts[0].hostId);
      assert.equal(entry.headers["x-codeshell-csrf"], csrf);
      if (state.holdClaim)
        await new Promise((done) => {
          state.releaseClaim = done;
        });
      return json({
        hostId: hosts[0].hostId,
        publicOrigin: hosts[0].publicOrigin,
        claimUrl: `${state.foreignClaim ? "https://foreign.example" : hosts[0].publicOrigin}/__relay/claim#${ticket}`,
        expiresAt: Date.now() + 60000,
      });
    }
    if (url.pathname === "/api/v1/cloud-browser/capabilities")
      return json({
        version: 1,
        mode: "cloud-browser",
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId,
      });
    if (url.pathname === "/api/v1/account/web/cloud-tickets")
      return json({
        ticket,
        expiresAt: Date.now() + 60000,
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId,
      });
    if (["/api/v1/cloud-browser/session", "/api/v1/cloud-browser/status"].includes(url.pathname))
      return json({
        authenticated: true,
        mode: "cloud-account",
        session: {
          id: rootId,
          kind: "cloud-management",
          audience: origin,
          installationId,
          accountOrigin: origin,
          accountId,
          managementEpoch: installationId,
          expiresAt: Date.now() + 600000,
        },
      });
    if (url.pathname === "/api/v1/cloud-browser/environment") return json({});
    if (url.pathname === "/api/v1/projects")
      return json({ runtime: "docker", available: true, projects });
    blocked.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  await passkeys.install(page);
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + initial);
  return { page, calls, state };
}
async function shot(page, name) {
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
  );
  const file = path.join(output, name + ".png");
  await page.screenshot({ path: file, fullPage: true });
  screenshots.push(file);
}
try {
  for (const width of [1440, 390, 320]) {
    const { page, calls, state } = await mount(width);
    await page.getByRole("heading", { name: "我的电脑", exact: true }).waitFor();
    await page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "连接电脑 家里的电脑", exact: true }).isDisabled(),
      true,
    );
    assert.equal(await page.getByText("已撤销电脑", { exact: true }).count(), 0);
    assert.ok(
      !calls.some((call) => call.path === "/api/v1/account/web/cloud-tickets"),
      "Explicit computer view must not request Cloud authority",
    );
    // Inline links use the accent like Desktop, not the browser default blue.
    assert.equal(
      await page.evaluate(() => {
        const probe = globalThis.document.createElement("span");
        probe.style.color = "var(--accent)";
        globalThis.document.querySelector(".website-destinations").append(probe);
        const accent = globalThis.getComputedStyle(probe).color;
        probe.remove();
        const link = [...globalThis.document.querySelectorAll(".website-hint a")].find(
          (node) => node.textContent === "管理 Passkey",
        );
        return globalThis.getComputedStyle(link).color === accent;
      }),
      true,
      "the 管理 Passkey link must use the accent colour",
    );
    await shot(page, `destinations-${width}`);
    assert.equal(await page.getByRole("button", { name: "进入云端" }).count(), 0);
    await page.getByRole("button", { name: "关闭切换工作区" }).click();
    const composer = page.getByLabel("任务内容", { exact: true });
    await composer.fill("尚未发送的聊天草稿");
    await page.getByRole("button", { name: "切换工作区 · 云端工作区", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "切换工作区" });
    assert.equal(await picker.getByRole("button", { name: /云端对话|云端项目/ }).count(), 0);
    await picker.getByRole("button", { name: "云端", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await composer.inputValue(), "尚未发送的聊天草稿");
    const switcher = page.getByRole("button", { name: "切换工作区 · 云端工作区", exact: true });
    await switcher.click();
    await picker.waitFor();
    assert.equal(await picker.evaluate((el) => el.matches(":modal")), true);
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "detached" });
    assert.equal(await composer.inputValue(), "尚未发送的聊天草稿");
    if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    const sidebar = page.locator(".rail");
    assert.equal(await sidebar.getByRole("button", { name: /我的电脑|云端项目/ }).count(), 0);
    await sidebar.getByRole("button", { name: "项目", exact: true }).click();
    const projectPicker = page.getByRole("dialog", { name: "项目", exact: true });
    await projectPicker.getByLabel("项目名称").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("target"), null);
    await shot(page, `cloud-first-workspace-${width}`);
    await page.keyboard.press("Escape");
    await projectPicker.waitFor({ state: "hidden" });
    assert.equal(await composer.inputValue(), "尚未发送的聊天草稿");
    await composer.fill("");
    await switcher.click();
    await page.getByRole("heading", { name: "我的电脑", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("overlay"), "computers");
    state.hosts = [];
    await page.getByRole("button", { name: "刷新电脑列表" }).click();
    await page.getByRole("heading", { name: "还没有登录的电脑" }).waitFor();
    await shot(page, `destinations-empty-${width}`);
    await page.getByRole("link", { name: "管理 Passkey", exact: true }).click();
    await page.getByRole("heading", { name: "安全", exact: true }).waitFor();
    await page.getByRole("region", { name: "Passkey", exact: true }).waitFor();
    assert.equal(
      calls.some((call) => call.path === "/api/v1/projects" && call.method === "POST"),
      false,
      "Opening security and switching to a computer never creates a project",
    );
    await page.getByRole("button", { name: "关闭账号设置", exact: true }).click();
    await page.getByRole("heading", { name: "我的电脑", exact: true }).waitFor();
    state.hosts = globalThis.structuredClone(hosts);
    await page.getByRole("button", { name: "刷新电脑列表" }).click();
    await page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).waitFor();
    state.foreignClaim = true;
    await page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(new URL(page.url()).origin, origin);
    state.foreignClaim = false;
    await page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).click();
    await page.getByRole("heading", { name: "Owned relay claim destination" }).waitFor();
    assert.equal(page.url(), `${hosts[0].publicOrigin}/__relay/claim#${ticket}`);
    assert.equal(
      await page.evaluate(() => globalThis.localStorage.length + globalThis.sessionStorage.length),
      0,
    );
    await page.goBack();
    await composer.waitFor();
    assert.equal(new URL(page.url()).origin, origin);
    assert.equal(new URL(page.url()).searchParams.has("overlay"), false);
    assert.equal(await picker.count(), 0);
  }
  // Enter directly, before importing any chat or project tools that might supply button styles.
  const projects = ["Web Studio", "移动端" + "VeryLongName".repeat(6)].map((name, index) => ({
    id: index ? "44444444-4444-4444-8444-444444444444" : "55555555-5555-4555-8555-555555555555",
    name,
    status: index ? "stopped" : "running",
    generation: 1,
    createdAt: 1770000000000,
  }));
  for (const width of [1440, 390, 320]) {
    const { page, calls } = await mount(width, "/app?target=projects", projects);
    const search = page.getByRole("searchbox", { name: "搜索项目" });
    await search.waitFor();
    const cards = page.locator(".cloud-picker-row");
    assert.equal(await cards.count(), 2);
    const open = page.getByRole("button", { name: /Web Studio.*运行中/ });
    const stop = page.getByRole("button", { name: "停止项目 Web Studio", exact: true });
    const primary = await open.boundingBox();
    const secondary = await stop.boundingBox();
    assert.ok(primary.height >= 44 && secondary.height >= 44);
    assert.ok(primary.x + primary.width + 8 <= secondary.x);
    await shot(page, `cloud-projects-${width}`);
    await search.fill("  web  ");
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.locator(".cloud-picker-select span").innerText(), "Web Studio");
    await stop.click();
    const confirmation = page.getByRole("alertdialog");
    await confirmation.waitFor();
    await confirmation.getByRole("button", { name: "继续运行" }).click();
    await confirmation.waitFor({ state: "detached" });
    assert.equal(await search.inputValue(), "  web  ");
    await search.fill("没有匹配的名字");
    assert.equal(await cards.count(), 0);
    await page.getByRole("button", { name: "清除搜索" }).click();
    assert.equal(await search.evaluate((node) => node === globalThis.document.activeElement), true);
    assert.equal(await cards.count(), 2);
    assert.ok(
      !calls.some((call) => call.path.startsWith("/api/v1/projects") && call.method !== "GET"),
    );
  }
  const deep = await mount(1440, "/app?target=cloud");
  await deep.page.getByLabel("任务内容", { exact: true }).waitFor();
  assert.ok(
    !deep.calls.some(
      (call) => call.path.endsWith("/cloud-tickets") || call.path.startsWith("/api/v1/projects"),
    ),
  );
  await deep.page.getByRole("button", { name: "Skills", exact: true }).click();
  const skillPicker = deep.page.getByRole("dialog", { name: "Skills", exact: true });
  await skillPicker.getByLabel("项目名称").waitFor();
  assert.equal(await deep.page.locator(".cloud-project-guide,.projects-page").count(), 0);
  assert.equal(new URL(deep.page.url()).searchParams.get("target"), "cloud");
  await deep.page.keyboard.press("Escape");
  await skillPicker.waitFor({ state: "detached" });
  await deep.page.getByLabel("任务内容", { exact: true }).waitFor();
  assert.ok(!deep.calls.some((call) => call.path === "/api/v1/projects" && call.method === "POST"));
  assert.ok(!deep.calls.some((call) => call.path === "/api/v1/account/web/remote-hosts"));
  const stale = await mount();
  await stale.page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).waitFor();
  stale.state.holdClaim = true;
  const claimStarted = stale.page.waitForRequest((request) =>
    request.url().endsWith("/client-access"),
  );
  await stale.page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).click();
  await claimStarted;
  await stale.page.getByRole("button", { name: "关闭切换工作区" }).click();
  await stale.page.getByLabel("打开账号菜单").click();
  await stale.page.getByRole("button", { name: "退出登录", exact: true }).click();
  await stale.page.getByRole("heading", { name: "继续你的工作", exact: true }).waitFor();
  stale.state.releaseClaim?.();
  await stale.page.waitForTimeout(100);
  assert.equal(
    new URL(stale.page.url()).origin,
    origin,
    "A late claim must not navigate after logout",
  );
  const lateList = await mount();
  await lateList.page.getByRole("button", { name: "连接电脑 我的 MacBook", exact: true }).waitFor();
  lateList.state.holdList = true;
  await lateList.page.getByRole("button", { name: "刷新电脑列表" }).click();
  await lateList.page.getByRole("button", { name: "关闭切换工作区" }).click();
  await lateList.page.getByLabel("打开账号菜单").click();
  await lateList.page.getByRole("button", { name: "退出登录", exact: true }).click();
  await lateList.page.getByRole("heading", { name: "继续你的工作", exact: true }).waitFor();
  lateList.state.releaseList?.();
  await lateList.page.waitForTimeout(100);
  assert.equal(
    await lateList.page.getByText("我的 MacBook", { exact: true }).count(),
    0,
    "A late directory reply must not restore the signed-out account's computers",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log(
    JSON.stringify(
      {
        ok: true,
        verified: [
          "explicit Cloud selection",
          "ready/offline computers and revoked entries hidden",
          "same-cookie CSRF claim",
          "foreign claim rejected",
          "logout fences late claim",
          "logout fences late directory",
          "explicit Cloud project link opens Cloud",
          "direct project list, local search and safe stop cancellation",
          "project navigation opens computers without project creation",
          "empty account opens security and Passkey settings",
          "empty desktop onboarding",
        ],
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
