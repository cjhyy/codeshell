// Production Expo Web, with only loopback fixtures and synthetic pixels.
import { identity, workRead } from "./work-fixture.mjs";
import { pairAsGuest } from "./guest-pairing.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const en = process.env.MOBILE_HISTORY_EN === "1";
const copy = (zh, english) => (en ? english : zh);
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
  page.setDefaultTimeout(7000);
  const errors = [],
    reads = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const pixels = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
  ];
  const files = [0, 1, 2, 3].map((i) => ({
    attachmentId: "att_" + String(i).repeat(16) + "_11111111-1111-1111-1111-111111111111",
    name: i === 2 ? "说明.pdf" : i === 3 ? "早期.png" : "同名.png",
    mime: i === 2 ? "application/pdf" : "image/png",
    size: 69,
  }));
  const sessions = ["设计笔记", "进度整理"].map((title, i) => ({
    id: "s" + i,
    title,
    cwd: "/fixture/" + i,
    origin: "desktop",
    updatedAt: Date.now() - i,
  }));
  let late, socket, failure;
  const pdf = Promise.withResolvers();
  let offline = false;
  let changed = false;
  const linkText =
    "[TODO.md 第 35 行](/fixture/0/TODO.md:35) · [完整方案](草案/新 方案.md) · [越界](TODO.md:999) · [已删](删除.md) · [撤权](受限.md) · [稍后](等待.md) · [PR](https://example.invalid/pr)";
  const content = [
    ["session_user_message", "旧消息", { attachments: files.slice(3) }],
    ...Array.from({ length: 20 }, (_, i) => [
      "assistant_message",
      i === 18 ? linkText : "历史记录 " + i,
    ]),
    ["session_user_message", "附上两张样图与说明", { attachments: files.slice(0, 3) }],
    ["assistant_message", "核对完毕。"],
  ];
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await page.route("**/api/v1/desktop/session", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/v1/session-attachments/content?**", async (route) => {
    const q = new URL(route.request().url()).searchParams;
    const i = files.findIndex((file) => file.attachmentId === q.get("attachmentId"));
    assert.equal(q.get("hostId"), identity.sessionReadHostId);
    assert.equal(q.get("sessionId"), "s0");
    assert.equal(q.get("projectId"), "atlas");
    assert.equal(q.get("itemId"), i === 3 ? "i0" : "i21");
    const variant = q.get("variant");
    reads.push([i, variant]);
    if (i === 2) {
      assert.equal(variant, null);
      pdf.resolve(route);
      return;
    }
    if (failure) return route.fulfill({ status: failure, json: { error: "图片不可用" } });
    const body = Buffer.from(pixels[i % 2], "base64");
    await route.fulfill({
      body,
      contentType: "image/png",
      headers: { "content-length": String(body.length) },
    });
  });
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    if (offline) return;
    socket = ws;
    const send = (e) => ws.send(JSON.stringify(e));
    ws.onMessage((raw) => {
      const e = JSON.parse(raw);
      const reply = (type, rest) => send({ type, requestId: e.requestId, ...rest });
      if (e.type === "pair.complete") return send({ type: "pair.ok", device: identity.device });
      if (e.type === "auth.device")
        return send({ type: "auth.ok", ...identity, workFilePreview: 1 });
      if (e.type === "session.list")
        return reply("session.list.ok", { sessions, nextCursor: null });
      if (e.type === "room.projects")
        return reply("room.projects.ok", {
          projects: [
            { id: "atlas", name: "设计", path: "/fixture/0" },
            { id: "other", name: "进度", path: "/fixture/1" },
          ],
        });
      if (e.type === "room.list") return reply("room.list.ok", { rooms: [] });
      if (e.type !== "session.v2.read") return;
      if (e.method === "session-v2/projects/list")
        return reply("session.v2.reply", {
          result: {
            hostId: identity.sessionReadHostId,
            projects: [
              { projectId: "atlas", name: "设计" },
              { projectId: "other", name: "进度" },
            ],
          },
        });
      const other = e.params.sessionId === "s1" || e.params.projectId === "other";
      if (e.method === "session-v2/sessions/readWorkspaceFile") {
        const { target, workspace, sessionId, itemId, hostId, projectId, after } = e.params;
        assert.equal(hostId, identity.sessionReadHostId);
        assert.equal(projectId, other ? "other" : "atlas");
        assert.equal(sessionId, other ? "s1" : "s0");
        assert.equal(itemId, other ? "i0" : "i19");
        assert.equal(after, other ? "c0" : "c19");
        assert.equal(workspace, other ? "/fixture/1" : "/fixture/0");
        const respond = (text) => reply("session.v2.reply", { result: { status: "ok", text } });
        if (target === "等待.md") {
          late = () => respond("# 前一个空间的晚到内容");
          return;
        }
        if (target === "删除.md" || target === "受限.md")
          return reply("session.v2.reply", {
            result: { status: target === "删除.md" ? "missing" : "denied" },
          });
        if (target === "草案/新 方案.md" && changed) return respond("# 设计草案第二版\n\n最新内容");
        if (target === "草案/新 方案.md")
          return respond("# 设计草案\n\n这是**尚未提交**的方案。\n\n- 整理需求\n- 核对样图");
        if (other && target === "TODO.md") return respond("# 进度空间的清单");
        assert.ok(["/fixture/0/TODO.md:35", "TODO.md:999"].includes(target));
        return respond(
          Array.from({ length: 100 }, (_, i) =>
            i === 34 ? "- [ ] 校对设计稿" : "- [ ] 计划任务 " + (i + 1),
          ).join("\n"),
        );
      }
      workRead(ws, e, {
        cwd: other ? "/fixture/1" : "/fixture/0",
        projectId: other ? "other" : "atlas",
        content: other ? [["assistant_message", "第二个空间\n\n[查看清单](TODO.md)"]] : content,
      });
    });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const show = async (i) => {
    await button(copy("会话与项目", "Sessions and projects")).click();
    await button(sessions[i].title).click();
  };
  await pairAsGuest(page, url);
  if (en) {
    await page.getByRole("tab", { name: "设置" }).click();
    await button("手机设置").click();
    await button("界面语言").click();
    await page.getByRole("radio", { name: "English" }).click();
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  }
  await show(0);
  const picture = button(copy("查看图片 同名.png", "View image 同名.png"));
  await picture.nth(1).getByRole("img").waitFor();
  await picture.first().getByRole("img").waitFor();
  await button(copy("打开附件 · 说明.pdf", "Open attachment · 说明.pdf")).waitFor();
  assert.deepEqual(reads.slice().sort(), [
    [0, "thumbnail"],
    [1, "thumbnail"],
  ]);
  await shot("mixed");
  for (const i of [0, 1]) {
    assert.ok((await picture.nth(i).locator("img").getAttribute("src")).endsWith(pixels[i]));
    await picture.nth(i).click();
    await button(copy("关闭图片", "Close image")).waitFor();
    await page.waitForFunction(
      (pixel) =>
        [...document.images].some(
          (img) => img.src.endsWith(pixel) && img.getBoundingClientRect().width > 200,
        ),
      pixels[i],
    );
    await shot("original-" + i);
    await button(copy("关闭图片", "Close image")).click();
  }
  assert.deepEqual(
    reads.filter(([, variant]) => !variant),
    [
      [0, null],
      [1, null],
    ],
  );
  failure = 410;
  await picture.first().click();
  await page
    .getByText(
      copy(
        "原文件已删除、已改变或无法生成预览。",
        "The file changed, was deleted or has no preview.",
      ),
      { exact: true },
    )
    .waitFor();
  await shot("deleted-image");
  await button(copy("关闭图片", "Close image")).click();
  assert.equal(await picture.nth(1).getByRole("img").count(), 1);
  failure = 403;
  await picture.nth(1).click();
  await page
    .getByText(copy("请重新核对读取权限", "Check read access again"), { exact: true })
    .first()
    .waitFor();
  await button(copy("关闭图片", "Close image")).waitFor({ state: "hidden" });
  assert.equal(await picture.locator("img").count(), 0);
  await shot("revoked-images");
  failure = undefined;
  const input = page.getByLabel(copy("消息输入框", "Message input"));
  const draft = "这段还没写完";
  await input.fill(draft);
  const link = (name) => page.getByRole("link", { name, exact: true });
  // A concurrent download can discover that the project was revoked while a
  // workspace preview is still open. It must retire the displayed text too.
  await button(copy("打开附件 · 说明.pdf", "Open attachment · 说明.pdf")).click();
  await page.getByText(copy("正在读取…", "Loading…"), { exact: true }).waitFor();
  const download = await Promise.race([pdf.promise, page.waitForTimeout(7000)]);
  assert.ok(download, "PDF download did not start");
  await link("完整方案").click();
  await page.getByText("设计草案", { exact: true }).waitFor();
  await download.fulfill({ status: 403, json: { error: "项目已撤权" } });
  await page.getByText("项目已撤权", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await page.getByText("设计草案", { exact: true }).count(), 0);
  await page.getByText(en ? /Read access denied/ : /当前没有读取/).waitFor();
  await shot("revoked-document");
  await button(copy("返回聊天", "Back to chat")).click();
  assert.equal(await input.inputValue(), draft);
  const list = page.getByTestId("work-session-transcript");
  await list.evaluate((el) => {
    el.scrollTop = 285;
  });
  await link("TODO.md 第 35 行").scrollIntoViewIfNeeded();
  const position = () => list.evaluate((el) => el.scrollTop);
  const offset = await position();
  assert.ok(offset > 80);
  const back = async () => {
    await button(copy("返回聊天", "Back to chat")).click();
    await button(copy("返回聊天", "Back to chat")).waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), draft);
    assert.ok(Math.abs((await position()) - offset) < 3, "chat anchor changed");
  };
  await link("TODO.md 第 35 行").click();
  const row = page.getByTestId("source-line-35");
  await row.waitFor();
  await page.waitForFunction(() => {
    const rect = document.querySelector('[data-testid="source-line-35"]')?.getBoundingClientRect();
    return rect?.top > 50 && rect.bottom < window.innerHeight;
  });
  assert.match(await row.innerText(), /校对设计稿/);
  assert.notEqual(
    await row.evaluate((el) => getComputedStyle(el).backgroundColor),
    await page.getByTestId("source-line-36").evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await shot("line35");
  await back();
  await shot("return");
  for (const [name, label, file] of [
    ["完整方案", "设计草案", "markdown"],
    [
      "越界",
      copy(
        "第 999 行超出范围，文件现有 100 行。",
        "Line 999 is out of range. This file has 100 lines.",
      ),
      "overflow",
    ],
    ["已删", copy("文件已删除或移动。", "File deleted or moved."), "missing"],
    [
      "撤权",
      copy(
        "当前没有读取此文件的权限，请核对原工作区授权。",
        "Read access denied. Check permissions for the original workspace.",
      ),
      "denied",
    ],
  ]) {
    await link(name).click();
    await page.getByText(label, { exact: true }).waitFor();
    if (file === "overflow") await page.getByTestId("source-line-1").waitFor();
    await shot(file);
    await back();
  }
  // Links refer to the current working copy, even within the same conversation.
  changed = true;
  await link("完整方案").click();
  await page.getByText("设计草案第二版", { exact: true }).waitFor();
  assert.equal(await page.getByText("设计草案", { exact: true }).count(), 0);
  await shot("changed");
  await back();
  await page.evaluate(() => {
    window.open = (href) => {
      window.testHref = href;
      return null;
    };
  });
  await link("PR").click();
  await page.waitForFunction(() => window.testHref === "https://example.invalid/pr");
  await link("稍后").click();
  await page.getByLabel(copy("正在读取文件", "Loading file")).waitFor();
  await back();
  await show(1);
  await page.getByText("第二个空间", { exact: true }).waitFor();
  assert.equal(await picture.count(), 0);
  assert.notEqual(await input.inputValue(), draft);
  await link("查看清单").click();
  await page.getByText("进度空间的清单").waitFor();
  late();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  assert.equal(await page.getByText("前一个空间的晚到内容").count(), 0);
  await page.getByText("进度空间的清单").waitFor();
  await shot("other");
  offline = true;
  await socket.close();
  await page
    .getByText(
      copy("电脑已断开连接，重新连接后请再试。", "Disconnected. Reconnect and try again."),
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByText("进度空间的清单").count(), 0);
  await shot("disconnected");
  await button(copy("返回聊天", "Back to chat")).click();
  assert.deepEqual(errors, []);
  console.log("PASS", width, reads);
} catch (error) {
  await shot("failed");
  console.error((await page.locator("body").innerText()).slice(-550));
  throw error;
} finally {
  await browser.close();
}
