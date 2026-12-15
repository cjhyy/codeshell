import { identity, workRead } from "./work-fixture.mjs";
// Mimi's briefs and notices open on their own page, apart from her conversation;
// both read the rows of her chat log.
import { pairAsGuest } from "./guest-pairing.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
const shots = process.argv[3];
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
  page.on("pageerror", (e) => errors.push(e.message));
  const now = Date.parse("2026-12-10T10:40:00+08:00");
  await page.clock.setFixedTime(now);
  const row = (seq, at, entry) => ({ kind: "text", ...entry, at, seq, rev: seq });
  const messages = [];
  let notify;
  const entries = [
    row(1, now - 3600_000, {
      id: "notice:n1",
      who: "mimi",
      kind: "notice",
      text: "Codex 那边的测试跑完了，全部通过。",
    }),
    row(2, now - 1800_000, {
      id: "im:wechat:a",
      who: "you",
      text: "记一下明天十点开会",
      from: "wechat",
    }),
    row(3, now - 1799_000, {
      id: "reply:a",
      who: "mimi",
      text: "已经帮你记下了",
      answers: "im:wechat:a",
      delivery: { channel: "wechat", state: "sent" },
    }),
    row(4, now - 60_000, {
      id: "brief:morning:1",
      who: "mimi",
      kind: "notice",
      text: "【早报】\n**昨天做了**\n- 手机会话列表改版\n- 晨报补上昨天的会话",
    }),
    row(5, now - 45_000, { id: "progress", who: "mimi", kind: "progress", text: "我先核对进展。" }),
    row(6, now - 40_000, {
      id: "work",
      who: "mimi",
      kind: "work",
      work: { sessionId: "job", title: "整理移动版清单" },
      text: "核对清单",
    }),
    row(7, now - 30_000, {
      id: "final",
      who: "mimi",
      text: "清单整理好了。",
      attachments: [{ kind: "file", name: "清单.txt", path: "/fixture/list.txt" }],
    }),
    row(8, now - 20_000, { id: "system", who: "system", text: "历史审批记录" }),
    row(9, now - 10_000, {
      id: "log",
      who: "mimi",
      kind: "log",
      text: "内部日志",
      attachments: [{ kind: "file", name: "内部.txt", path: "/fixture/log.txt" }],
    }),
  ];
  const earlier = [];
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url());
    if (path.origin !== url.origin) return route.abort();
    if (path.pathname.endsWith("/mimi") && route.request().method() === "POST") {
      messages.push(route.request().postDataJSON());
      return route.fulfill({ json: { accepted: false } });
    }
    if (path.pathname === "/api/v1/mobile-workbench/mimi")
      return route.fulfill({ json: { sessionId: "pet-1" } });
    if (path.pathname === "/api/v1/mobile-workbench/mimi/chat") {
      const before = Number(path.searchParams.get("beforeSeq")) || 10;
      if (before !== 10) earlier.push(before);
      // More than one page may consist entirely of rows outside chat.
      const start = before === 10 ? 9 : before === 9 ? 8 : 1;
      return route.fulfill({
        json: {
          petSessionId: "pet-1",
          entries: entries.slice(start - 1, before - 1),
          hasMore: start > 1,
        },
      });
    }
    if (path.pathname === "/api/v1/mobile-workbench/external-sessions")
      return route.fulfill({ json: { enabled: false, next: null, sessions: [] } });
    if (path.pathname === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
    if (path.pathname === "/api/v1/panels") return route.fulfill({ json: { panels: [] } });
    return route.continue();
  });
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
    ws.onMessage((data) => {
      const e = JSON.parse(data);
      notify = (method, params) => ws.send(JSON.stringify({ method, params }));
      if (workRead(ws, e, { legacy: true })) return;
      const reply = (type, fields = {}) =>
        ws.send(
          JSON.stringify({ type, requestId: e.requestId, sessionId: e.sessionId, ...fields }),
        );
      switch (e.type) {
        case "pair.complete":
          reply("pair.ok", { device: identity.device });
          break;
        case "auth.device":
          reply("auth.ok", { ...identity, capabilities: {} });
          break;
        case "room.projects":
          reply("room.projects.ok", { projects: [] });
          break;
        case "session.list":
          reply("session.list.ok", {
            sessions: [
              {
                id: "job",
                origin: "desktop",
                cwd: "/fixture",
                title: "整理移动版清单",
                preview: "清单等待复核",
                updatedAt: now,
              },
            ],
            activeSessionId: null,
            nextCursor: null,
          });
          break;
        case "session.history":
          reply("session.history.ok", {
            events: [
              { type: "user_message", text: "看看今天的项目进展" },
              { type: "stream_request_start", turnNumber: 1 },
              {
                type: "tool_use_start",
                toolCall: { id: "read-project", toolName: "Read", args: { path: "notes.md" } },
              },
              {
                type: "tool_result",
                result: { id: "read-project", result: "已读取项目笔记", isError: false },
              },
              { type: "text_delta", text: "我看过项目笔记了。今天的早报里有手机会话列表的进展。" },
              { type: "turn_complete", reason: "completed" },
            ],
          });
          break;
        case "terminal.list":
          reply("terminal.list.ok", { enabled: false, terminals: [] });
          break;
        case "room.list":
          reply("room.list.ok", {
            rooms: [
              {
                id: "room",
                kind: "codex",
                name: "外部检查",
                open: true,
                pendingApprovalIds: ["req"],
              },
            ],
          });
          break;
      }
    }),
  );
  const text = (value) => page.getByText(value, { exact: true }).filter({ visible: true });
  await pairAsGuest(page, url);
  await page.getByRole("tab", { name: "Mimi", exact: true }).click();
  const unread = page.getByRole("button", { name: "Mimi 最近活动，有新内容", exact: true });
  const loadEarlier = page.getByRole("button", { name: "加载更早的消息", exact: true });
  for (let n = 0; n < 2; n++) {
    await unread.or(loadEarlier).first().waitFor();
    // Allow FlatList to auto-page if content measurement has just changed.
    await page.waitForTimeout(300);
    if (await unread.isVisible()) break;
    await loadEarlier.click();
  }
  await unread.waitFor();
  assert.deepEqual(earlier.slice(0, 2), [9, 8]);
  const pet = await unread.boundingBox();
  assert.ok(pet && Math.abs(pet.x + pet.width / 2 - page.viewportSize().width / 2) <= 2);
  const message = page.getByLabel("给 Mimi 发消息");

  // Her reply is in the conversation, with where it came from and went.
  await text("已经帮你记下了").waitFor();
  await text("来自微信").waitFor();
  await text("已发送到微信").waitFor();
  // Nothing of the notices is drawn into her conversation.
  assert.equal(await text("早报").count(), 0);
  assert.equal(
    await page
      .getByText("Codex 那边的测试跑完了", { exact: false })
      .filter({ visible: true })
      .count(),
    0,
  );
  if (shots) await page.screenshot({ path: shots + "/mimi-chat.png" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const progress = await text("我先核对进展。").boundingBox();
  const last = await text("清单整理好了。").boundingBox();
  assert.ok(progress.y < last.y);
  for (const hidden of ["核对清单", "已派出工作", "历史审批记录", "内部日志", "内部.txt"])
    assert.equal(await text(hidden).count(), 0, hidden);
  // Duplicated notifications and a later latest-page read must not duplicate bubbles.
  const replay = entries
    .slice(4, 7)
    .map(({ seq, rev: _rev, ...entry }) => ({ seq, op: "add", entry }));
  notify("mimi/chat.changed", { petSessionId: "pet-1", lines: replay.reverse() });
  notify("agent/approvalRequest", {
    sessionId: "pet-1",
    requestId: "pet-req",
    request: { toolName: "CheckDraft", riskLevel: "low" },
  });
  assert.equal(
    await page
      .getByText(/CheckDraft/)
      .filter({ visible: true })
      .count(),
    0,
  );
  assert.equal(await button("外部检查，查看第 1 项审批").count(), 0);
  assert.equal(await text("CodeShell").count(), 0);
  await message.fill("回来继续问");
  await button("添加附件").click();
  await button("对话附件").waitFor();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.setViewportSize({ width: 320, height: 352 });
  const menuEnd = button("工作进度与晨报");
  await menuEnd.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const action = globalThis.document.querySelector('[aria-label="工作进度与晨报"]');
    const input = globalThis.document.querySelector('[aria-label="给 Mimi 发消息"]');
    const r = action?.getBoundingClientRect();
    return (
      r &&
      r.left >= 0 &&
      r.right <= 320 &&
      r.top >= 0 &&
      r.bottom <= input.getBoundingClientRect().top
    );
  });
  if (shots) await page.screenshot({ path: shots + "/320-mimi-menu.png" });
  await page.keyboard.press("Escape");
  await menuEnd.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 390, height: 844 });
  await button("添加附件").click();
  await button("对话附件").waitFor();
  assert.equal(await button("拍照").count(), 0);
  await page.mouse.click(365, 120);
  await button("对话附件").waitFor({ state: "hidden" });
  await button("添加附件").click();
  await button("对话附件").click();
  await page.getByRole("heading", { name: "对话附件" }).waitFor();
  await text("清单.txt").last().waitFor();
  assert.equal(await text("内部.txt").count(), 0);
  if (shots) {
    await page.waitForTimeout(350);
    await page.screenshot({ path: shots + "/mimi-files.png" });
  }
  await button("关闭面板").click();
  await button("会话与项目").click();
  await button("外部检查，查看第 1 项审批").waitFor();
  await button("关闭面板").click();
  assert.equal(await message.inputValue(), "回来继续问");
  await unread.click();
  await page.getByRole("heading", { name: "晨报与提醒" }).waitFor();
  await text("工作进度").waitFor();
  await button("查看 Mimi 待审批").click();
  await page
    .getByText(/CheckDraft/)
    .filter({ visible: true })
    .waitFor();
  await button("收起 Mimi 待审批").click();
  assert.equal(
    await page
      .getByText(/CheckDraft/)
      .filter({ visible: true })
      .count(),
    0,
  );
  await text("清单等待复核").waitFor();
  await text("Focus").waitFor();
  assert.equal(await text("最近执行").count(), 0);
  assert.equal(await page.getByRole("button", { name: /读取 ×1/ }).count(), 0);
  assert.equal(await button("外部检查，查看第 1 项审批").count(), 0);
  await text("早报").waitFor();
  await text("提醒").waitFor();
  await page.getByText("手机会话列表改版", { exact: false }).waitFor();
  // The receipt is a turn's reply, not a notice.
  assert.equal(
    await page.getByText("已经帮你记下了", { exact: false }).filter({ visible: true }).count(),
    0,
  );
  const titles = await page
    .getByText(/^(早报|提醒)$/)
    .filter({ visible: true })
    .allTextContents();
  assert.deepEqual(titles, ["早报", "提醒"]);
  if (shots) await page.screenshot({ path: shots + "/mimi-notices.png" });
  await page.getByRole("button", { name: "返回 Mimi 对话", exact: true }).click();
  await page.getByRole("button", { name: "Mimi 最近活动", exact: true }).waitFor();
  assert.equal(await message.inputValue(), "回来继续问");
  assert.equal(await text("我先核对进展。").count(), 1);
  assert.equal(await text("清单整理好了。").count(), 1);
  await button("Mimi 最近活动").click();
  await button("问 Mimi 正在跟进什么").click();
  assert.match(await message.inputValue(), /^回来继续问\n.*Focus/);
  assert.equal(messages.length, 0);
  await message.fill("测试未确认的消息");
  await button("发送给 Mimi").click();
  await text("未能确认电脑是否收到消息，请先核对对话。").waitFor();
  if (shots) await page.screenshot({ path: shots + "/mimi-recovery.png" });
  await button("恢复到输入框").click();
  assert.equal(await message.inputValue(), "测试未确认的消息");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message, "测试未确认的消息");
  assert.deepEqual(errors, []);
  console.log("PASS mimi notices");
} finally {
  await browser.close();
}
