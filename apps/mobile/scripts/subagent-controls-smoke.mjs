import { identity, workRead } from "./work-fixture.mjs";
import { pairAsGuest } from "./guest-pairing.mjs";
// Run against the production Expo Web export at a loopback origin.
import { join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
const width = process.env.MOBILE_COMPOSER_WIDTH === "320" ? 320 : 390;
const revoke = process.env.MOBILE_CHILD_REVOKE === "1";
const en = process.env.MOBILE_CHILD_EN === "1";
const copy = (zh, english) => (en ? english : zh);
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  const shot = (name) =>
    process.argv[3] &&
    page.screenshot({
      path: join(process.argv[3], width + "-child-" + name + ".png"),
      animations: "disabled",
    });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  const actions = [];
  let lateStop;
  let refused = false;
  const hostError = "已撤权 · fixture-only";
  let afterRefusal = 0;
  let current = "82422e20-e855-47e4-8a95-b0efa506edff";
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    const send = (event) => ws.send(JSON.stringify(event));
    ws.onMessage((data) => {
      const e = JSON.parse(data);
      if (
        workRead(ws, e, { legacy: process.env.MOBILE_CHILD_LEGACY === "1", cwd: "/fiction/books" })
      )
        return;
      const reply = (type, fields = {}) =>
        send({
          type,
          requestId: e.requestId,
          sessionId: e.sessionId,
          parentSessionId: e.parentSessionId,
          ...fields,
        });
      switch (e.type) {
        case "pair.complete":
          send({ type: "pair.ok", device: identity.device });
          break;
        case "auth.device":
          send({ type: "auth.ok", ...identity, capabilities: {} });
          break;
        case "session.list":
          reply("session.list.ok", {
            sessions: [
              {
                id: "club",
                title: "周末读书会",
                origin: "desktop",
                cwd: "/fiction/books",
                updatedAt: Date.now(),
              },
            ],
            nextCursor: null,
          });
          break;
        case "session.select":
          reply("permission.mode", { mode: "default" });
          break;
        case "session.history":
          reply("session.history.ok", { events: [] });
          break;
        case "session.subagents":
          if (lateStop) {
            refused = true;
            reply("session.subagents.ok", { agents: [], error: hostError });
            break;
          }
          reply("session.subagents.ok", {
            agents: [
              { sessionId: "archived", title: "旧版记录", status: "active" },
              { sessionId: "reader", title: "章节摘录", status: current ? "active" : "cancelled" },
            ],
          });
          break;
        case "session.subagentTranscript":
          if (refused) {
            afterRefusal++;
            // The transcript was requested in parallel. The Host's older success
            // and the outstanding stop acknowledgement are now both stale.
            reply("session.subagentTranscript.ok", {
              events: [],
              control: { attempt: current, canGuide: true },
            });
            lateStop();
            break;
          }
          reply("session.subagentTranscript.ok", {
            events: [],
            ...(current && e.sessionId === "reader"
              ? { control: { attempt: current, canGuide: true } }
              : {}),
          });
          break;
        case "session.subagentControl":
          actions.push(e);
          assert.equal(e.attempt, current);
          if (revoke && e.action === "stop") {
            lateStop = () => reply("session.subagentControl.ok", { status: "stopping" });
            break;
          }
          current = e.action === "guide" ? "dd4b3306-d9c0-438d-89c7-934234bee8ea" : null;
          reply("session.subagentControl.ok", {
            status: e.action === "guide" ? "queued" : "stopping",
          });
          break;
      }
    });
  });
  await pairAsGuest(page, url);
  await page.getByRole("button", { name: "继续会话" }).click();
  if (en) {
    await page.getByRole("tab", { name: "设置" }).click();
    await page.getByRole("button", { name: "手机设置", exact: true }).click();
    await page.getByRole("button", { name: "界面语言" }).click();
    await page.getByRole("radio", { name: "English" }).click();
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  }
  await page.getByText(copy("子代理", "Subagents"), { exact: true }).click();
  if (en) await page.getByText("Running", { exact: true }).first().waitFor();
  await page.getByText("旧版记录", { exact: true }).click();
  await page.getByText(copy("返回子代理列表", "Back to subagents"), { exact: true }).waitFor();
  await page
    .getByText(copy("这个子代理还没有记录。", "This subagent has no history yet."), { exact: true })
    .waitFor();
  const checkRefresh = async () => {
    const box = await page
      .getByRole("button", { name: copy("刷新", "Refresh"), exact: true })
      .boundingBox();
    assert.ok(
      box && box.x >= 0 && box.x + box.width <= width,
      "The refresh button must fit inside the viewport",
    );
  };
  await checkRefresh();
  assert.equal(
    await page.getByText(copy("停止子代理", "Stop subagent"), { exact: true }).count(),
    0,
  );
  assert.equal(await page.getByLabel(copy("引导子代理", "Steer subagent")).count(), 0);
  await shot("readonly");
  await page.getByText(copy("返回子代理列表", "Back to subagents"), { exact: true }).click();
  await page.getByText("章节摘录", { exact: true }).click();
  await page.getByLabel(copy("引导子代理", "Steer subagent")).fill("请补充章节索引。");
  await shot("guide");
  await page.getByText(copy("发送引导", "Send instructions"), { exact: true }).click();
  await page.getByText(copy("引导已提交", "Instructions queued"), { exact: false }).waitFor();
  await shot("queued");
  await page.getByText(copy("停止子代理", "Stop subagent"), { exact: true }).click();
  if (revoke) {
    await page
      .getByText(copy("正在等候桌面确认…", "Waiting for the desktop to confirm…"), { exact: true })
      .waitFor();
    await page.getByRole("button", { name: copy("刷新", "Refresh"), exact: true }).click();
    await page.getByText(hostError, { exact: true }).waitFor();
    await shot("refused");
    await checkRefresh();
    assert.equal(afterRefusal, 1);
    assert.equal(
      await page.getByText(copy("已请求停止子代理。", "Stop requested."), { exact: true }).count(),
      0,
    );
    refused = false;
    lateStop = undefined;
  } else {
    await page.getByText(copy("已请求停止子代理。", "Stop requested."), { exact: true }).waitFor();
    await shot("stopped");
  }
  assert.equal(
    await page.getByText(copy("停止子代理", "Stop subagent"), { exact: true }).count(),
    0,
  );
  await page.getByText(copy("返回子代理列表", "Back to subagents"), { exact: true }).click();
  await page.getByText(copy("返回对话", "Back to chat"), { exact: true }).click();
  assert.deepEqual(
    actions.map(({ action, prompt, parentSessionId, sessionId }) => [
      action,
      prompt,
      parentSessionId,
      sessionId,
    ]),
    [
      ["guide", "请补充章节索引。", "club", "reader"],
      ["stop", undefined, "club", "reader"],
    ],
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: the production app listed the child, sent one direction and one stop, and returned to its parent.",
  );
} finally {
  await browser.close();
}
