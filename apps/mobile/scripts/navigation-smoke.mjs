// Exercise the production Expo Web bundle with a paired Host and an account directory.
import { identity, workRead } from "./work-fixture.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const requireDesktop = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
);
const { chromium } = requireDesktop("playwright");
const url = new URL(process.argv[2]);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
  page.setDefaultTimeout(8000);
  const account = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    username: "reader",
    displayName: "测试账号",
    role: "member",
  };
  const hostId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const chat = {
    version: 1,
    enabled: true,
    params: {
      streaming: true,
      stop: true,
      attachments: {
        maxFiles: 4,
        maxBytes: 524288,
        maxTextBytes: 49152,
        textTypes: ["text/plain"],
        imageTypes: ["image/png"],
        imageProviders: ["openai"],
      },
    },
  };
  let entitled = false,
    signedIn = true,
    logoutCount = 0;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let releaseDetail;
  const heldDetail = new Promise((resolve) => {
    releaseDetail = resolve;
  });
  let readingAccount = false;
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url());
    if (path.origin === url.origin && path.pathname.startsWith("/api/v1/")) {
      if (path.pathname.endsWith("/desktop/session")) return route.fulfill({ json: { ok: true } });
      if (path.pathname === "/api/v1/skills/detail") {
        await heldDetail;
        return route.fulfill({
          json: { name: "fixture", content: "项目使用说明", revision: "1", editable: false },
        });
      }
      if (
        path.pathname.startsWith("/api/v1/configuration") ||
        path.pathname.startsWith("/api/v1/usage/")
      ) {
        await held;
        const global = path.pathname.includes("global");
        return route.fulfill({
          json: path.pathname.endsWith("/mimi")
            ? { fields: [] }
            : path.pathname.includes("/usage/")
              ? []
              : {
                  workspace: {
                    settingsScope: global ? "user" : "local",
                    path: global ? "" : "/fixture",
                  },
                  defaults: { permissionMode: "default" },
                  catalog: [],
                  connections: [],
                  plugins: [],
                  skills: [
                    { name: "fixture", description: "测试技能", source: "project", enabled: true },
                  ],
                  mcpServers: [],
                },
        });
      }
      return route.abort();
    }
    if (path.origin === url.origin) return route.continue();
    if (path.origin !== "https://codeshell.site") return route.abort();
    const respond = (json) => route.fulfill({ json });
    switch (path.pathname) {
      case "/api/v1/account/status":
        return respond({ registrationAllowed: false, features: { "cloud.chat": chat } });
      case "/api/v1/account/web/session":
        if (readingAccount) await held;
        return respond(
          signedIn
            ? {
                authenticated: true,
                cloudTarget: null,
                csrfToken: "C".repeat(43),
                account,
                session: { id: account.id, expiresAt: Date.now() + 600000 },
                overview: {
                  account,
                  security: { hasPassword: true, githubLinked: false },
                  capabilities: {
                    sessions: true,
                    passwordChange: true,
                    admin: false,
                    links: false,
                  },
                  stats: { activeSessions: 1, loginMethods: 1 },
                  features: { "cloud.chat": { ...chat, enabled: entitled } },
                },
              }
            : { authenticated: false, refreshRequired: false, cloudTarget: null },
        );
      case "/api/v1/account/web/remote-hosts":
        return respond({
          hosts: [
            {
              hostId,
              environmentId: hostId,
              name: "办公室电脑",
              online: true,
              revoked: false,
              passcodeAvailable: true,
              publicOrigin: "https://" + hostId + ".example.test",
            },
          ],
        });
      case "/api/v1/account/web/chat":
        return respond({ dialogs: [], model: "fixture" });
      case "/api/v1/account/web/logout":
        signedIn = false;
        logoutCount++;
        return respond({ ok: true });
      default:
        return route.abort();
    }
  });
  await page.routeWebSocket("**/ws", (ws) =>
    ws.onMessage((raw) => {
      const event = JSON.parse(raw);
      if (workRead(ws, event)) return;
      const send = (value) => ws.send(JSON.stringify(value));
      if (event.type === "pair.complete")
        send({ type: "pair.ok", device: { id: "phone", name: "Phone" } });
      if (["pair.complete", "auth.device"].includes(event.type))
        send({ type: "auth.ok", ...identity });
      if (event.type === "session.list")
        send({
          type: "session.list.ok",
          sessions: [],
          nextCursor: null,
          requestId: event.requestId,
        });
      if (event.type === "room.projects") send({ type: "room.projects.ok", projects: [] });
    }),
  );
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(url.href);
  await button("扫码或添加直连电脑").click();
  await page.getByText("粘贴配对链接", { exact: true }).click();
  await page
    .getByLabel("配对链接或电脑地址")
    .fill(url.origin + "/mobile?pairing=" + "A".repeat(43));
  await button("连接电脑").click();
  await button("会话与项目").click();
  await page.getByRole("tab", { name: "项目", exact: true }).waitFor();
  for (const name of ["插件", "Skill"])
    assert.equal(await page.getByRole("tab", { name, exact: true }).count(), 0);
  await button("关闭面板").click();
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  // Root entries carry a short summary after the title in their accessible name.
  const entry = (name) => page.getByRole("button", { name: new RegExp("^" + name + "(，|$)") });
  for (const name of ["账号设置", "电脑设置", "项目设置", "手机设置"]) await entry(name).waitFor();
  assert.equal(await entry("全局设置").count(), 0);
  assert.equal(await button("插件").count(), 0);
  const loading = async (name, label = "正在读取电脑设置") => {
    const spinner = page.getByLabel(label, { exact: true });
    await spinner.waitFor();
    if (name === "Mimi" || name === "Skill 说明") await page.waitForTimeout(350);
    const box = await spinner.boundingBox();
    assert.ok(box && box.y > 0 && box.y < 844 / 2, name);
    assert.ok(Math.abs(box.x + box.width / 2 - 195) < 3, name);
    console.log(name, Math.round(box.y));
    if (process.argv[3])
      await page.screenshot({
        animations: "disabled",
        path: process.argv[3] + "/loading-" + name + ".png",
      });
    return Math.round(box.y);
  };
  const subpages = async (parent, names) => {
    const top = await loading(parent);
    for (const name of names) {
      await entry(name).click();
      assert.equal(await loading(parent + "-" + name), top);
      await button("返回上一级设置").click();
    }
  };
  // 电脑设置: computer-wide models, permissions, Mimi and usage; no project extensions.
  await entry("电脑设置").click();
  for (const name of ["模型", "新会话默认权限", "Mimi 设置", "用量"]) await entry(name).waitFor();
  await subpages("电脑", ["模型", "新会话默认权限"]);
  await entry("Mimi 设置").click();
  await loading("Mimi", "正在读取 Mimi 设置");
  await button("关闭面板").last().click();
  await entry("用量").click();
  await loading("用量", "正在读取用量");
  await button("返回上一级设置").click();
  for (const name of ["插件", "Skill", "MCP 服务"]) assert.equal(await entry(name).count(), 0);
  await button("返回上一级设置").click();
  // 项目设置: plugins, Skill, MCP and the project's models.
  await entry("项目设置").click();
  await subpages("项目", ["插件", "Skill", "MCP 服务", "模型"]);
  for (const name of ["Skill", "MCP 服务", "模型"]) await entry(name).waitFor();
  assert.equal(await entry("Mimi 设置").count(), 0);
  await button("返回上一级设置").click();
  // 账号设置 now also holds the current computer and its disconnect action.
  await entry("手机设置").click();
  assert.equal(await page.getByLabel("正在读取电脑设置").count(), 0);
  await button("返回上一级设置").click();
  readingAccount = true;
  await entry("账号设置").click();
  await loading("账号", "正在读取账号设置");
  release();
  await page.getByText("当前电脑", { exact: true }).waitFor();
  await button("断开并忘记这台电脑").waitFor();
  await button("返回").click();
  await entry("项目设置").click();
  await entry("Skill").click();
  await button("查看说明 fixture").click();
  await loading("Skill 说明", "正在读取 Skill 说明");
  releaseDetail();
  await page.getByText("项目使用说明").waitFor();
  await button("关闭").click();
  await button("返回上一级设置").click();
  await button("返回上一级设置").click();
  await entry("账号设置").waitFor();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  await button("会话与项目").click();
  await button("新建会话").click();
  await page.getByText("在这台电脑上运行", { exact: true }).waitFor();
  await button("切换电脑，Studio Mac").click();
  const relay = button("办公室电脑，账号中继，在线");
  await relay.waitFor();
  assert.equal(await button("云端工作区").count(), 0);
  await relay.click();
  await page.getByLabel("电脑口令", { exact: true }).waitFor();
  await button("返回").click();
  entitled = true;
  await button("切换工作区").click();
  await button("云端工作区").click();
  await page.getByText("最近对话", { exact: true }).waitFor();
  await button("切换工作区").click();
  await page.getByRole("button", { name: /直连.*返回工作台/ }).click();
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await entry("账号设置").click();
  await button("注销账号").click();
  await page.getByText("自助注销暂未开放。", { exact: true }).waitFor();
  assert.equal(logoutCount, 0);
  await button("返回账号设置").click();
  await button("退出账号").click();
  await page.getByLabel("用户名", { exact: true }).waitFor();
  assert.equal(logoutCount, 1);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: settings hierarchy, session drawer, direct and relay directory, cloud entitlement, switch back and account actions",
  );
} finally {
  await browser.close();
}
