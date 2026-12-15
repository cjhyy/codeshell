import { identity, workRead } from "./work-fixture.mjs";
// Run against the exported phone app with a paired fixture Host.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pairAsGuest } from "./guest-pairing.mjs";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    viewport: { width: process.env.MOBILE_COMPOSER_WIDTH === "320" ? 320 : 390, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  const errors = [],
    requests = [],
    creations = [],
    opens = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const day = 86400000,
    start = Date.UTC(2026, 11, 8);
  const nativeNames = [
    "核对移动端布局",
    "整理发布笔记",
    "权限选项",
    "切换电脑设计",
    "测试扫码配对",
    "梳理项目列表",
    "字体设置",
  ];
  const native = nativeNames
    .map((title, i) => ({
      id: "n" + i,
      title,
      cwd: "/work/code",
      provider: i % 2 ? "codex" : "claude-code",
      lastActivityAt: start - i * day,
      preview: [
        "列表改成两行预览后，长消息会在第二行末尾截断，不会把整行撑高。",
        "已经把发布笔记按模块整理好了，等你确认。",
      ][i],
      updatedAt: start + day,
      origin: "desktop",
    }))
    .reverse();
  const other = {
    id: "other",
    title: "想法草稿",
    cwd: "",
    updatedAt: start + day,
    origin: "desktop",
  };
  const proj = { id: "code", name: "codeshell", path: "/work/code" };
  let room,
    legacy = false;
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await page.route("**/api/v1/desktop/session", (r) => r.fulfill({ json: { ok: true } }));
  await page.route("**/api/v1/mobile-workbench/external-sessions?**", (r) => {
    if (legacy) return r.fulfill({ status: 404, json: { error: "未找到此能力" } });
    const params = new URL(r.request().url()).searchParams;
    const source = params.get("source"),
      older = params.has("before");
    requests.push([source, older]);
    const title =
      source === "codex" ? (older ? "上周的 Codex 讨论" : "检查 iPhone 配对") : "Claude 独立会话";
    return r.fulfill({
      json: {
        enabled: true,
        sessions: [
          {
            source,
            sessionId: older ? "older-cli" : "cli",
            title,
            cwd: proj.path,
            lastActiveAt: older ? start - 10 * day : start + day,
          },
        ],
        next: source === "codex" && !older ? { source, before: start + day, skipped: 1 } : null,
      },
    });
  });
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      if (workRead(ws, e, { legacy: true })) return;
      const reply = (type, fields = {}) =>
        ws.send(
          JSON.stringify({ type, requestId: e.requestId, sessionId: e.sessionId, ...fields }),
        );
      if (e.type === "pair.complete") {
        reply("pair.ok", { device: identity.device });
      }
      if (e.type === "auth.device") {
        reply("auth.ok", { ...identity, capabilities: { roomCreate: 1 } });
      }
      if (e.type === "room.projects")
        reply("room.projects.ok", {
          projects: [proj, { id: "books", name: "读书笔记", path: "/books" }],
        });
      if (e.type === "session.list")
        reply("session.list.ok", {
          sessions: e.cursor
            ? [
                {
                  ...other,
                  id: "older",
                  title: "旧版项目讨论",
                  cwd: proj.path,
                  lastActivityAt: start - 11 * day,
                },
              ]
            : [other, ...native],
          nextCursor: e.cursor ? null : "page2",
        });
      if (e.type === "room.list") reply("room.list.ok", { rooms: room ? [room] : [] });
      if (e.type === "room.create") {
        creations.push([e.kind, e.cwd, e.permissionMode]);
        if (creations.length === 1) {
          reply("room.error", { message: "测试启动失败" });
          return;
        }
        room = {
          id: "new-" + e.kind,
          name: e.kind,
          kind: e.kind,
          cwd: e.cwd,
          open: true,
          observing: false,
          permissionMode: e.permissionMode ?? "default",
          createdAt: start,
          lastActiveAt: start,
        };
        reply("room.list.ok", { rooms: [room] });
        reply("room.opened", {
          roomId: room.id,
          status: "running",
          permissionMode: room.permissionMode,
        });
      }
      if (e.type === "room.history")
        reply("room.history.ok", {
          roomId: e.roomId,
          messages: [],
          latestSeq: 0,
          page: { snapshotId: "history", throughSeq: 0, complete: true },
        });
      if (e.type === "ccRoom.openSession") {
        opens.push(e);
        room = {
          id: "cli-room",
          name: "检查 iPhone 配对",
          cwd: e.cwd,
          kind: e.kind,
          sessionId: e.sessionId,
          observing: true,
          open: true,
          permissionMode: "default",
        };
        reply("ccRoom.opened", { roomId: room.id, status: "observing", permissionMode: "default" });
      }
      if (e.type === "ccRoom.subscribeTranscript")
        reply("ccRoom.transcriptSubscribed", {
          active: true,
          roomId: room.id,
          roomCursor: 0,
          messages: [{ role: "assistant", text: "外部历史已恢复" }],
        });
    }),
  );
  const button = (name) => page.getByRole("button", { name, exact: true });
  const tab = (name) => page.getByRole("tab", { name, exact: true });
  const filter = (name) => page.getByRole("radio", { name, exact: true });
  await pairAsGuest(page, url);
  await button("会话与项目").click();
  await button("新建会话").click();
  if (process.env.DRAWER_SCREENSHOTS) {
    await button("新建 Codex 会话").last().waitFor();
    await page.screenshot({
      animations: "disabled",
      path: join(process.env.DRAWER_SCREENSHOTS, "phone-new-sessions.png"),
    });
  }
  await button("新建 Codex 会话").click();
  await filter("读书笔记").click();
  if (process.env.DRAWER_SCREENSHOTS)
    await page.screenshot({
      animations: "disabled",
      path: join(process.env.DRAWER_SCREENSHOTS, "phone-codex-location.png"),
    });
  assert.equal(await page.getByText("Studio Mac · 读书笔记", { exact: true }).count(), 1);
  await filter("codeshell").click();
  await page.getByText("Studio Mac · codeshell", { exact: true }).waitFor();
  await filter("读书笔记").click();
  await page.getByText("Studio Mac · 读书笔记", { exact: true }).waitFor();
  // roomCreate only declares creation, not an allowed set of privilege overrides.
  assert.equal(await filter("工作区读写").count(), 0);
  assert.equal(await filter("完全访问").count(), 0);
  await button("在电脑上启动").click();
  await page.getByRole("alert").filter({ hasText: "测试启动失败" }).last().waitFor();
  await button("在电脑上启动").click();
  await page.getByLabel("消息输入框").waitFor();
  await page.getByLabel("返回会话列表").click();
  await button("新建会话").waitFor();
  assert.deepEqual(creations, Array(2).fill(["codex", "/books", "default"]));
  await tab("时间").waitFor();
  await button("想法草稿").waitFor();
  // The newest message shows under the title, without a "项目#" prefix.
  await page.getByText("已经把发布笔记按模块整理好了，等你确认。", { exact: true }).waitFor();
  assert.equal(await page.getByText("codeshell#", { exact: false }).count(), 0);
  const rowOrder = () =>
    page.getByRole("button").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("aria-label")));
  let order = await rowOrder();
  assert.ok(order.indexOf(nativeNames[0]) < order.indexOf(nativeNames[6]));
  assert.ok(order.indexOf(nativeNames[6]) < order.indexOf("想法草稿"));
  assert.deepEqual(requests, []);
  await tab("项目").click();
  await button("codeshell").last().click();
  await button(nativeNames[4]).waitFor();
  assert.equal(await button(nativeNames[5]).count(), 0);
  await button("新建会话").click();
  await button("新建 Claude Code 会话").last().click();
  assert.ok(await filter("codeshell").isChecked());
  await button("在电脑上启动").tap();
  await page.getByLabel("消息输入框").waitFor();
  await page.getByLabel("返回会话列表").click();
  assert.deepEqual(creations.at(-1), ["claude-code", proj.path, "default"]);
  await button("codeshell").last().click();
  await button(nativeNames[4]).waitFor();
  if (process.env.DRAWER_SCREENSHOTS)
    await page.screenshot({
      animations: "disabled",
      path: join(process.env.DRAWER_SCREENSHOTS, "phone-session-projects.png"),
    });
  await button("codeshell，加载更多").click();
  await button(nativeNames[6]).waitFor();
  await button("codeshell，加载更多").click();
  await button("旧版项目讨论").waitFor();
  await button("codeshell").last().click();
  assert.equal(await button(nativeNames[0]).count(), 0);
  await button("codeshell").last().click();
  await tab("时间").click();
  // CodeShell's own sessions stay CodeShell's whichever CLI runs them.
  await page.setViewportSize({ width: 320, height: 640 });
  for (const name of ["全部", "CodeShell", "Claude Code", "Codex"]) {
    const bounds = await filter(name).boundingBox();
    assert.ok(
      bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.height >= 44,
      name,
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await filter("CodeShell").click();
  await button(nativeNames[0]).waitFor();
  await button(nativeNames[1]).waitFor();
  assert.deepEqual(requests, []);
  // A CLI filter lists only sessions started outside CodeShell, and turns them on.
  await filter("Codex").click();
  await button("检查 iPhone 配对").waitFor();
  assert.ok(await page.getByRole("switch", { name: "外部会话" }).isChecked());
  assert.equal(await button(nativeNames[1]).count(), 0);
  assert.equal(await button(nativeNames[0]).count(), 0);
  assert.deepEqual(requests, [["codex", false]]);
  await button("加载更多会话").click();
  await button("上周的 Codex 讨论").waitFor();
  order = await rowOrder();
  assert.ok(order.indexOf("检查 iPhone 配对") < order.indexOf("上周的 Codex 讨论"));
  if (process.env.DRAWER_SCREENSHOTS)
    await page.screenshot({
      animations: "disabled",
      path: join(process.env.DRAWER_SCREENSHOTS, "phone-session-codex.png"),
    });
  await button("检查 iPhone 配对").click();
  await page.getByText("外部历史已恢复", { exact: true }).waitFor();
  assert.deepEqual(
    opens.map((e) => [e.kind, e.sessionId, e.cwd]),
    [["codex", "cli", proj.path]],
  );
  await page.getByLabel("返回会话列表").click();
  await button("检查 iPhone 配对").waitFor();
  await filter("Claude Code").click();
  await button("Claude 独立会话").waitFor();
  assert.equal(await button("检查 iPhone 配对").count(), 0);
  await page.getByRole("switch", { name: "外部会话" }).click();
  assert.equal(await button("Claude 独立会话").count(), 0);
  assert.equal(await button("换电脑").count(), 0);
  legacy = true;
  await page.route("**/api/v1/mobile-workbench/recent-sessions", (r) =>
    r.fulfill({
      json: {
        external: {
          sources: { claude: { enabled: true }, codex: { enabled: false } },
          sessions: [
            {
              source: "claude",
              sessionId: "recent-old",
              cwd: "/work/code",
              title: "旧版电脑最近会话",
              lastActiveAt: start,
            },
          ],
        },
      },
    }),
  );
  await filter("全部").click();
  await page.getByRole("switch", { name: "外部会话" }).click();
  await button("旧版电脑最近会话").waitFor();
  await page.getByText("此电脑仅提供近 24 小时的外部会话。", { exact: true }).waitFor();
  await page.getByText("Codex 外部会话在电脑上未开启。", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS: chronological order, inline project expansion and paging, CodeShell and external provider filters, scoped CLI open and return, separate Codex and Claude Code launch actions with project selection and retry.",
  );
} finally {
  await browser.close();
}
