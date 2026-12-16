// Drive production Session v2 reads through a socket loss, a late output and a fresh JS app.
import { identity, workRead } from "./work-fixture.mjs";
import { pairAsGuest } from "./guest-pairing.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
const width = process.env.MOBILE_COMPOSER_WIDTH === "390" ? 390 : 320;
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    viewport: { width, height: 768 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(10000);
  const events = [],
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const sessions = ["甲项目讨论", "乙项目讨论"].map((title, i) => ({
    id: "s" + i,
    title,
    cwd: "/fixture",
    origin: "desktop",
    updatedAt: Date.now() - i,
  }));
  const content = [
    ["session_user_message", "整理资料"],
    ["text_delta", "正在整理"],
  ];
  const longReply = [
    ...Array.from({ length: 70 }, (_, i) => ["assistant_message", "历史条目 " + i]),
    ["assistant_message", "另一个会话的回复"],
  ];
  let socket,
    generation = 0,
    active = true,
    pause = false,
    late;
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await page.route("**/api/v1/desktop/session", (r) => r.fulfill({ json: { ok: true } }));
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    const send = (event) => ws.send(JSON.stringify(event));
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      if (e.type === "pair.complete") return send({ type: "pair.ok", device: identity.device });
      if (e.type === "auth.device") {
        socket = ws;
        generation++;
        return send({ type: "auth.ok", ...identity, capabilities: { goalControls: 1 } });
      }
      events.push({ ...e, generation });
      const reply = (type, rest) =>
        send({ type, requestId: e.requestId, sessionId: e.sessionId, ...rest });
      if (e.type === "session.list")
        return reply("session.list.ok", { sessions, nextCursor: null });
      if (e.type === "room.projects")
        return reply("room.projects.ok", {
          projects: [{ id: "atlas", name: "资料", path: "/fixture" }],
        });
      if (e.type === "room.list") return reply("room.list.ok", { rooms: [] });
      if (e.type === "goal.get")
        return reply("goal.state", {
          ok: true,
          goal:
            e.sessionId === "s0"
              ? { goalId: "g", revision: 3, objective: "核对资料", paused: false }
              : null,
        });
      if (e.type !== "session.v2.read") return;
      const read = () =>
        workRead(ws, e, {
          content:
            e.params.sessionId === "s1"
              ? longReply
              : content.slice(0, e.params.through ? Number(e.params.through.slice(1)) : undefined),
          active,
        });
      if (e.method === "session-v2/sessions/readOutput" && e.params.sessionId === "s0" && pause) {
        late = read;
        pause = false;
        return;
      }
      read();
    });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const see = (text) => page.getByText(text, { exact: true }).waitFor();
  const show = async (i) => {
    await button("会话与项目").click();
    await button(sessions[i].title).click();
  };
  const screenshot = (name) =>
    page.screenshot({
      path: join(process.argv[3], width + "-recovery-" + name + ".png"),
      animations: "disabled",
    });
  await pairAsGuest(page, url);
  await show(0);
  await see("正在整理");
  content.push(["text_delta", "第一章"]);
  await see("正在整理第一章");
  await socket.close();
  content.push(["text_delta", "，已补齐"]);
  await see("正在整理第一章，已补齐");
  assert.equal(generation, 2);
  assert.ok(events.some((e) => e.generation === 2 && e.params?.after === "c3"));
  await screenshot("stream");
  pause = true;
  for (let i = 0; i < 100 && !late; i++) await page.waitForTimeout(50);
  assert.ok(late);
  await show(1);
  await see("另一个会话的回复");
  // The running turn began outside the latest 64 frames.
  const otherReads = () => events.filter((e) =>
    e.method === "session-v2/sessions/readOutput" && e.params.sessionId === "s1");
  assert.deepEqual(otherReads()[0].params.history, {});
  await button("停止").waitFor();
  await page.getByTestId("work-session-transcript").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new globalThis.Event("scroll"));
  });
  await button("加载较早记录").click();
  await see("历史条目 0");
  assert.ok(otherReads().some((e) => e.params.history?.before === "c7"));
  await button("回到最新消息").click();
  await see("另一个会话的回复");
  const final = "甲会话恢复完成";
  active = false;
  content.push(["assistant_message", final], ["turn_complete", final]);
  late();
  // A live-only update arrives without another journal entry.
  await button("停止").waitFor({ state: "hidden" });
  await see("另一个会话的回复");
  assert.equal(await page.getByText(final).count(), 0);
  await screenshot("switch");
  await show(0);
  await see(final);
  await see("🎯 核对资料");
  await page.reload();
  await button("跳过登录，扫码直连").click();
  await page.getByRole("button", { name: /其他地址|暂不可达的地址/ }).click();
  await page.getByText("Studio Mac", { exact: true }).first().click();
  await button("会话与项目").waitFor();
  if (!(await page.getByText(final, { exact: true }).isVisible())) await show(0);
  await see(final);
  await see("🎯 核对资料");
  assert.equal(await page.getByText(final, { exact: true }).count(), 1);
  const coldRead = events.find(
    (e) => e.generation >= 3 && e.method === "session-v2/sessions/readOutput" &&
      e.params.sessionId === "s0",
  );
  assert.deepEqual(coldRead?.params.history, {});
  assert.equal(coldRead.params.through, undefined);
  assert.equal(coldRead.params.after, undefined);
  assert.equal(
    events.filter((e) => e.method === "session-v2/sessions/submitInput" || e.type === "chat.send")
      .length,
    0,
  );
  assert.deepEqual(errors, []);
  await screenshot("cold");
  console.log(
    "PASS: V2 live deltas, offline catch-up, late prior session, latest page on cold start, restored Goal and zero writes.",
  );
} finally {
  await browser.close();
}
