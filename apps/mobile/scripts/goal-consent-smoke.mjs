import { identity, workRead } from "./work-fixture.mjs";
// Run against an Expo web export of the React Native workbench.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pairAsGuest } from "./guest-pairing.mjs";

const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.origin !== url.origin) return route.abort();
    if (target.pathname === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
    return route.continue();
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const sessions = [
    { id: "goal-session", title: "Codex 目标夹具", provider: "codex" },
    { id: "other-session", title: "另一会话", provider: "openai" },
  ].map((row) => ({ ...row, cwd: "/fixture", origin: "desktop", updatedAt: Date.now() }));
  const replies = [];
  const committed = [];
  const unexpected = [];
  let connection;
  let selected;
  let connections = 0;
  let consent;
  const state = (selection = selected, question = consent ?? null) =>
    connection.send(
      JSON.stringify({
        type: "goal.consent.state",
        sessionId: selection.sessionId,
        selectionId: selection.goalConsentId,
        consent: question,
      }),
    );
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    assert.equal(new URL(ws.url()).host, url.host);
    connections++;
    connection = ws;
    ws.onMessage((data) => {
      const event = JSON.parse(data);
      if (workRead(ws, event, { legacy: true })) return;
      const send = (type, fields = {}) =>
        ws.send(
          JSON.stringify({
            type,
            sessionId: event.sessionId,
            requestId: event.requestId,
            ...fields,
          }),
        );
      switch (event.type) {
        case "pair.complete":
          send("pair.ok", { device: identity.device });
          break;
        case "auth.device":
          send("auth.ok", { ...identity, capabilities: { externalGoalConsent: 1 } });
          break;
        case "room.projects":
          send("room.projects.ok", { projects: [{ name: "测试项目", path: "/fixture" }] });
          break;
        case "session.list":
          send("session.list.ok", { sessions, nextCursor: null });
          break;
        case "session.select":
          selected = event;
          if (event.sessionId === "goal-session" && consent) state();
          break;
        case "session.sync":
          send("session.snapshot", { entries: [], nextSeq: 1 });
          break;
        case "session.history":
          send("session.history.ok", { events: [] });
          break;
        case "goal.consent.reply":
          replies.push(event);
          assert.equal(event.sessionId, "goal-session");
          assert.equal(event.selectionId, selected.goalConsentId);
          assert.equal(event.requestId, consent.requestId);
          assert.equal(event.goalId, consent.goalId);
          assert.equal(event.revision, consent.revision);
          if (event.requestId === "question-2" && replies.length === 2) {
            send("goal.consent.result", { selectionId: event.selectionId, ok: false });
            break;
          }
          committed.push(event.decision);
          consent = undefined;
          state();
          send("goal.consent.result", { selectionId: event.selectionId, ok: true });
          break;
        case "chat.send":
        case "approval.respond":
        case "ccRoom.approvalRespond":
          unexpected.push(event);
          break;
      }
    });
  });

  const button = (name) => page.getByRole("button", { name, exact: true });
  const text = (value) => page.getByText(value, { exact: true }).filter({ visible: true });
  await pairAsGuest(page, url);
  await button("会话与项目").click();
  await button("Codex 目标夹具").click();
  await text("发一条消息开始").waitFor();
  consent = { requestId: "question-1", goalId: "goal-1", revision: 1, text: "可创建临时文件吗？" };
  const firstSelection = selected;
  state();
  await text(consent.text).waitFor();
  await button("同意").click();
  await button("同意").waitFor({ state: "hidden" });

  consent = { requestId: "question-2", goalId: "goal-1", revision: 2, text: "可修改临时文件吗？" };
  await button("会话与项目").click();
  await button("另一会话").click();
  await text("发一条消息开始").waitFor();
  state(firstSelection);
  assert.equal(await button("不同意").count(), 0);
  await button("会话与项目").click();
  await button("Codex 目标夹具").click();
  await text(consent.text).waitFor();

  const beforeReconnect = selected.goalConsentId;
  await connection.close({ code: 1012 });
  await text(consent.text).waitFor({ state: "hidden" });
  await button("不同意").waitFor({ state: "visible" });
  assert.ok(connections >= 2);
  assert.notEqual(selected.goalConsentId, beforeReconnect);
  await button("不同意").click();
  await text("未能确认回复。请核对问题状态后重试。").waitFor();
  await text(consent.text).waitFor();
  await button("不同意").click();
  await button("不同意").waitFor({ state: "hidden" });
  assert.deepEqual(replies[1], replies[2]); // Retry the same question on the same selection.
  assert.deepEqual(
    replies.map((event) => event.decision),
    ["agree", "disagree", "disagree"],
  );
  assert.deepEqual(committed, ["agree", "disagree"]);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log("React Native workbench Goal consent smoke passed (Expo web)");
} finally {
  await browser.close();
}
