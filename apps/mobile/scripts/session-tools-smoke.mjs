// Production RN Web with a synthetic V2 selection and an intercepted, loopback-only socket.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pairAsGuest } from "./guest-pairing.mjs";
import { identity, workRead } from "./work-fixture.mjs";

const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const width = process.env.MOBILE_COMPOSER_WIDTH === "320" ? 320 : 390;
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
const page = await browser.newPage({
  viewport: { width, height: 780 },
  locale: "zh-CN",
  isMobile: true,
  hasTouch: true,
});
const shot = (name) =>
  page.screenshot({
    path: join(process.argv[3], width + "-" + name + ".png"),
    animations: "disabled",
  });
try {
  page.setDefaultTimeout(6500);
  const errors = [],
    commands = [],
    decisions = [],
    holds = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const projects = [
    { id: "atlas", name: "读书会", path: "/fixture" },
    { id: "other", name: "另一项目", path: "/fixture/books" },
  ];
  const terminal = (id, cwd) => ({
    id,
    cwd,
    title: id.endsWith("1") ? "甲终端" : "乙终端",
    origin: "remote",
    pid: 2,
    startedAt: 1,
    cols: 80,
    rows: 24,
  });
  const terminals = [
    terminal("term:remote::00000000-0000-4000-8000-000000000002", projects[1].path),
  ];
  let send,
    socket,
    connection = 0;
  const list = () => send({ type: "terminal.list.ok", enabled: true, terminals });
  await page.route("**/*", (r) => {
    const target = new URL(r.request().url());
    if (target.origin !== url.origin) return r.abort();
    if (target.pathname === "/api/v1/desktop/session") return r.fulfill({ json: { ok: true } });
    if (target.pathname === "/api/v1/panels") return r.fulfill({ json: { panels: [] } });
    return r.continue();
  });
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    const post = (e) => ws.send(JSON.stringify(e));
    send = post;
    socket = ws;
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      const reply = (type, fields) => post({ type, requestId: e.requestId, ...fields });
      if (workRead(ws, e, { content: [["assistant_message", "一起读书"]] })) return;
      switch (e.type) {
        case "pair.complete":
          return reply("pair.ok", { device: identity.device });
        case "auth.device":
          connection++;
          return post({ type: "auth.ok", ...identity });
        case "room.projects":
          return reply("room.projects.ok", { projects });
        case "room.list":
          return reply("room.list.ok", { rooms: [] });
        case "session.list":
          return reply("session.list.ok", {
            sessions: [
              { id: "s", title: "阅读计划", cwd: "/fixture", origin: "desktop", updatedAt: 1 },
            ],
            nextCursor: null,
          });
        case "approval.respond":
          decisions.push(e);
          return;
        case "approval.keepWaiting":
          holds.push(e);
          return;
        case "terminal.list":
          return list();
        case "terminal.open": {
          commands.push(e);
          if (e.terminalId && !terminals.some((t) => t.id === e.terminalId))
            return reply("terminal.error", { code: "not_found", message: "终端已经退出。" });
          if (!e.terminalId)
            terminals.push(
              terminal("term:remote::00000000-0000-4000-8000-000000000001", "/fixture"),
            );
          return reply("terminal.opened", {
            terminal: terminals.find((t) => t.id === e.terminalId) ?? terminals.at(-1),
            replay: "READY\r\n",
          });
        }
        case "terminal.input":
        case "terminal.kill":
          commands.push(e);
      }
    });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const text = (label) => page.getByText(label, { exact: true });
  await pairAsGuest(page, url);
  await button("继续会话，阅读计划").click();
  await text("一起读书").waitFor();
  await button("打开 Dot").click();
  await text("面板").click();
  await text("这台电脑还没有安装面板。").waitFor();
  await shot("panel");
  await button("关闭面板").click();
  const ask = (requestId, generation, request, expiresAt) =>
    send({
      method: "agent/approvalRequest",
      params: { requestId, generation, request, sessionId: "s", connectionId: "worker", expiresAt },
    });
  const question = {
    toolName: "__ask_user__",
    description: "先读哪章？",
    args: {
      question: "先读哪章？",
      skippable: true,
      options: [{ label: "序言", recommended: true }, { label: "第一章" }],
    },
  };
  ask("q", 1, { ...question, args: { ...question.args, keepWaitable: true } }, Date.now() + 90000);
  const countdown = page.getByText(/后未回答将自动选择「序言」/);
  await countdown.waitFor();
  const timeLabel = await countdown.innerText();
  await page.waitForFunction((label) => !document.body.innerText.includes(label), timeLabel);
  await shot("countdown");
  await button("一直等").click();
  await page
    .locator('[role="button"][aria-disabled="true"]')
    .filter({ hasText: "一直等" })
    .waitFor();
  assert.deepEqual(holds, [
    {
      type: "approval.keepWaiting",
      approvalId: "q",
      sessionId: "s",
      connectionId: "worker",
      generation: 1,
    },
  ]);
  ask("q", 1, question);
  await countdown.waitFor({ state: "hidden" });
  await text("第一章").click();
  await text("第一章").waitFor({ state: "hidden" });
  assert.equal(decisions[0].answer, "第一章");
  const permission = (gen, name) =>
    ask("read", gen, { toolName: "Read", args: { file_path: name } });
  permission(1, "/fixture/first.txt");
  await text("本项目").click();
  await text("所在目录").click();
  await shot("scope");
  permission(2, "/fixture/second.txt");
  await page.getByText(/second.txt/).waitFor();
  const once = await page.getByRole("radio", { name: "仅本次" }).getAttribute("aria-checked");
  await button("允许").click();
  await text("授权范围").waitFor({ state: "hidden" });
  permission(3, "/fixture/third.txt");
  await text("本会话").click();
  await text("所在目录").click();
  await button("允许").click();
  await text("授权范围").waitFor({ state: "hidden" });
  permission(4, "/fixture/fourth.txt");
  await text("本项目").click();
  await text("所在目录").click();
  await button("允许").click();
  await text("授权范围").waitFor({ state: "hidden" });
  await button("打开 Dot").click();
  await page.getByText(/个运行中的终端/).waitFor();
  await shot("terminal-dot");
  await text("终端").click();
  await page.getByRole("button", { name: /选择终端.*(未连接|运行中)/ }).waitFor();
  await shot("terminal-empty");
  const auto = commands.slice();
  await button("新建终端").click();
  await page.getByRole("button", { name: /选择终端.*甲终端.*运行中/ }).waitFor();
  await shot("terminal-created");
  await socket.close();
  await page.getByRole("button", { name: /选择终端.*已断开/ }).waitFor();
  await page.getByRole("button", { name: /选择终端.*甲终端.*运行中/ }).waitFor();
  const output = page.locator(".xterm-rows");
  await output.getByText(/READY/).first().waitFor();
  await shot("terminal-reconnected");
  terminals.pop();
  await socket.close();
  await text("终端已经退出。").waitFor();
  const afterExit = await page.getByRole("button", { name: /选择终端/ }).getAttribute("aria-label");
  await shot("terminal-ended");
  send({ type: "terminal.list.ok", enabled: false, terminals: [] });
  await page.getByText(/开启「允许远程终端」/).waitFor();
  await shot("terminal-disabled");
  assert.ok(await button("新建终端").isDisabled());
  // Re-enabling an empty catalog must not resurrect the retired shell.
  list();
  await page.getByText(/开启「允许远程终端」/).waitFor({ state: "hidden" });
  await shot("terminal-reenabled");
  assert.doesNotMatch(await output.innerText(), /READY/);
  await page.getByRole("button", { name: /选择终端.*未连接/ }).waitFor();
  assert.deepEqual(auto, []);
  assert.equal(commands.length, 3);
  assert.deepEqual(
    commands.slice(1).map((c) => c.terminalId),
    Array(2).fill("term:remote::00000000-0000-4000-8000-000000000001"),
  );
  assert.match(afterExit, /已结束/);
  assert.equal(commands[0].projectId, "atlas");
  // Also exercise a live exit without a socket change. The trailing output
  // belongs to this terminal and must remain readable until access ends.
  await button("新建终端").click();
  await page.getByRole("button", { name: /选择终端.*甲终端.*运行中/ }).waitFor();
  const terminalId = terminals.pop().id;
  send({ type: "terminal.data", terminalId, data: "FINAL-LINE\r\n" });
  send({ type: "terminal.exit", terminalId, exitCode: 7 });
  await page.getByRole("button", { name: /选择终端.*已结束/ }).waitFor();
  await output.getByText(/FINAL-LINE/).first().waitFor();
  assert.equal(await button("结束").count(), 0);
  await shot("terminal-live-exit");
  send({ type: "terminal.list.ok", enabled: false, terminals: [] });
  await page.getByText(/开启「允许远程终端」/).waitFor();
  list();
  await page.getByRole("button", { name: /选择终端.*未连接/ }).waitFor();
  assert.doesNotMatch(await output.innerText(), /FINAL-LINE/);
  assert.equal(commands.length, 4);
  assert.equal(commands[3].type, "terminal.open");
  assert.equal(once, "true");
  assert.deepEqual(
    decisions.slice(1).map((e) => [e.generation, e.scope, e.pathScope]),
    [
      [2, "once", undefined],
      [3, "session", "dir"],
      [4, "project", "dir"],
    ],
  );
  assert.equal(connection, 3);
  assert.deepEqual(errors, []);
  console.log("PASS", width);
} catch (error) {
  await shot("tools-failed");
  console.error((await page.locator("body").innerText()).slice(-440));
  throw error;
} finally {
  await browser.close();
}
