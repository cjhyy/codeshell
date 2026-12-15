// Synthetic paired Host. Drive the exported RN Web app without opening either CLI room.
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
  page.setDefaultTimeout(12000);
  const decisions = [],
    pending = new Map(),
    errors = [],
    opens = [];
  const names = { a: "校对", b: "索引", c: "汇总" };
  const answers = [];
  const projectId = "atlas";
  const work = ["提取摘要", "复查来源", "归档"];
  let lastSocket,
    refresh,
    connections = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (r) =>
    new URL(r.request().url()).origin === url.origin ? r.continue() : r.abort(),
  );
  await page.route("**/api/v1/desktop/session", (r) => r.fulfill({ json: { ok: true } }));
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    ws.onMessage((raw) => {
      const event = JSON.parse(raw);
      const reply = (type, fields = {}) =>
        ws.send(JSON.stringify({ type, requestId: event.requestId, ...fields }));
      if (event.type === "session.v2.read" && event.method === "session-v2/sessions/list") {
        const sessions = work.map((title, i) => ({
          hostId: identity.sessionReadHostId,
          projectId,
          sessionId: "s" + i,
          title,
          source: "native",
          createdAt: 1,
        }));
        return reply("session.v2.reply", {
          result: { hostId: identity.sessionReadHostId, projectId, directoryVersion: 1, sessions },
          activity: {
            sessions: sessions.map(({ sessionId }, i) => ({
              sessionId,
              origin: i ? "automation" : "desktop",
              status: i === 2 ? "failed" : "active",
              live: i !== 2 && connections === 1,
              updatedAt: Date.now() - 60000 * i,
            })),
          },
        });
      }
      if (workRead(ws, event, { legacy: true })) return;
      switch (event.type) {
        case "pair.complete":
          return reply("pair.ok", { device: identity.device });
        case "auth.device":
          lastSocket = ws;
          connections++;
          return reply("auth.ok", identity);
        case "room.projects":
          return reply("room.projects.ok", {
            projects: [{ id: projectId, path: "/fixture", name: "笔记" }],
          });
        case "session.list":
          return reply("session.list.ok", {
            sessions: [],
            nextCursor: null,
            awaitingApprovalSessionIds: ["s1"],
          });
        case "room.list":
          assert.equal(event.includePendingApprovals, true);
          refresh = () =>
            reply("room.list.ok", {
              rooms: Object.entries(names).map(([id, name]) => ({
                id,
                name,
                sessionId: "thread-" + id,
                kind: id === "c" ? "claude-code" : "codex",
                cwd: "/fixture",
                open: true,
                permissionMode: "default",
                lastActiveAt: 1,
                observing: false,
                pendingApprovalIds: pending.has(id) ? ["same"] : [],
              })),
            });
          return refresh();
        case "ccRoom.openSession":
        case "ccRoom.subscribeTranscript":
          opens.push(event);
          return;
        case "ccRoom.inspectApproval": {
          const { roomId, requestId, readId } = event;
          const req = (room) =>
            room === "c"
              ? {
                  requestId,
                  toolName: "AskUserQuestion",
                  input: {},
                  askUser: {
                    question: "需要哪些内容？",
                    questions: [
                      { question: "需要哪些内容？", options: ["目录", "正文"], multiSelect: true },
                      { question: "如何排序？", options: ["按日期"] },
                    ],
                  },
                }
              : {
                  requestId,
                  toolName: "Read",
                  input: { file_path: "/fixture/" + room + ".txt" },
                };
          reply("ccRoom.inspectedApproval", {
            roomId: "different",
            requestId,
            readId,
            req: req("wrong"),
          });
          return reply("ccRoom.inspectedApproval", {
            roomId,
            requestId,
            readId,
            ...(pending.has(roomId) && { req: req(roomId) }),
          });
        }
        case "ccRoom.respondApproval": {
          const { roomId, requestId, decision } = event;
          if (roomId === "c") answers.push(decision);
          decisions.push([roomId, requestId, decision.behavior]);
          assert.equal(pending.delete(roomId), true);
          reply("ccRoom.approvalResolved", { roomId, requestId, decision });
          refresh();
        }
      }
    });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = (name) =>
    page.screenshot({
      path: join(process.argv[3], width + "-" + name + ".png"),
      animations: "disabled",
    });
  const review = (id) => button(names[id] + "，查看第 1 项审批");
  await pairAsGuest(page, url);
  await button("会话与项目").click();
  await page
    .getByText(/桌面 · 运行中/)
    .first()
    .waitFor();
  await page
    .getByText(/自动化 · 失败/)
    .first()
    .waitFor();
  await page.getByText("待审批", { exact: true }).first().waitFor();
  await shot("directory");
  await lastSocket.close();
  pending.set("a", true);
  pending.set("b", true);
  pending.set("c", true);
  await review("b").waitFor();
  assert.ok(connections >= 2);
  assert.equal(await page.getByText(/运行中/).count(), 0);
  for (const [id, answer] of [
    ["b", "拒绝"],
    ["a", "允许"],
  ]) {
    await review(id).click();
    await page
      .getByText("/fixture/" + id + ".txt", { exact: false })
      .first()
      .waitFor();
    assert.equal(await page.getByText(/wrong.txt/).count(), 0);
    await button(answer).scrollIntoViewIfNeeded();
    await shot("approval-" + id);
    await button(answer).click();
    await review(id).waitFor({ state: "hidden" });
  }
  await review("c").click();
  const submit = button("提交全部回答");
  await page.getByRole("checkbox", { name: "目录" }).click();
  await page.getByRole("checkbox", { name: "正文" }).click();
  assert.ok(await submit.isDisabled());
  await page.getByRole("radio", { name: "按日期" }).click();
  await page.getByLabel("如何排序？，其他回答").fill("按章节");
  await submit.scrollIntoViewIfNeeded();
  await shot("questions");
  await submit.click();
  await review("c").waitFor({ state: "hidden" });
  assert.deepEqual(answers, [
    { behavior: "allow", answers: { "需要哪些内容？": "目录, 正文", "如何排序？": "按章节" } },
  ]);
  assert.deepEqual(decisions, [
    ["b", "same", "deny"],
    ["a", "same", "allow"],
    ["c", "same", "allow"],
  ]);
  assert.deepEqual(opens, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: two work runs, failure and approval. Reconnected and inspected three unopened rooms with equal request IDs and one multi-question submission.",
  );
} finally {
  await browser.close();
}
