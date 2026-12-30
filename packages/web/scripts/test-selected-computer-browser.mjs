/* global window, document */
/** Owned browser verification for Desktop's selected-computer web entry.
 * Account, Passkey and relay replies are fixtures; no real credentials or hosts are used. */
import { workspaceToolSnapshot, exerciseWorkspaceTools } from "./fixtures/workspace-tools.mjs";
import { websiteArtwork } from "./fixtures/website-artwork.mjs";
import assert from "node:assert/strict";
import { browserDeviceResponse } from "./fixtures/browser-device.mjs";
import { createRequire } from "node:module";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated smoke runner");
assert.equal(process.env.CODE_SHELL_TEST_HOME, path.join(process.env.HOME, ".code-shell"));
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(path.join(repo, "packages/desktop/package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
const output = await mkdtemp(path.join(tmpdir(), "codeshell-selected-computer-"));
const bundle = await build({
  stdin: {
    contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {WebsiteEntry} from './WebsiteShell.js';
      window.fixturePasskeys=0;
      Object.defineProperty(navigator,'credentials',{value:{get:async()=>{window.fixturePasskeys++;if(window.fixtureCancel)throw new DOMException('Fixture cancellation','NotAllowedError');const bytes=new Uint8Array([1,2,3]).buffer;return{id:'AQID',rawId:bytes,type:'public-key',response:{authenticatorData:bytes,clientDataJSON:bytes,signature:bytes},getClientExtensionResults:()=>({})}}}});
      createRoot(document.getElementById('root')).render(<WebsiteEntry setupToken=""/>);`,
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
const desktop = await build({
  stdin: {
    contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {DesktopApp} from './DesktopApp.js';
      import {initThemePreference} from './theme.js';
      initThemePreference();
      createRoot(document.getElementById('root')).render(<DesktopApp/>);`,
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
const desktopJS = desktop.outputFiles.find((file) => file.path.endsWith(".js")).text;
const desktopCSS = desktop.outputFiles.find((file) => file.path.endsWith(".css")).text;
const origin = "https://codeshell.site";
const hostId = "11111111-1111-4111-8111-111111111111";
const environmentId = "22222222-2222-4222-8222-222222222222";
const publicOrigin = `https://${hostId}.devices.codeshell.site`;
const account = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  username: "fixture-user",
  displayName: "测试账号",
  role: "member",
};
// Published `cloud.chat` parameters, as the account service offers them: the selected computer
// opens over the account chat. A deployment without chat is covered by WebsiteEntry.test.tsx.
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
const features = {
  "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin: origin } },
  "cloud.chat": { version: 1, enabled: true, params: chatParams },
  "devices.directory": { version: 1, enabled: true },
  "relay.phone": { version: 1, enabled: true },
};
function requestWorkspace(request) {
  return (
    new URL(request.url()).searchParams.get("workspace") ??
    decodeURIComponent(request.headers()["x-codeshell-workspace"] ?? "")
  );
}
const errors = [],
  blocked = [],
  checks = [],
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
try {
  for (const width of [320, 390, 1280]) {
    context = await browser.newContext({
      viewport: { width, height: width === 320 ? 568 : width === 390 ? 844 : 900 },
      colorScheme: width === 390 ? "dark" : "light",
      serviceWorkers: "block",
    });
    const calls = [];
    const targets = [];
    const reads = new Map();
    let rejectLatest;
    const state = { online: true, missing: false };
    await context.routeWebSocket("**/*", (socket) => {
      if (socket.url() === publicOrigin.replace("https:", "wss:") + "/ws") {
        socket.onMessage((frame) => {
          const event = JSON.parse(frame);
          if (event.type === "session.create") {
            targets.push(event.projectId);
            rejectLatest = () =>
              socket.send(
                JSON.stringify({
                  type: "error",
                  clientRequestId: event.clientRequestId,
                  message: "project removed",
                }),
              );
          }
          if (event.type === "auth.device") {
            assert.equal(event.deviceId, "owned-device");
            socket.send(
              JSON.stringify({
                type: "auth.ok",
                sessionRooms: 1,
                host: { environmentId, name: "我的电脑" },
              }),
            );
            if (width !== 320)
              socket.send(
                JSON.stringify({
                  type: "session-v2/rooms/projects/ok",
                  projects: [
                    { id: "project-a", path: "/owned/notes", name: "学习笔记" },
                    { id: "project-b", path: "/owned/design", name: "官网设计" },
                  ],
                }),
              );
          }
        });
        return;
      }
      blocked.push(socket.url());
      socket.close();
    });
    await context.route("**/*", async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      const json = (body, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (url.origin === publicOrigin && url.pathname === "/__relay/claim") {
        assert.equal(request.method(), "GET");
        return route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><h1>Owned full computer workbench</h1>",
        });
      }
      if (url.origin === publicOrigin) {
        if (url.pathname === "/mobile/")
          return route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><link rel="stylesheet" href="/mobile/style.css"><script src="/mobile/desktop.js"></script></html>',
          });
        if (url.pathname === "/mobile/style.css")
          return route.fulfill({ contentType: "text/css", body: desktopCSS });
        if (url.pathname === "/mobile/desktop.js")
          return route.fulfill({ contentType: "text/javascript", body: desktopJS });
        if (url.pathname === "/mobile/assets/ridge-studio.webp")
          return route.fulfill({
            path: path.join(repo, "packages/web/app/public/assets/ridge-studio.webp"),
          });
        if (url.pathname === "/api/v1/relay/session")
          return json({
            active: true,
            accountRelay: true,
            deviceId: "owned-device",
            secretHash: "F".repeat(43),
            expiresAt: Date.now() + 300000,
            accountEntryUrl: origin + "/app",
          });
        if (url.pathname === "/api/v1/desktop/session")
          return json({ authenticated: true, session: { id: "owned-session" } });
        if (url.pathname === "/api/v1/configuration") return json({}, 404);
        const tool = workspaceToolSnapshot(url.pathname, requestWorkspace(request));
        if (tool && request.method() === "GET") {
          reads.set(url.pathname, requestWorkspace(request));
          return json(tool);
        }
      }
      if (url.origin !== origin) {
        blocked.push(url.href);
        return route.abort();
      }
      const artwork = websiteArtwork(request);
      if (artwork) return route.fulfill({ path: artwork });
      calls.push({ path: url.pathname, method: request.method(), body: request.postDataJSON() });
      if (url.pathname === "/fixture.js")
        return route.fulfill({ contentType: "text/javascript", body: js });
      if (url.pathname === "/fixture.css")
        return route.fulfill({ contentType: "text/css", body: css });
      if (url.pathname === "/app")
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script></html>',
        });
      assert.equal(request.headers().authorization, undefined);
      if (url.pathname === "/api/v1/cloud-browser/capabilities")
        return json({
          version: 1,
          mode: "cloud-browser",
          cloudOrigin: origin,
          accountOrigin: origin,
          installationId: environmentId,
        });
      if (url.pathname === "/api/v1/account/status")
        return json({ registrationAllowed: true, githubEnabled: false, features });
      if (url.pathname === "/api/v1/account/web/device")
        return json(browserDeviceResponse(request));
      if (url.pathname === "/api/v1/account/web/session")
        return json({
          authenticated: true,
          csrfToken: "C".repeat(43),
          account,
          session: { id: account.id, expiresAt: Date.now() + 900000 },
          cloudTarget: null,
          overview: {
            account,
            security: { hasPassword: true, githubLinked: false },
            capabilities: { sessions: true, passwordChange: true, admin: false, links: false },
            stats: { activeSessions: 1, loginMethods: 1 },
            features,
          },
        });
      if (url.pathname === "/api/v1/account/web/chat") return json({ dialogs: [], model: null });
      if (url.pathname === "/api/v1/account/web/remote-hosts")
        return json({
          hosts: state.missing
            ? []
            : [
                {
                  hostId,
                  environmentId,
                  publicOrigin,
                  name: "已有聊天的电脑 · 远程工作台",
                  online: state.online,
                  revoked: false,
                },
              ],
        });
      if (url.pathname === "/api/v1/account/web/passkeys/authentication/options") {
        assert.deepEqual(request.postDataJSON(), { purpose: "remote-access", target: hostId });
        return json({
          ceremonyId: "K".repeat(43),
          optionsJSON: {
            rpId: "codeshell.site",
            challenge: "Q".repeat(43),
            userVerification: "required",
          },
        });
      }
      if (url.pathname === "/api/v1/account/web/passkeys/authentication/verify")
        return json({ stepUpToken: "S".repeat(43), expiresAt: Date.now() + 60000 });
      if (url.pathname === `/api/v1/account/web/remote-hosts/${hostId}/client-access`) {
        assert.deepEqual(request.postDataJSON(), {
          client: "browser",
          stepUpToken: "S".repeat(43),
        });
        assert.equal(request.headers()["x-codeshell-csrf"], "C".repeat(43));
        return json({
          hostId,
          publicOrigin,
          claimUrl: `${publicOrigin}/__relay/claim#${"T".repeat(43)}`,
          expiresAt: Date.now() + 60000,
        });
      }
      blocked.push(url.href);
      return route.abort();
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    const entry = `${origin}/app?target=choose&computer=${hostId}`;
    await page.goto(entry);
    // The computer is offered once, inside the modal; the page behind it never repeats it.
    const connectButtons = page.getByRole("button", { name: "使用指纹连接", exact: true });
    const dialog = page.getByRole("dialog", { name: "我的电脑" });
    const connect = dialog.getByRole("button", { name: "使用指纹连接", exact: true });
    await connect.waitFor();
    assert.equal(await connectButtons.count(), 1);
    assert.equal(await connect.isEnabled(), true);
    assert.equal(await dialog.locator("select,textarea").count(), 0);
    await page.getByLabel("任务内容", { exact: true }).evaluate((el) => el.focus());
    assert.equal(
      await dialog.evaluate((el) => el.matches(":modal") && el.contains(document.activeElement)),
      true,
    );
    assert.equal(await page.getByRole("button", { name: "进入云端" }).count(), 0);
    assert.equal(await page.evaluate(() => window.fixturePasskeys), 0);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    await connect.focus();
    assert.equal(await connect.evaluate((node) => node === document.activeElement), true);
    const screenshot = path.join(output, `selected-${width}.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    screenshots.push(screenshot);
    checks.push(`selected-host-layout-${width}`);
    await page.evaluate(() => {
      window.fixtureCancel = true;
    });
    await connect.click();
    await dialog.getByRole("alert").filter({ hasText: "已取消或超时" }).waitFor();
    assert.equal(
      calls.some((call) => call.path.endsWith("/client-access")),
      false,
    );
    await page.evaluate(() => {
      window.fixtureCancel = false;
    });
    await connect.click();
    await page.getByRole("heading", { name: "Owned full computer workbench" }).waitFor();
    assert.equal(page.url(), `${publicOrigin}/__relay/claim#${"T".repeat(43)}`);
    assert.equal(
      calls.some((call) => /projects|chat|sessions/.test(call.path)),
      false,
    );
    checks.push(`passkey-retry-to-full-workbench-${width}`);
    await page.addInitScript(() => {
      window.sawConnectionCard = false;
      new window.MutationObserver(() => {
        if (document.querySelector(".desktop-connection, .shell[data-view=home]"))
          window.sawConnectionCard = true;
      }).observe(document, { childList: true, subtree: true });
    });
    page.setDefaultTimeout(8000);
    await page.goto(publicOrigin + "/mobile/");
    await page
      .locator(
        '.website-workbench-root .shell[data-host="desktop"][data-view="chat"] .studio-landscape[data-ready=true]',
      )
      .waitFor();
    assert.equal(await page.evaluate(() => window.sawConnectionCard), false);
    await page.getByRole("heading", { name: "今天想完成什么？" }).waitFor();
    const backCloud = page.getByRole("button", { name: "返回云端", exact: true });
    await backCloud.waitFor();
    const options = page.locator(".composer .model-choice-trigger span");
    assert.equal(await options.count(), 3);
    assert.deepEqual(
      await options.evaluateAll((labels) =>
        labels
          .filter((label) => label.scrollWidth > label.clientWidth + 1)
          .map((label) => label.textContent),
      ),
      [],
    );

    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    const remoteScreenshot = path.join(output, `remote-${width}.png`);
    await page.screenshot({ path: remoteScreenshot });
    screenshots.push(remoteScreenshot);

    const showRail = async () => {
      if (width < 760) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    };
    const capture = async (label) => {
      const name = path.join(output, "tools-" + label + "-" + width + ".png");
      await page.screenshot({ path: name });
      screenshots.push(name);
    };
    await showRail();
    await capture("nav");
    await exerciseWorkspaceTools(
      page,
      width,
      capture,
      width === 320
        ? undefined
        : async () => {
            const select = page.locator(".desktop-project-trigger:visible select");
            for (const [id, workspace] of [
              ["project-a", "/owned/notes"],
              ["project-b", "/owned/design"],
            ]) {
              if ((await select.inputValue()) === id) continue;
              await Promise.all([
                page.waitForResponse((res) => {
                  const url = new URL(res.url());
                  return (
                    url.pathname === "/api/v1/files" &&
                    requestWorkspace(res.request()) === workspace
                  );
                }),
                select.selectOption(id),
              ]);
              assert.equal(await select.inputValue(), id);
            }
          },
    );
    assert.deepEqual(targets, width === 320 ? [] : ["project-a", "project-b"]);
    assert.equal(await page.getByText(/新会话未建立/).count(), 0);
    for (const tool of ["files", "skills", "panels"])
      assert.equal(reads.get("/api/v1/" + tool), width === 320 ? "" : "/owned/design");
    if (width !== 320) {
      rejectLatest();
      await page.getByText(/新会话未建立/).waitFor();
    }
    checks.push("workspace-tools-" + width);
    const draft = page.getByLabel("任务内容", { exact: true });
    await draft.fill("尚未发送");
    page.once("dialog", (guard) => guard.dismiss());
    await backCloud.click();
    assert.equal(await draft.inputValue(), "尚未发送");
    await draft.fill("");
    await backCloud.click();
    await page.locator('.shell[data-host="cloud-chat"] .cloud-greeting').waitFor();
    assert.equal(page.url(), origin + "/app");
    checks.push(`direct-chat-and-guarded-return-${width}`);
    state.online = false;
    await page.goto(entry);
    await dialog.getByRole("alert").filter({ hasText: "暂时无法连接" }).waitFor();
    assert.equal(await connect.isDisabled(), true);
    assert.equal(await connectButtons.count(), 1);
    checks.push(`offline-no-fallback-${width}`);
    state.missing = true;
    await page.goto(entry);
    await dialog.getByRole("alert").filter({ hasText: "找不到这台电脑" }).waitFor();
    assert.equal(await connectButtons.count(), 0);
    checks.push(`missing-no-fallback-${width}`);
    await context.close();
    context = undefined;
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  const result = { ok: true, checks, screenshots, blocked, errors, output };
  await writeFile(path.join(output, "report.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await context?.close();
  await browser.close();
}
