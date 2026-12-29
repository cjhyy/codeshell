/** Production account settings and Desktop authorization UI with a real virtual
 * authenticator. Account/GitHub responses are owned fixtures, never live accounts. */
import assert from "node:assert/strict";
import { browserDeviceResponse } from "./fixtures/browser-device.mjs";
import { createRequire } from "node:module";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { passkeyBrowserFixture } from "./fixtures/passkey-browser.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated smoke runner");
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(path.join(repo, "packages/desktop/package.json"));
const { build } = require("esbuild"),
  { chromium } = require("playwright");
const output = await mkdtemp(path.join(tmpdir(), "codeshell-passkeys-"));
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
const origin = "https://codeshell.site",
  accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  rootId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const hostId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  requestId = "Q".repeat(43),
  bootstrap = "B".repeat(43),
  csrf = "C".repeat(43);
const features = {
  "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin: origin } },
};
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
});
const errors = [],
  blocked = [],
  screenshots = [];
let context;
async function mount({
  github = false,
  initial = "/settings/account/security",
  width = 1280,
  registrationOutcome = "success",
  failListAfterSave = false,
  remoteRequestStatus = 200,
} = {}) {
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  const passkeys = passkeyBrowserFixture(origin, accountId);
  const calls = [],
    state = {
      passkeys: [],
      signedIn: true,
      bootstrapVerified: false,
      githubStarted: false,
      githubMode: "",
      linked: github,
      listFailures: 0,
    };
  const account = {
    id: accountId,
    username: "fixture-user",
    displayName: "测试账号",
    role: "member",
  };
  const overview = () => ({
    account,
    security: { hasPassword: !github, githubLinked: state.linked },
    capabilities: { sessions: true, passwordChange: !github, admin: false, links: false },
    stats: { activeSessions: 1, loginMethods: 1 },
    features,
  });
  await context.routeWebSocket("**/*", (socket) => {
    blocked.push(socket.url());
    socket.close();
  });
  await context.route("**/*", async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      body = request.postDataJSON();
    const json = (value, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (
      url.origin === "https://github.com" &&
      url.pathname === "/login/oauth/authorize" &&
      state.githubStarted
    )
      return route.fulfill({
        contentType: "text/html",
        body: "<h1>Owned GitHub identity verification</h1>",
      });
    if (url.origin !== origin) {
      blocked.push(url.href);
      return route.abort();
    }
    calls.push({ path: url.pathname, method: request.method(), body });
    assert.equal(request.headers().authorization, undefined);
    if (
      url.pathname.startsWith("/api/v1/account/web/") &&
      url.pathname !== "/api/v1/account/web/session"
    )
      assert.equal(request.headers()["x-codeshell-csrf"], csrf);
    if (
      [
        "/settings/account/security",
        "/settings/account/connections",
        "/remote-access",
        "/login",
      ].includes(url.pathname)
    )
      return route.fulfill({
        contentType: "text/html",
        body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script>',
      });
    if (url.pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: js });
    if (url.pathname === "/fixture.css")
      return route.fulfill({ contentType: "text/css", body: css });
    if (url.pathname === "/favicon.ico") return route.fulfill({ status: 204 });
    if (url.pathname === "/api/v1/account/status")
      return json({ registrationAllowed: true, githubEnabled: true, features });
    if (url.pathname === "/api/v1/cloud-browser/capabilities")
      return json({
        version: 1,
        mode: "cloud-browser",
        cloudOrigin: origin,
        accountOrigin: origin,
        installationId: hostId,
      });
    if (url.pathname === "/api/v1/account/web/device") return json(browserDeviceResponse(request));
    if (url.pathname === "/api/v1/account/web/session")
      return json({
        authenticated: state.signedIn,
        refreshRequired: false,
        cloudTarget: {
          enabled: true,
          cloudOrigin: origin,
          accountOrigin: origin,
          installationId: hostId,
        },
        ...(state.signedIn
          ? {
              account,
              session: { id: rootId, expiresAt: Date.now() + 900000 },
              csrfToken: csrf,
              overview: overview(),
            }
          : {}),
      });
    if (url.pathname === "/api/v1/account/web/overview") return json(overview());
    if (url.pathname === "/api/v1/account/web/logout") {
      state.signedIn = false;
      return json({ ok: true });
    }
    if (url.pathname === "/api/v1/account/web/passkeys") {
      if (state.listFailures > 0) {
        state.listFailures--;
        return json({ error: "owned_list_unavailable" }, 503);
      }
      return json({ passkeys: state.passkeys, bootstrap: { password: !github, github } });
    }
    if (url.pathname === "/api/v1/account/web/passkeys/bootstrap/password") {
      if (body.currentPassword !== "fixture-account-password")
        return json({ error: "invalid_credentials" }, 401);
      state.bootstrapVerified = true;
      return json({ bootstrapProof: bootstrap, expiresAt: Date.now() + 60000 });
    }
    if (url.pathname === "/api/v1/account/web/github/start") {
      if (body.mode === "link") passkeys.consume(body.stepUpToken, "github-link", accountId);
      else {
        assert.equal(github, true);
        assert.equal(body.mode, "passkey-bootstrap");
      }
      state.githubStarted = true;
      state.githubMode = body.mode;
      return json({
        receipt: "G".repeat(43),
        expiresAt: Date.now() + 60000,
        pollIntervalMs: 1000,
        authorizationUrl: `https://github.com/login/oauth/authorize?scope=read:user&code_challenge_method=S256&code_challenge=${body.codeChallenge}`,
      });
    }
    if (url.pathname === "/api/v1/account/web/github/poll") {
      assert.equal(state.githubStarted, true);
      assert.match(body.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
      if (state.githubMode === "link") {
        state.linked = true;
        return json({ linked: true, account });
      }
      state.bootstrapVerified = true;
      return json({ bootstrapProof: bootstrap, expiresAt: Date.now() + 60000 });
    }
    if (url.pathname === "/api/v1/account/web/github/cancel") return json({ cancelled: true });
    if (url.pathname === "/api/v1/account/web/passkeys/authentication/options")
      return json(passkeys.options(body));
    if (url.pathname === "/api/v1/account/web/passkeys/authentication/verify")
      return json(passkeys.verify(body));
    if (url.pathname === "/api/v1/account/web/passkeys/registration/options") {
      if (state.passkeys.length) passkeys.consume(body.stepUpToken, "passkey-add", accountId);
      else {
        assert.equal(state.bootstrapVerified, true);
        assert.equal(body.bootstrapProof, bootstrap);
        state.bootstrapVerified = false;
      }
      return json(passkeys.registrationOptions(body.name));
    }
    if (url.pathname === "/api/v1/account/web/passkeys/registration/verify") {
      const result = await passkeys.register(body);
      if (registrationOutcome === "reject")
        return json({ error: "passkey_verification_failed" }, 401);
      state.passkeys.push(result.passkey);
      if (registrationOutcome === "unconfirmed")
        return json({ error: "owned_response_unavailable" }, 503);
      if (failListAfterSave) state.listFailures++;
      return json(result);
    }
    if (url.pathname.startsWith("/api/v1/account/web/passkeys/") && request.method() === "DELETE") {
      const id = url.pathname.split("/").at(-1);
      passkeys.consume(body.stepUpToken, "passkey-delete", id);
      assert.ok(state.passkeys.length > 1);
      state.passkeys = state.passkeys.filter((key) => key.id !== id);
      return json({ ok: true });
    }
    if (url.pathname === "/api/v1/account/web/remote-access/request") {
      assert.equal(url.searchParams.get("request"), requestId);
      if (remoteRequestStatus !== 200)
        return json({ error: "remote_access_expired" }, remoteRequestStatus);
      return json({
        deviceName: "随身 MacBook",
        target: { hostId, environmentId: hostId, name: "家里的工作电脑" },
        expiresAt: Date.now() + 600000,
      });
    }
    if (url.pathname === "/api/v1/account/web/remote-access/approve") {
      passkeys.consume(body.stepUpToken, "desktop-remote-access", requestId);
      assert.equal(body.request, requestId);
      return json({ approved: true });
    }
    if (url.pathname === "/api/v1/account/web/remote-access/deny") {
      assert.deepEqual(body, { request: requestId });
      return json({ denied: true });
    }
    blocked.push(url.href);
    return route.abort();
  });
  await context.addInitScript(() => {
    globalThis.__ownedPasskeyGetCount = 0;
    const originalGet = globalThis.navigator.credentials.get.bind(globalThis.navigator.credentials);
    globalThis.navigator.credentials.get = (...args) => {
      globalThis.__ownedPasskeyGetCount++;
      return originalGet(...args);
    };
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  const authenticator = await passkeys.install(page);
  page.setDefaultTimeout(10000);
  await page.goto(origin + initial);
  return { page, calls, state, authenticator };
}
async function screenshot(page, name) {
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
  );
  const file = path.join(output, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  screenshots.push(file);
}
try {
  let f = await mount();
  let settings = f.page.getByRole("region", { name: "Passkey", exact: true });
  await settings.getByText("所属账号：测试账号（@fixture-user）", { exact: true }).waitFor();
  await settings
    .getByText("尚未添加 Passkey。首次添加需要重新验证账号身份。", { exact: true })
    .waitFor();
  assert.equal(
    f.calls.some((call) => call.path.endsWith("/registration/options")),
    false,
  );
  await settings.getByLabel("验证账号密码", { exact: true }).fill("wrong-password-value");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByRole("alert").filter({ hasText: "当前账号密码不正确" }).waitFor();
  assert.equal(await settings.getByLabel("验证账号密码", { exact: true }).inputValue(), "");
  assert.equal(
    f.calls.some((call) => call.path.endsWith("/registration/options")),
    false,
  );
  await settings.getByLabel("验证账号密码", { exact: true }).fill("fixture-account-password");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByRole("button", { name: "移除", exact: true }).waitFor();
  assert.equal(
    await settings.getByRole("button", { name: "移除", exact: true }).isDisabled(),
    true,
  );
  await screenshot(f.page, "passkey-settings-desktop");
  await f.page.reload();
  await settings.getByText("我的 Passkey", { exact: true }).waitFor();
  assert.equal(f.state.passkeys.length, 1, "A full page reload reads the saved server credential");
  await settings.getByLabel("Passkey 名称", { exact: true }).fill("备用 Passkey");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByText("备用 Passkey", { exact: true }).waitFor();
  assert.equal(
    f.calls.filter((call) => call.path.endsWith("/bootstrap/password")).length,
    2,
    "Existing keys cannot use password bootstrap",
  );
  await settings.getByRole("button", { name: "移除", exact: true }).first().click();
  await settings.getByText("Passkey 已移除。", { exact: true }).waitFor();
  // DELETE confirms removal before the refreshed list arrives.
  await settings.getByText("备用 Passkey", { exact: true }).waitFor();
  const remaining = settings.getByRole("button", { name: "移除", exact: true });
  assert.equal(await remaining.count(), 1);
  assert.equal(await remaining.isDisabled(), true);
  await f.page.setViewportSize({ width: 390, height: 900 });
  await screenshot(f.page, "passkey-settings-mobile");
  await f.authenticator.cdp.send("WebAuthn.setAutomaticPresenceSimulation", {
    authenticatorId: f.authenticator.authenticatorId,
    enabled: false,
  });
  const verifyCount = f.calls.filter((call) => call.path.endsWith("/authentication/verify")).length;
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByRole("button", { name: "取消", exact: true }).click();
  await settings.getByText("已取消，可重新发起。", { exact: true }).waitFor();
  assert.equal(
    f.calls.filter((call) => call.path.endsWith("/authentication/verify")).length,
    verifyCount,
  );
  await f.authenticator.cdp.send("WebAuthn.setAutomaticPresenceSimulation", {
    authenticatorId: f.authenticator.authenticatorId,
    enabled: true,
  });
  await f.page.goto(origin + "/settings/account/connections");
  await f.page.getByRole("button", { name: "关联 GitHub 登录身份", exact: true }).click();
  await f.page.getByText("已关联", { exact: true }).waitFor();

  f = await mount({ registrationOutcome: "reject", width: 390 });
  settings = f.page.getByRole("region", { name: "Passkey", exact: true });
  await settings.getByLabel("验证账号密码", { exact: true }).fill("fixture-account-password");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByRole("alert").filter({ hasText: "Passkey 验证未通过" }).waitFor();
  assert.equal(f.calls.filter((call) => call.path.endsWith("/registration/verify")).length, 1);
  assert.equal(f.calls.filter((call) => call.path.endsWith("/session")).length, 1);
  assert.equal(f.state.signedIn, true);
  assert.equal(f.state.passkeys.length, 0);
  assert.equal(await f.page.getByRole("heading", { name: "登录", exact: true }).count(), 0);
  assert.equal(await settings.getByRole("status").filter({ hasText: "已保存到此账号" }).count(), 0);
  await settings.getByText("系统中可能保留了尚未关联此账号的凭据。", { exact: false }).waitFor();
  await screenshot(f.page, "passkey-rejected-after-system-verification");
  await settings.getByRole("button", { name: "重试读取", exact: true }).click();
  await settings
    .getByText("尚未添加 Passkey。首次添加需要重新验证账号身份。", { exact: true })
    .waitFor();
  assert.equal(await settings.getByRole("alert").count(), 0);

  f = await mount({ failListAfterSave: true });
  settings = f.page.getByRole("region", { name: "Passkey", exact: true });
  await settings.getByLabel("验证账号密码", { exact: true }).fill("fixture-account-password");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings.getByRole("alert").filter({ hasText: "未能读取最新 Passkey 列表" }).waitFor();
  await settings.getByRole("status").filter({ hasText: "Passkey 已保存到此账号" }).waitFor();
  assert.equal(await settings.getByText("尚未添加 Passkey。", { exact: false }).count(), 0);
  assert.equal(f.state.passkeys.length, 1);
  await screenshot(f.page, "passkey-saved-list-retry");
  await settings.getByRole("button", { name: "重试读取", exact: true }).click();
  await settings.getByText("我的 Passkey", { exact: true }).waitFor();
  assert.equal(await settings.getByRole("alert").count(), 0);
  assert.equal(f.calls.filter((call) => call.path.endsWith("/registration/verify")).length, 1);

  f = await mount({ registrationOutcome: "unconfirmed" });
  settings = f.page.getByRole("region", { name: "Passkey", exact: true });
  await settings.getByLabel("验证账号密码", { exact: true }).fill("fixture-account-password");
  await settings.getByRole("button", { name: "添加 Passkey", exact: true }).click();
  await settings
    .getByRole("alert")
    .filter({ hasText: "尚未确认 Passkey 已保存到此账号" })
    .waitFor();
  assert.equal(await settings.getByRole("status").filter({ hasText: "已保存到此账号" }).count(), 0);
  await settings.getByRole("button", { name: "重试读取", exact: true }).click();
  await settings.getByText("我的 Passkey", { exact: true }).waitFor();
  assert.equal(f.calls.filter((call) => call.path.endsWith("/registration/verify")).length, 1);

  f = await mount({ github: true });
  await f.page.getByRole("button", { name: "通过 GitHub 验证并添加", exact: true }).click();
  await f.page.getByRole("button", { name: "创建 Passkey", exact: true }).waitFor();
  await f.page.bringToFront();
  await f.page.getByRole("button", { name: "创建 Passkey", exact: true }).click();
  await f.page.getByRole("button", { name: "移除", exact: true }).waitFor();
  assert.equal(
    f.calls.some(
      (call) =>
        call.path.includes("/login") ||
        (call.path === "/api/v1/account/web/session" && call.method === "POST"),
    ),
    false,
  );

  f = await mount({ initial: `/remote-access?request=${requestId}`, width: 390 });
  await f.page.getByText("家里的工作电脑", { exact: true }).waitFor();
  assert.equal(
    f.calls.some((call) => call.method === "POST" && call.path !== "/api/v1/account/web/device"),
    false,
  );
  await screenshot(f.page, "desktop-remote-access-mobile");
  await f.page.getByRole("button", { name: "用 Passkey 确认连接", exact: true }).click();
  await f.page.getByRole("heading", { name: "已确认远程访问", exact: true }).waitFor();
  assert.equal(f.page.url(), `${origin}/remote-access?request=${requestId}`);
  assert.equal(
    await f.page.evaluate(() => globalThis.localStorage.length + globalThis.sessionStorage.length),
    0,
  );
  f = await mount({ initial: `/remote-access?request=${requestId}` });
  await f.page.getByRole("button", { name: "取消连接", exact: true }).click();
  await f.page.getByRole("heading", { name: "已取消远程访问", exact: true }).waitFor();
  assert.equal(
    f.calls.some((call) => call.path.includes("/passkeys/")),
    false,
  );
  for (const remoteRequestStatus of [404, 401]) {
    f = await mount({
      initial: `/remote-access?request=${requestId}`,
      width: remoteRequestStatus === 404 ? 390 : 1280,
      remoteRequestStatus,
    });
    await f.page.getByRole("heading", { name: "连接请求已失效", exact: true }).waitFor();
    await f.page.getByRole("alert").filter({ hasText: "已失效，或不属于当前账号" }).waitFor();
    await f.page.getByText("测试账号", { exact: true }).waitFor();
    assert.equal(
      await f.page.getByRole("button", { name: "重试读取请求", exact: true }).count(),
      0,
    );
    assert.equal(
      await f.page.getByRole("button", { name: "用 Passkey 确认连接", exact: true }).count(),
      0,
    );
    assert.equal(
      await f.page.getByRole("link", { name: "在新页面设置 Passkey", exact: true }).count(),
      0,
    );
    const recovery = f.page.getByRole("link", { name: "打开电脑列表", exact: true });
    assert.equal(await recovery.getAttribute("href"), "/app?target=choose");
    assert.equal(await recovery.getAttribute("target"), "_blank");
    assert.equal(
      await f.page.getByRole("button", { name: "换个账号登录", exact: true }).count(),
      1,
    );
    assert.equal(await f.page.getByRole("heading", { name: "登录", exact: true }).count(), 0);
    assert.equal(f.state.signedIn, true);
    assert.equal(f.calls.filter((call) => call.path.endsWith("/session")).length, 1);
    assert.equal(f.calls.filter((call) => call.path.endsWith("/remote-access/request")).length, 1);
    assert.equal(
      f.calls.some(
        (call) =>
          (call.method === "POST" && call.path !== "/api/v1/account/web/device") ||
          call.path.includes("/passkeys/"),
      ),
      false,
    );
    assert.equal(await f.page.evaluate(() => globalThis.__ownedPasskeyGetCount), 0);
    await screenshot(f.page, `desktop-remote-access-ended-${remoteRequestStatus}`);
  }
  f = await mount({
    initial: `/remote-access?request=${requestId}&redirect=https://outside.invalid`,
  });
  await f.page.getByRole("heading", { name: "远程访问链接无效", exact: true }).waitFor();
  assert.equal(
    f.calls.some((call) => call.path.includes("/remote-access/")),
    false,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log(
    JSON.stringify(
      {
        ok: true,
        checks: [
          "password bootstrap required",
          "real registration",
          "Passkey ownership is visible",
          "business 401 preserves login and original rejection without replay",
          "saved credential survives list failure with explicit retry",
          "unconfirmed save never claims success and can reconcile the server list",
          "existing-key UV add/delete",
          "last-key protection",
          "cancel ceremony",
          "independent GitHub bootstrap",
          "GitHub association requires existing Passkey UV",
          "native remote target + UV",
          "deny without UV",
          "ended native requests offer recovery without retry, logout or Passkey prompt",
          "invalid route refused",
        ],
        screenshots,
      },
      null,
      2,
    ),
  );
} catch (cause) {
  console.error(
    "Visible fixture errors:",
    await context?.pages()[0]?.getByRole("alert").allTextContents(),
  );
  throw cause;
} finally {
  await context?.close();
  await browser.close();
}
