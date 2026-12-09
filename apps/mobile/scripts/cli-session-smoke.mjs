import { pairAsGuest } from "./guest-pairing.mjs";
// Run against a production Expo Web export served on loopback.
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
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8_000);
  const sent = [];
  const errors = [];
  const cwd = "/fixture/library";
  const thread = "codex-test-thread";
  const roomId = "codex-fixture-room";
  const modelKey = "codex/fixture";
  let room;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  const claudeThread = "claude-recent-thread";
  await page.route("**/api/v1/desktop/session", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/v1/mobile-workbench/recent-sessions", (route) => {
    const now = Date.now();
    return route.fulfill({
      json: {
        nativeSessions: [],
        errors: [],
        refreshedAt: now,
        external: {
          refreshedAt: now,
          sinceDays: 1,
          sources: { claude: { enabled: true }, codex: { enabled: true } },
          sessions: [
            {
              source: "claude",
              sessionId: claudeThread,
              cwd,
              title: "Claude 最近讨论",
              lastActiveAt: now,
            },
          ],
        },
      },
    });
  });
  await page.routeWebSocket("**/ws", (ws) => {
    const send = (value) => ws.send(JSON.stringify(value));
    ws.onMessage((payload) => {
      const event = JSON.parse(payload);
      sent.push(event);
      const reply = (type, fields = {}) =>
        send({
          type,
          requestId: event.requestId,
          roomId: event.roomId,
          sessionId: event.sessionId,
          ...fields,
        });
      switch (event.type) {
        case "pair.complete":
          send({ type: "pair.ok", device: { id: "phone", name: "Phone" } });
          send({ type: "auth.ok", capabilities: { ccRoomModelSelection: 1 } });
          break;
        case "auth.device":
          send({ type: "auth.ok", capabilities: { ccRoomModelSelection: 1 } });
          break;
        case "room.projects":
          reply("room.projects.ok", { projects: [{ id: "library", path: cwd, name: "读书会" }] });
          break;
        case "session.list":
          reply("session.list.ok", { sessions: [], nextCursor: null });
          break;
        case "ccRoom.probe":
          reply("ccRoom.probe.ok", { kind: event.kind, available: true });
          break;
        case "ccRoom.listSessions": {
          const list = (kind) =>
            reply("ccRoom.listSessions.ok", {
              cwd,
              kind,
              sessions: [
                {
                  sessionId: kind === "codex" ? thread : "claude-test-thread",
                  cwd,
                  firstMessage: kind === "codex" ? "Codex 读书笔记" : "Claude 读书笔记",
                  lastModified: 0,
                },
              ],
            });
          assert.equal(event.cwd, cwd);
          list(event.kind);
          if (event.kind === "codex") list("claude-code");
          break;
        }
        case "room.list":
          reply("room.list.ok", { rooms: room ? [room] : [] });
          break;
        case "ccRoom.openSession":
          if (event.sessionId === claudeThread) {
            assert.equal(event.kind, "claude-code");
            assert.equal(event.cwd, cwd);
            room = {
              id: "claude-room",
              name: "Claude 最近讨论",
              cwd,
              kind: event.kind,
              sessionId: claudeThread,
              observing: true,
              open: true,
              permissionMode: "default",
            };
            reply("ccRoom.opened", {
              roomId: room.id,
              status: "observing",
              permissionMode: "default",
            });
            break;
          }
          assert.equal(event.sessionId, thread);
          assert.equal(event.cwd, cwd);
          assert.equal(event.kind, "codex");
          if (!room || room.id !== roomId)
            room = {
              id: roomId,
              name: "Codex 读书笔记",
              cwd,
              kind: "codex",
              sessionId: thread,
              observing: true,
              open: true,
              permissionMode: "default",
              modelKey: null,
            };
          else {
            assert.equal(event.roomId, roomId);
            if ("modelKey" in event) room.modelKey = event.modelKey;
            else room.permissionMode = event.mode;
          }
          reply("ccRoom.opened", {
            roomId,
            status: room.observing ? "observing" : "running",
            permissionMode: room.permissionMode,
            modelKey: room.modelKey,
          });
          break;
        case "ccRoom.subscribeTranscript":
          reply("ccRoom.transcriptSubscribed", {
            active: true,
            roomCursor: 0,
            messages: [
              ...(event.sessionId === thread
                ? Array.from({ length: 30 }, (_, index) => ({
                    role: "user",
                    text: "近期记录 " + index,
                  }))
                : []),
              { role: "user", text: "之前的讨论" },
              { role: "assistant", text: "**记录已恢复**" },
            ],
            totalCount: event.sessionId === thread ? 33 : 2,
            startIndex: event.sessionId === thread ? 1 : 0,
            hasMore: event.sessionId === thread,
          });
          break;
        case "ccRoom.readHistory":
          assert.equal(event.before, 1);
          reply("ccRoom.readHistory.ok", {
            before: 1,
            startIndex: 0,
            totalCount: 33,
            hasMore: false,
            messages: [{ role: "user", text: "最早的记录" }],
          });
          break;
        case "room.history":
          reply("room.history.ok", {
            messages: [],
            latestSeq: 0,
            page: { snapshotId: "fixture-room-history", throughSeq: 0, complete: true },
          });
          break;
        case "ccRoom.takeOver":
          assert.equal(event.roomId, roomId);
          assert.equal(event.sessionId, thread);
          room.observing = false;
          reply("ccRoom.opened", { status: "running", permissionMode: "default", modelKey: null });
          break;
        case "runtime.models":
          reply("runtime.models.ok", {
            models: [
              {
                key: modelKey,
                label: "Codex Fixture",
                provider: "codex",
                kind: "codex",
                maxContextTokens: 20_000,
              },
            ],
          });
          break;
        case "room.send":
          reply("room.accepted", { clientMessageId: event.clientMessageId, attachments: [] });
          break;
      }
    });
  });
  await pairAsGuest(page, url);
  await page.getByRole("tab", { name: "Mimi", exact: true }).click();
  await page.getByRole("button", { name: "最近活动" }).click();
  for (const sort of ["按时间", "按项目"]) {
    await page.getByRole("tab", { name: sort }).click();
    await page.getByRole("button", { name: /Claude 最近讨论/ }).click();
    await page.getByText("记录已恢复", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("消息输入框").isEditable(), false);
    await page.getByLabel("返回会话列表").click();
  }
  assert.equal(
    sent.filter((e) => e.type === "ccRoom.openSession" && e.sessionId === claudeThread).length,
    2,
  );
  assert.equal(
    sent.some((e) => e.type === "ccRoom.listSessions"),
    false,
  );
  await page.getByRole("button", { name: "浏览更多 CLI 历史会话" }).click();
  await page.getByRole("radio", { name: "读书会" }).click();
  await page.getByText("Claude 读书笔记", { exact: true }).waitFor();
  await page.getByRole("radio", { name: "Codex", exact: true }).click();
  await page.getByText("Codex 读书笔记", { exact: true }).click();
  await page
    .getByText("记录已恢复", { exact: true })
    .waitFor()
    .catch(async (error) => {
      console.error({
        sent: sent.map(({ type, kind, roomId, sessionId, cwd }) => ({
          type,
          kind,
          roomId,
          sessionId,
          cwd,
        })),
        body: (await page.locator("body").innerText()).slice(0, 600),
        errors,
      });
      throw error;
    });
  assert.equal(await page.getByLabel("消息输入框").isEditable(), false);
  assert.equal(sent.filter((event) => event.type === "room.send").length, 0);

  const transcript = page.getByText("记录已恢复", { exact: true });
  const scrollBox = await transcript.evaluateHandle((node) => {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (
        el.scrollHeight > el.clientHeight &&
        ["auto", "scroll"].includes(getComputedStyle(el).overflowY)
      )
        return el;
    }
    throw new Error("Missing scrollable transcript");
  });
  for (let step = 0; step < 20 && !sent.some((e) => e.type === "ccRoom.readHistory"); step++) {
    await scrollBox.evaluate((el) => el.scrollBy(0, el.clientHeight * 0.8));
    await page.waitForTimeout(100);
  }
  await page
    .getByText("最早的记录", { exact: true })
    .waitFor()
    .catch(async (e) => {
      console.error(
        sent.filter((x) => x.type.includes("History") || x.type.includes("ranscript")),
        await scrollBox.evaluate((el) => [
          el.scrollTop,
          el.scrollHeight,
          el.clientHeight,
          el.innerText.slice(-200),
        ]),
      );
      throw e;
    });
  assert.equal(sent.filter((event) => event.type === "ccRoom.readHistory").length, 1);

  await page.getByRole("button", { name: "继续对话 / 接管" }).click();
  await page.getByRole("button", { name: "确认接管" }).click();
  await page.getByRole("button", { name: "下条消息的模型" }).click();
  await page.getByRole("radio", { name: "Codex Fixture" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "权限模式" }).click();
  await page.getByRole("radio", { name: "工作区读写" }).click();

  await page.getByRole("button", { name: "关闭" }).click();

  await page.getByLabel("消息输入框").fill("继续整理讨论");
  await page.getByLabel("发送", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="消息输入框"]')?.value === "",
  );
  const turns = sent.filter((event) => event.type === "room.send");
  assert.deepEqual(
    turns.map(({ roomId: id, text }) => [id, text]),
    [[roomId, "继续整理讨论"]],
  );
  assert.equal(
    sent.some((event) => event.type === "chat.send"),
    false,
  );
  const settings = sent.filter(
    (event) => event.type === "ccRoom.openSession" && event.roomId === roomId,
  );
  assert.deepEqual(
    settings.map(({ mode, modelKey: key }) => [mode, key]),
    [
      ["default", modelKey],
      ["acceptEdits", undefined],
    ],
  );
  await page.getByLabel("返回会话列表").click();
  await page.getByRole("button", { name: "浏览更多 CLI 历史会话" }).waitFor();
  assert.equal(
    sent.some((event) => event.type === "ccRoom.unsubscribeTranscript" && event.roomId === roomId),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: phone scoped CLI discovery, restored the transcript, took over, changed room settings, and sent only to the bound CLI room.",
  );
} finally {
  await browser.close();
}
