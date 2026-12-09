import { pairAsGuest } from "./guest-pairing.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
    timezoneId: "Asia/Singapore",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  const cliRequests = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const sessions = [
    ["session-a", "核对模型清单", "codex", Date.UTC(2026, 11, 1, 5, 4)],
    ["session-b", "讨论方案", "claude-code", Date.UTC(2026, 10, 30, 6, 37)],
    ["session-c", "旧版主机的记录", "codex", undefined],
  ].map(([id, title, provider, lastActivityAt]) => ({
    id,
    title,
    provider,
    cwd: "/repo",
    origin: "desktop",
    updatedAt: Date.now(),
    lastActivityAt,
  }));
  const externalTitle = "独立终端会话";
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url());
    if (path.origin !== url.origin) return route.abort();
    if (path.pathname === "/api/v1/mobile-workbench/recent-sessions") {
      const now = Date.now();
      return route.fulfill({
        json: {
          refreshedAt: now,
          errors: [],
          nativeSessions: [],
          external: {
            sources: { claude: { enabled: true }, codex: { enabled: true } },
            sessions: [
              {
                sessionId: "external",
                source: "claude",
                cwd: "/repo",
                title: externalTitle,
                lastActiveAt: now,
              },
            ],
          },
        },
      });
    }
    if (path.pathname === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
    if (path.pathname === "/api/v1/panels") return route.fulfill({ json: { panels: [] } });
    return route.continue();
  });
  await page.routeWebSocket("**/ws", (ws) =>
    ws.onMessage((data) => {
      const e = JSON.parse(data);
      const reply = (type, fields = {}) =>
        ws.send(
          JSON.stringify({ type, requestId: e.requestId, sessionId: e.sessionId, ...fields }),
        );
      if (e.type.startsWith("ccRoom.") || e.type === "room.list") cliRequests.push(e);
      switch (e.type) {
        case "pair.complete":
          reply("pair.ok", { device: { id: "paired-phone", name: "Phone" } });
          reply("auth.ok", { capabilities: {} });
          break;
        case "room.projects":
          reply("room.projects.ok", { projects: [{ name: "测试项目", path: "/repo" }] });
          break;
        case "session.list":
          reply("session.list.ok", { sessions, activeSessionId: "session-a", nextCursor: null });
          break;
        case "session.history":
          reply("session.history.ok", { events: [] });
          break;
        case "terminal.list":
          reply("terminal.list.ok", { enabled: false, terminals: [] });
          break;
      }
    }),
  );
  const dot = page.getByRole("button", { name: "打开 Dot", exact: true });
  const text = (value) => page.getByText(value, { exact: true }).filter({ visible: true });
  const close = () => page.getByRole("button", { name: "关闭面板", exact: true }).click();
  await pairAsGuest(page, url);
  await text("最近项目").waitFor();
  assert.equal(await dot.count(), 0);
  await text("测试项目").click();
  await text("2026-12-01 13:04").waitFor();
  await text("2026-11-30 14:37").waitFor();
  await text("活动时间未知").waitFor();
  assert.equal(await dot.count(), 0);
  assert.equal(await text(externalTitle).count(), 0);
  for (const title of ["核对模型清单", "讨论方案"]) {
    if (title === "讨论方案") await page.getByRole("button", { name: title, exact: true }).click();
    else await text(title).click();
    await dot.click();
    await page.getByText(" · " + title, { exact: false }).waitFor();
    await text("面板").click();
    await text("这台电脑还没有安装面板。").waitFor();
    await close();
    await page.getByRole("button", { name: "会话与项目", exact: true }).click();
    await page.getByRole("tab", { name: "项目", exact: true }).click();
    // The drawer expands the current project inline.
    const folder = page.getByRole("button", { name: "测试项目", exact: true });
    if (!(await page.getByRole("button", { name: "讨论方案", exact: true }).isVisible()))
      await folder.click();
    await page.getByRole("button", { name: "讨论方案", exact: true }).waitFor();
    if (title === "讨论方案") await close();
  }
  assert.deepEqual(cliRequests, []);
  await page.getByRole("tab", { name: "Mimi", exact: true }).click();
  await page.getByRole("button", { name: "最近活动", exact: true }).click();
  await text(externalTitle).click();
  assert.equal(await dot.count(), 0);
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  assert.equal(await dot.count(), 0);
  assert.deepEqual(errors, []);
  assert.equal(cliRequests.length, 2);
  assert.deepEqual(cliRequests[0], { type: "room.list", includePendingApprovals: true });
  const { requestId, ...opened } = cliRequests[1];
  assert.ok(requestId);
  assert.deepEqual(opened, {
    type: "ccRoom.openSession",
    sessionId: "external",
    cwd: "/repo",
    mode: "default",
    kind: "claude-code",
  });
  console.log(
    "PASS: precise session times, session-bound Dot across providers and external history in Mimi.",
  );
} finally {
  await browser.close();
}
