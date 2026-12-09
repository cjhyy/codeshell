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
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  const errors = [],
    requests = [],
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
  await page.routeWebSocket("**/ws", (ws) =>
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      const reply = (type, fields = {}) =>
        ws.send(
          JSON.stringify({ type, requestId: e.requestId, sessionId: e.sessionId, ...fields }),
        );
      if (e.type === "pair.complete") {
        reply("pair.ok", { device: { id: "phone", name: "Phone" } });
        reply("auth.ok");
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
  await tab("时间").waitFor();
  await button("想法草稿").waitFor();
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
  await filter("Codex").click();
  await button(nativeNames[1]).waitFor();
  assert.equal(await button(nativeNames[0]).count(), 0);
  await page.getByRole("switch", { name: "外部会话" }).click();
  await button("检查 iPhone 配对").waitFor();
  assert.deepEqual(requests, [["codex", false]]);
  await button("加载更多会话").click();
  await button("上周的 Codex 讨论").waitFor();
  order = await rowOrder();
  assert.ok(order.indexOf("检查 iPhone 配对") < order.indexOf(nativeNames[1]));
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
    "PASS: chronological order, inline project expansion and paging, native and external provider filters, scoped CLI open and return.",
  );
} finally {
  await browser.close();
}
