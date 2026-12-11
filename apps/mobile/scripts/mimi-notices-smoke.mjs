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
  const now = Date.now();
  const row = (seq, at, entry) => ({ kind: "text", ...entry, at, seq, rev: seq });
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
  ];
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url());
    if (path.origin !== url.origin) return route.abort();
    if (path.pathname === "/api/v1/mobile-workbench/mimi")
      return route.fulfill({ json: { sessionId: "pet-1" } });
    if (path.pathname === "/api/v1/mobile-workbench/mimi/chat")
      return route.fulfill({ json: { petSessionId: "pet-1", entries, hasMore: false } });
    if (path.pathname === "/api/v1/mobile-workbench/external-sessions")
      return route.fulfill({ json: { enabled: false, next: null, sessions: [] } });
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
      switch (e.type) {
        case "pair.complete":
          reply("pair.ok", { device: { id: "paired-phone", name: "Phone" } });
          reply("auth.ok", { capabilities: {} });
          break;
        case "room.projects":
          reply("room.projects.ok", { projects: [] });
          break;
        case "session.list":
          reply("session.list.ok", { sessions: [], activeSessionId: null, nextCursor: null });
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
          reply("room.list.ok", { rooms: [] });
          break;
      }
    }),
  );
  const text = (value) => page.getByText(value, { exact: true }).filter({ visible: true });
  await pairAsGuest(page, url);
  await page.getByRole("tab", { name: "Mimi", exact: true }).click();
  const unread = page.getByRole("button", { name: "Mimi 最近活动，有新内容", exact: true });
  await unread.waitFor();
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
  await message.fill("回来继续问");
  await unread.click();
  await page.getByRole("heading", { name: "晨报与提醒" }).waitFor();
  await text("最近执行").waitFor();
  await page.getByRole("button", { name: /读取 ×1/ }).waitFor();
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
  assert.deepEqual(errors, []);
  console.log("PASS mimi notices");
} finally {
  await browser.close();
}
