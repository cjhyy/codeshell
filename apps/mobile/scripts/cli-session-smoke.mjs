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
  const externalRequests = [];
  await page.route("**/api/v1/mobile-workbench/external-sessions?**", (route) => {
    const source = new URL(route.request().url()).searchParams.get("source");
    externalRequests.push(source);
    const now = Date.now();
    const session =
      source === "codex"
        ? { source, sessionId: thread, cwd, title: "Codex 读书笔记", lastActiveAt: now - 60_000 }
        : { source, sessionId: claudeThread, cwd, title: "Claude 最近讨论", lastActiveAt: now };
    return route.fulfill({ json: { enabled: true, sessions: [session], next: null } });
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const externalSwitch = page.getByRole("switch", { name: "外部会话" });
  // External CLI sessions live in the session drawer behind the 外部会话 switch.
  await button("会话与项目").click();
  await externalSwitch.click();
  for (const sort of ["时间", "项目"]) {
    await page.getByRole("tab", { name: sort, exact: true }).click();
    if (sort === "项目" && !(await button("Claude 最近讨论").isVisible()))
      await button("读书会").last().click();
    await button("Claude 最近讨论").click();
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
  // The provider filter narrows the external list to one CLI.
  await page.getByRole("tab", { name: "时间", exact: true }).click();
  await page.getByRole("radio", { name: "Claude Code", exact: true }).click();
  await button("Claude 最近讨论").waitFor();
  assert.equal(await button("Codex 读书笔记").count(), 0);
  await page.getByRole("radio", { name: "Codex", exact: true }).click();
  await button("Codex 读书笔记").waitFor();
  assert.equal(await button("Claude 最近讨论").count(), 0);
  assert.ok(externalRequests.includes("codex") && externalRequests.includes("claude"));
  await button("Codex 读书笔记").click();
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
  await button("Codex 读书笔记").waitFor();
  assert.equal(
    sent.some((event) => event.type === "ccRoom.unsubscribeTranscript" && event.roomId === roomId),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: drawer external-session discovery by time, project and provider, restored the transcript, took over, changed room settings, and sent only to the bound CLI room.",
  );
} finally {
  await browser.close();
}
