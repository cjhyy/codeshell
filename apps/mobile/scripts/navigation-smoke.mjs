// Exercise the production Expo Web bundle with a paired Host and an account directory.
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
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url());
    if (path.origin === url.origin) return route.continue();
    if (path.origin !== "https://codeshell.site") return route.abort();
    const respond = (json) => route.fulfill({ json });
    switch (path.pathname) {
      case "/api/v1/account/status":
        return respond({ registrationAllowed: false, features: { "cloud.chat": chat } });
      case "/api/v1/account/web/session":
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
      const send = (value) => ws.send(JSON.stringify(value));
      if (event.type === "pair.complete")
        send({ type: "pair.ok", device: { id: "phone", name: "Phone" } });
      if (["pair.complete", "auth.device"].includes(event.type)) send({ type: "auth.ok" });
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
  // 电脑设置: computer-wide models, permissions, Mimi and usage; no project extensions.
  await entry("电脑设置").click();
  for (const name of ["模型", "新会话默认权限", "Mimi 设置", "用量"]) await entry(name).waitFor();
  for (const name of ["插件", "Skill", "MCP 服务"]) assert.equal(await entry(name).count(), 0);
  await button("返回上一级设置").click();
  // 项目设置: plugins, Skill, MCP and the project's models.
  await entry("项目设置").click();
  await entry("插件").click();
  await button("返回上一级设置").click();
  for (const name of ["Skill", "MCP 服务", "模型"]) await entry(name).waitFor();
  assert.equal(await entry("Mimi 设置").count(), 0);
  await button("返回上一级设置").click();
  // 账号设置 now also holds the current computer and its disconnect action.
  await entry("账号设置").click();
  await page.getByText("当前电脑", { exact: true }).waitFor();
  await button("断开并忘记这台电脑").waitFor();
  await button("返回").click();
  await entry("账号设置").waitFor();
  await button("切换工作区").click();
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
