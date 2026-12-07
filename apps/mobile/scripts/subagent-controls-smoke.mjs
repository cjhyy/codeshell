// Run against the production Expo Web export at a loopback origin.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  const actions = [];
  const cliRequests = [];
  let current = "82422e20-e855-47e4-8a95-b0efa506edff";
  await page.routeWebSocket("**/ws", (ws) => {
    const send = (event) => ws.send(JSON.stringify(event));
    ws.onMessage((data) => {
      const e = JSON.parse(data);
      if (e.type === "room.list" || e.type.startsWith("ccRoom.")) cliRequests.push(e.type);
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
          send({ type: "pair.ok", device: { id: "reader-phone", name: "Phone" } });
          send({ type: "auth.ok", capabilities: {} });
          break;
        case "session.list":
          send({
            type: "room.list.ok",
            rooms: [
              {
                id: "standalone",
                name: "外部终端对话",
                kind: "codex",
                sessionId: "cli-session",
                open: true,
                pendingApprovalIds: ["approval"],
              },
            ],
          });
          reply("session.list.ok", {
            sessions: [
              {
                id: "club",
                title: "周末读书会",
                origin: "desktop",
                cwd: "/fiction/books",
                updatedAt: Date.now(),
              },
              ...["claude-code", "codex"].map((provider) => ({
                id: "owned-" + provider,
                title: "CodeShell · " + provider,
                provider,
                origin: "desktop",
                cwd: "/fiction/books",
                updatedAt: Date.now(),
              })),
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
          reply("session.subagents.ok", {
            agents: [
              { sessionId: "reader", title: "章节摘录", status: current ? "active" : "cancelled" },
            ],
          });
          break;
        case "session.subagentTranscript":
          reply("session.subagentTranscript.ok", {
            events: [],
            ...(current ? { control: { attempt: current, canGuide: true } } : {}),
          });
          break;
        case "session.subagentControl":
          actions.push(e);
          assert.equal(e.attempt, current);
          current = e.action === "guide" ? "dd4b3306-d9c0-438d-89c7-934234bee8ea" : null;
          reply("session.subagentControl.ok", {
            status: e.action === "guide" ? "queued" : "stopping",
          });
          break;
      }
    });
  });
  await page.goto(url.href);
  await page.getByLabel("配对链接").fill(url.origin + "/mobile?pairing=" + "A".repeat(43));
  await page.getByText("连接", { exact: true }).click();
  for (const provider of ["claude-code", "codex"]) {
    await page.getByText("CodeShell · " + provider, { exact: true }).click();
    await page.getByLabel("返回会话列表").click();
  }
  assert.equal(await page.getByText("外部终端对话", { exact: false }).count(), 0);
  await page.getByText("周末读书会").click();
  await page.getByText("子代理", { exact: true }).click();
  await page.getByText("章节摘录", { exact: true }).click();
  await page.getByLabel("引导子代理").fill("请补充章节索引。");
  await page.getByText("发送引导", { exact: true }).click();
  await page.getByText("引导已提交", { exact: false }).waitFor();
  await page.getByText("停止子代理", { exact: true }).click();
  await page.getByText("已请求停止子代理。", { exact: true }).waitFor();
  assert.equal(await page.getByText("停止子代理", { exact: true }).count(), 0);
  await page.getByText("返回子代理列表", { exact: true }).click();
  await page.getByText("返回对话", { exact: true }).click();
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
  assert.deepEqual(cliRequests, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: the 390px production app listed the child, sent one direction and one stop, and returned to its parent.",
  );
} finally {
  await browser.close();
}
