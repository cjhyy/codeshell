import { identity, workRead } from "./work-fixture.mjs";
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
    viewport: { width: process.env.MOBILE_COMPOSER_WIDTH === "320" ? 320 : 390, height: 844 },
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
  let cliRoom;
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url());
    if (path.origin !== url.origin) return route.abort();
    if (path.pathname === "/api/v1/mobile-workbench/external-sessions") {
      const source = path.searchParams.get("source");
      return route.fulfill({
        json: {
          enabled: true,
          next: null,
          sessions:
            source === "claude"
              ? [
                  {
                    sessionId: "external",
                    source,
                    cwd: "/repo",
                    title: externalTitle,
                    lastActiveAt: Date.now(),
                  },
                ]
              : [],
        },
      });
    }
    if (path.pathname === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
    if (path.pathname === "/api/v1/panels") return route.fulfill({ json: { panels: [] } });
    return route.continue();
  });
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
    ws.onMessage((data) => {
      const e = JSON.parse(data);
      if (workRead(ws, e, { legacy: true })) return;
      const reply = (type, fields = {}) =>
        ws.send(
          JSON.stringify({ type, requestId: e.requestId, sessionId: e.sessionId, ...fields }),
        );
      if (e.type.startsWith("ccRoom.") || e.type === "room.list") cliRequests.push(e);
      switch (e.type) {
        case "pair.complete":
          reply("pair.ok", { device: identity.device });
          break;
        case "auth.device":
          reply("auth.ok", { ...identity, capabilities: {} });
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
        case "room.list":
          reply("room.list.ok", { rooms: cliRoom ? [cliRoom] : [] });
          break;
        case "ccRoom.openSession":
          cliRoom = {
            id: "cli-room",
            name: externalTitle,
            cwd: e.cwd,
            kind: e.kind,
            sessionId: e.sessionId,
            observing: true,
            open: true,
            permissionMode: "default",
          };
          reply("ccRoom.opened", {
            roomId: cliRoom.id,
            status: "observing",
            permissionMode: "default",
          });
          break;
        case "ccRoom.subscribeTranscript":
          reply("ccRoom.transcriptSubscribed", {
            active: true,
            roomId: cliRoom.id,
            roomCursor: 0,
            messages: [{ role: "assistant", text: "外部历史已恢复" }],
          });
          break;
      }
    }),
  );
  const dot = page.getByRole("button", { name: "打开 Dot", exact: true });
  const text = (value) => page.getByText(value, { exact: true }).filter({ visible: true });
  const close = () => page.getByRole("button", { name: "关闭面板", exact: true }).click();
  await pairAsGuest(page, url);
  await text("最近项目").waitFor();
  const projectThreads = page.getByRole("button", { name: "测试项目的最近会话", exact: true });
  await page.getByRole("button", { name: /^讨论方案/ }).waitFor();
  await projectThreads.click();
  assert.equal(await page.getByRole("button", { name: /^讨论方案/ }).count(), 0);
  await projectThreads.click();
  await page.getByRole("button", { name: "在测试项目中新建会话" }).click();
  await page.getByRole("button", { name: "新建 Codex 会话" }).waitFor();
  await close();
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
    if (!(await page.getByRole("button", { name: /^讨论方案/ }).isVisible())) await folder.click();
    await page.getByRole("button", { name: /^讨论方案/ }).waitFor();
    if (title === "讨论方案") await close();
  }
  // The shared read-only browser now requests a catalog on connect and on
  // entering /repo. Neither Dot nor the drawer may open or subscribe to a CLI.
  const catalog = { type: "room.list", includePendingApprovals: true };
  assert.deepEqual(cliRequests, [catalog, catalog]);
  assert.deepEqual(
    cliRequests.filter((e) => e.type.startsWith("ccRoom.")),
    [],
  );
  // External CLI history is reached from the session drawer, not Mimi.
  await page.getByRole("button", { name: "会话与项目", exact: true }).click();
  await page.getByRole("tab", { name: "时间", exact: true }).click();
  await page.getByRole("switch", { name: "外部会话" }).click();
  await page.getByRole("radio", { name: "Claude Code", exact: true }).click();
  await page.getByRole("button", { name: externalTitle, exact: true }).click();
  const back = page.getByLabel("返回会话列表");
  await back.waitFor();
  await page.getByText("外部历史已恢复", { exact: true }).last().waitFor();
  // No native control is advertised by this independent external room.
  assert.equal(await page.getByRole("button", { name: "子代理", exact: true }).count(), 0);
  assert.equal(await page.getByLabel("引导子代理").count(), 0);
  assert.equal(await page.getByText("停止子代理", { exact: true }).count(), 0);
  // Dot is bound to native sessions; a CLI room does not offer it.
  assert.equal(await dot.count(), 0);
  await back.click();
  await page.getByRole("switch", { name: "外部会话" }).waitFor();
  await close();
  await page.getByRole("tab", { name: "Mimi", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "最近活动", exact: true }).count(), 0);
  assert.equal(await dot.count(), 0);
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  assert.equal(await dot.count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(cliRequests[0], { type: "room.list", includePendingApprovals: true });
  const openRequests = cliRequests.filter((e) => e.type === "ccRoom.openSession");
  assert.equal(openRequests.length, 1);
  const { requestId, type, sessionId, cwd, view, kind } = openRequests[0];
  assert.ok(requestId);
  // Opening history must preserve the running CLI room’s permission mode.
  assert.equal("mode" in openRequests[0], false);
  assert.deepEqual(
    { type, sessionId, cwd, view, kind },
    {
      type: "ccRoom.openSession",
      sessionId: "external",
      cwd: "/repo",
      view: true,
      kind: "claude-code",
    },
  );
  console.log(
    "PASS: precise session times, session-bound Dot across providers and external history opened from the session drawer.",
  );
} finally {
  await browser.close();
}
