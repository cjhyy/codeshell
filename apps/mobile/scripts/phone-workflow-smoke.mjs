import { identity, workRead } from "./work-fixture.mjs";
// Exercise the guest, project selection and permission flows against the exported mobile app.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { choosePairingImage, guestResponse } from "./guest-pairing.mjs";
const requireDesktop = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
);
const { chromium } = requireDesktop("playwright");
const url = new URL(process.argv[2]);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const text = (name) => page.getByText(name, { exact: true }).filter({ visible: true });
  const host = "http://127.0.0.1:9201";
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin === "https://codeshell.site") return guestResponse(route);
    if (u.origin === host) return route.fulfill({ status: 200, body: "ok" });
    if (u.origin === url.origin) return route.continue();
    return route.abort();
  });
  let mode = "default";
  await page.route("**/api/v1/desktop/session", (r) => r.fulfill({ json: { ok: true } }));
  await page.route("**/api/v1/configuration**", (r) => {
    const path = new URL(r.request().url()).pathname;
    const global = path.includes("/global");
    if (r.request().method() === "PUT") {
      assert.equal(path, "/api/v1/configuration/global/permissions");
      mode = r.request().postDataJSON().mode;
    }
    return r.fulfill({
      json: {
        workspace: { path: global ? "" : "/notes", settingsScope: global ? "user" : "local" },
        defaults: { permissionMode: mode },
        plugins: [],
        skills: [],
        catalog: [],
        mcpServers: [],
        connections: [],
      },
    });
  });
  const sessions = [
    { id: "plain", cwd: "", title: "独立的讨论" },
    { id: "loose", cwd: "/tmp/loose", title: "目录外的讨论" },
    { id: "notes", cwd: "/notes/ideas", title: "文件夹里的讨论" },
  ].map((s) => ({ ...s, origin: "desktop", updatedAt: 1 }));
  const project = { id: "notes-project", path: "/notes", name: "写作笔记" };
  const creations = [];
  let connections = 0;
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    connections++;
    const send = (e) => ws.send(JSON.stringify(e));
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      const creation = creations.find((_, index) => e.params?.sessionId === "new-" + (index + 1));
      if (
        workRead(ws, e, {
          fresh: !!creation,
          projectId: creation?.projectId === null ? "session-v2:unassigned" : project.id,
          cwd: project.path,
        })
      )
        return;
      if (e.type === "pair.complete") send({ type: "pair.ok", device: identity.device });
      if (e.type === "auth.device") send({ type: "auth.ok", ...identity });
      if (e.type === "session.list")
        send({ type: "session.list.ok", requestId: e.requestId, nextCursor: null, sessions });
      if (e.type === "room.projects") send({ type: "room.projects.ok", projects: [project] });
      if (e.type === "session.history")
        send({
          type: "session.history.ok",
          sessionId: e.sessionId,
          requestId: e.requestId,
          events: [],
        });
      if (e.type === "session.create") {
        creations.push(e);
        send({
          type: "chat.accepted",
          clientRequestId: e.clientRequestId,
          sessionId: "new-" + creations.length,
          projectId: e.projectId,
          ...(e.projectId && { rootId: "notes-root" }),
          cwd: e.projectId ? project.path : null,
        });
        send({ type: "permission.mode", sessionId: "new-" + creations.length, mode });
      }
    });
  });
  await page.goto(url.href);
  await text("账号登录").waitFor();
  await button("注册新账号").click();
  await text("注册 CodeShell 账号").waitFor();
  await page.evaluate((origin) => {
    globalThis.localStorage.setItem("app.lastHost", origin);
    globalThis.localStorage.setItem(
      "app.recentDirectComputers",
      JSON.stringify([{ origin, name: "旧电脑" }]),
    );
  }, host);
  await page.reload();
  await text("账号登录").waitFor();
  // The loaded icon font must not add a glyph to this button's accessible name.
  await page.waitForFunction(() =>
    [...globalThis.document.fonts].some(
      (font) => font.family.toLowerCase().includes("feather") && font.status === "loaded",
    ),
  );
  await button("跳过登录，扫码直连").click();
  assert.equal(await button("云端工作区").count(), 0);
  await choosePairingImage(page, "https://example.test/__relay/claim/native#" + "B".repeat(43));
  await text("图片中没有可用的电脑配对二维码。").waitFor();
  assert.equal(connections, 0);
  await button("取消").click();
  const otherAddresses = page.getByRole("button", { name: /其他地址|暂不可达的地址/ });
  if (!(await text("旧电脑").isVisible())) await otherAddresses.click();
  const bounds = await text("旧电脑").boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const x = bounds.x + Math.min(150, bounds.width - 4),
    y = bounds.y + bounds.height / 2;
  for (let i = 0; i < 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: i === 0 ? "touchStart" : "touchMove",
      touchPoints: [{ x: x - i * 12, y }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await button("删除地址").click();
  await page.waitForFunction(
    () =>
      globalThis.localStorage.getItem("app.lastHost") === null &&
      globalThis.localStorage.getItem("app.recentDirectComputers") === "[]",
  );
  await choosePairingImage(page, url.origin + "/mobile?pairing=" + "A".repeat(43));
  await text("工作台").waitFor();
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  const entry = (name) => page.getByRole("button", { name: new RegExp("^" + name + "(，|$)") });
  // A project's settings only switch between projects; computer-wide defaults
  // live under 电脑设置.
  await entry("项目设置").click();
  await button("切换项目").click();
  await page.getByRole("radio", { name: /写作笔记/ }).waitFor();
  assert.equal(await page.getByRole("radio", { name: /全局设置|电脑设置/ }).count(), 0);
  await button("关闭面板").last().click();
  await button("返回上一级设置").click();
  await entry("电脑设置").click();
  assert.equal(await button("切换电脑").count(), 0);
  await page.getByRole("button", { name: /新会话默认权限/ }).click();
  await page.getByRole("radio", { name: "自动接受编辑" }).click();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  await button("会话与项目").click();
  await page.getByRole("tab", { name: "项目", exact: true }).click();
  await button("无项目").click();
  await button("独立的讨论").waitFor();
  await button("目录外的讨论").waitFor();
  assert.equal(await button("文件夹里的讨论").count(), 0);
  await button("新建会话").click();
  await button("新建 CodeShell 会话").click();
  await page.getByLabel("消息输入框").waitFor();
  await text("无项目").waitFor();
  assert.equal(creations[0].projectId, null);
  assert.equal(mode, "acceptEdits");
  assert.equal(creations[0].inheritDesktopPermission, true);
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  await button("会话与项目").click();
  await button("新建会话").click();
  await button("新建 CodeShell 会话").click();
  await text("新建 CodeShell 会话").waitFor();
  await button("写作笔记，/notes").click();
  await text("项目 · 写作笔记").waitFor();
  assert.equal(creations[1].projectId, project.id);
  assert.equal(creations[1].inheritDesktopPermission, true);
  await button("会话与项目").click();
  await button("新建会话").click();
  await button("选择新会话项目").click();
  await page.getByRole("radio", { name: /写作笔记/ }).click();
  await button("新建 CodeShell 会话").click();
  await page.getByLabel("消息输入框").waitFor();
  assert.equal(creations.length, 3);
  assert.equal(creations[2].projectId, project.id);
  assert.equal(creations[2].inheritDesktopPermission, true);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: login and registration, guest QR restriction, scanner image import and QR decoding, swipe removal, unassigned sessions, creation scope and default permissions.",
  );
} finally {
  await browser.close();
}
