/* global window, document */
import assert from "node:assert/strict";
import { join, resolve, sep } from "node:path";
import { choosePairingImage, guestResponse } from "../../../apps/mobile/scripts/guest-pairing.mjs";
import { chromium } from "playwright";

/** Drop the socket on both sides and hold reconnects until the offline
 * assertions finish. Only the isolated fixture's loopback is reachable. */
async function pairingLink(context, origin) {
  const allowed = origin.replace("http:", "ws:");
  let pause = false;
  let replies;
  let active;
  await context.routeWebSocket("**/*", (route) => {
    if (pause || new URL(route.url()).origin !== allowed) return route.close();
    const server = route.connectToServer();
    server.onMessage((data) => {
      if (replies) replies.push(() => route.send(data));
      else route.send(data);
    });
    active = async () => Promise.all([route.close(), server.close()]);
  });
  const disconnect = async (offline) => {
    assert(active);
    pause = true;
    try {
      await active();
      await offline();
    } finally {
      pause = false;
    }
  };
  return {
    disconnect,
    async holdReplies(during) {
      replies = [];
      try {
        await during();
      } finally {
        const held = replies;
        replies = undefined;
        for (const deliver of held) deliver();
      }
    },
  };
}

/** Real isolated Desktop, one browser paired through its loopback gateway. */
export async function checkPairedBots({
  win,
  evidence,
  roles,
  privatePrompt,
  privateAnswer,
  leadOnly,
  approvedCommand,
  rejectApproval,
  memberQuestion,
  goal,
  scopedReply,
  secondGoal,
  decision,
  release,
  openRegisteredGroup,
  verify,
}) {
  const remote = await win.evaluate(() => window.codeshell.mobileRemote.start({ mode: "lan" }));
  const pairing = new URL(remote.pairingUrl);
  assert.equal(pairing.hostname, "127.0.0.1");
  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CODESHELL_TEST_CHROMIUM ||
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : undefined),
  });
  const events = [],
    errors = [];
  let page;
  try {
    const context = await browser.newContext({
      viewport: { width: 1160, height: 786 },
      serviceWorkers: "block",
      locale: "zh-CN",
    });
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === pairing.origin) return route.continue();
      return route.abort();
    });
    const { disconnect } = await pairingLink(context, pairing.origin);
    page = await context.newPage();
    page.setDefaultTimeout(16000);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        const m = JSON.parse(String(payload));
        if (
          m.method?.includes("/bots") ||
          m.method?.includes("Input") ||
          m.type === "session.create"
        )
          events.push([m.method ?? m.type, m.params?.input?.bot?.kind ?? m.params?.kind]);
      });
      socket.on("framereceived", ({ payload }) => {
        const m = JSON.parse(String(payload));
        if (m.error || m.result?.receipt || m.type === "chat.accepted")
          events.push([
            m.type,
            m.error?.message ?? m.result?.receipt?.message ?? m.result?.receipt?.status,
          ]);
      });
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = (name) =>
      page.screenshot({ path: join(evidence, name + ".png"), animations: "disabled" });
    await page.goto(pairing.href);
    await button("Bot").click();
    await page.locator('[data-bot-row="direct:web"]').click();
    const box = page.locator(".composer textarea:visible");
    await box.fill(privatePrompt);
    const qa = page.locator('[data-bot-row="direct:qa"]');
    await qa.click();
    await page.locator('[data-bot-row="direct:qa"][aria-current="true"]').waitFor();
    assert.equal(await box.inputValue(), "");
    await box.fill("复测只保留草稿");
    await page.locator('[data-bot-row="direct:web"]').click();
    await page.locator('[data-bot-row="direct:web"][aria-current="true"]').waitFor();
    assert.equal(await box.inputValue(), privatePrompt);
    await shot("direct");
    await button("发送").click();
    await verify();
    await page.locator(".messages").getByText(privateAnswer, { exact: false }).first().waitFor();
    await shot("answer");
    await button("发起群聊").click();
    const sheet = page.locator("dialog.bc-sheet");
    await sheet.locator("input").first().fill("注册体验优化");
    for (const role of Object.values(roles)) await sheet.getByText(role, { exact: true }).click();
    if (leadOnly) {
      await sheet.getByRole("button", { name: "只和团长聊", exact: true }).click();
      await shot("lead-create");
      await button("与团长开始对话").click();
      await button("协作记录").waitFor();
      assert.equal(await box.getAttribute("placeholder"), "发消息给团长");
      assert.equal(await button("选择回复成员").count(), 0);
      await box.fill(goal);
      await button("发送").click();
      release();
      const relay = page.locator("[data-bot-relay]").filter({ hasText: roles.web });
      await relay.waitFor({ timeout: 45000 });
      const card = page
        .locator(".approval:visible")
        .filter({ hasText: memberQuestion?.prompt ?? approvedCommand });
      await card.waitFor();
      assert.equal(await page.locator(".bc-exchange").count(), 0);
      await box.fill("等团长汇总");
      const partial = "等产品确认范围后补充";
      if (memberQuestion) {
        await card.locator(".approval-answer").fill(partial);
        await card.getByRole("button", { name: "一直等" }).waitFor({ state: "hidden" });
      }
      await shot("web-relay");
      // A fresh view must recover the member's card without selecting the member.
      await disconnect(async () => {
        await page.locator(".bc-list .bc-note[role=status]").waitFor();
      });
      await relay.waitFor({ timeout: 30000 });
      await card.waitFor();
      if (memberQuestion) {
        const input = card.locator(".approval-answer");
        assert.equal(await input.inputValue(), partial);
        await qa.click();
        await page.locator('[data-bot-row="direct:qa"][aria-current="true"]').waitFor();
        assert.equal(await box.inputValue(), "复测只保留草稿");
        assert.equal(await input.count(), 0);
        await page.locator('[data-bot-row^="group:"]').first().click();
        await relay.waitFor();
        assert.equal(await input.inputValue(), partial);
        assert.equal(await box.inputValue(), "等团长汇总");
      }
      if (process.argv[5] && memberQuestion) {
        await verifyExpo({
          browser,
          win,
          evidence,
          errors,
          decision,
          privateAnswer,
          roles,
          dist: resolve(process.argv[5]),
          memberQuestion,
        });
      } else if (memberQuestion) {
        const reply = card.locator(".approval-answer");
        await reply.fill(memberQuestion.answer);
        await card.getByRole("button", { name: "一直等" }).waitFor({ state: "hidden" });
        assert.equal(await card.locator('[role="alert"]').count(), 0);
        const viewport = page.viewportSize();
        await page.setViewportSize({ width: 360, height: 740 });
        await reply.press("End");
        await reply.press("Enter");
        assert.equal(await reply.inputValue(), memberQuestion.answer + "\n");
        await shot("web-relay-phone");
        await page.setViewportSize(viewport);
        await reply.fill(memberQuestion.answer);
        await reply.dispatchEvent("keydown", { key: "Enter", isComposing: true });
        await reply.press("Shift+Enter");
        assert.equal(await reply.inputValue(), memberQuestion.answer + "\n");
        await reply.press("Enter");
      } else {
        assert.equal(await card.locator("select, .desktop-approval-scope").count(), 0);
        await card
          .getByRole("button", { name: rejectApproval ? "拒绝" : "仅本次允许", exact: true })
          .click();
      }
      await card.waitFor({ state: "hidden" });
      await page
        .locator(".messages")
        .getByText(decision, { exact: false })
        .first()
        .waitFor({ timeout: 45000 });
      assert.equal(await box.inputValue(), "等团长汇总");
      assert.equal(await page.locator(".bc-exchange").count(), 0);
      await shot("web-leader");
      assert.equal(await page.locator(".subagent-entry:visible").count(), 0);
      await page.locator("button.bc-title").click();
      const details = page.getByRole("dialog", { name: "团队信息" });
      await details.getByText("由团长转达提问与审批").waitFor();
      assert.equal(await details.locator("[data-bot-task], .bc-people button").count(), 0);
      await shot("web-team");
      await page.keyboard.press("Escape");
      await details.waitFor({ state: "hidden" });
      await button("协作记录").click();
      await button("收起记录").waitFor();
      await page.locator(".bc-handoff summary").click();
      await shot("web-handoff");
      const group = await openRegisteredGroup(win);
      await win.locator('[data-navigation-mode="bot"]').click();
      await group.locator('[data-team-activity][aria-expanded="false"]').waitFor();
      await group.getByText(decision).first().waitFor();
      await shot("web-activity");
      assert.deepEqual(errors, []);
      return;
    }
    await button("开始群聊").click();
    await button("选择回复成员").click();
    await sheet.getByText(roles.web, { exact: true }).click();
    await button("完成").click();
    assert.equal(await box.inputValue(), "@" + roles.web + " ");
    await box.fill("@" + roles.web + " " + goal);
    await button("发送").click();
    release();
    if (memberQuestion) {
      const waiting = page.locator('[data-bot-waiting="web"]');
      await waiting.waitFor({ timeout: 32000 });
      assert.equal(await page.locator(".approval-answer:visible").count(), 0);
      await box.fill("等回复再决定下一轮");
      await shot("pending-question");
      await waiting.click();
      const card = page.locator(".approval:visible").filter({ hasText: memberQuestion.prompt });
      await card.locator(".approval-answer").fill(memberQuestion.answer);
      await shot("answer-question");
      await card.getByRole("button", { name: "回答", exact: true }).click();
      await card.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: /返回群聊/ }).click();
      await page.locator('[data-bot-row^="group:"][aria-current="true"]').waitFor();
      assert.equal(await box.inputValue(), "等回复再决定下一轮");
      await box.fill("");
      await waiting.waitFor({ state: "hidden" });
    }
    await page
      .locator(".messages")
      .getByText(scopedReply, { exact: false })
      .first()
      .waitFor({ timeout: 38000 });
    await shot("group");
    const group = await openRegisteredGroup(win);
    await group.getByText(scopedReply).first().waitFor();
    await win.screenshot({ path: join(evidence, "same-group.png"), animations: "disabled" });
    const desktop = group.locator('[data-theme-surface="composer"] textarea:visible').first();
    await group.locator("[data-team-members]").click();
    const unopened = win.locator('[data-team-pending="qa"]');
    await unopened.getByText(roles.qa).waitFor();
    await win.screenshot({ path: join(evidence, "pending-member.png"), animations: "disabled" });
    assert.equal(await unopened.locator("button").count(), 1);
    await unopened.locator("button").click();
    assert.equal(await desktop.inputValue(), "@" + roles.qa + " ");
    await desktop.fill("@" + roles.qa + " " + secondGoal);
    const startAt = Date.now();
    await desktop.press("Enter");
    // Time the two distinct deliveries. A member reply should be visible
    // before the lead has had time to finish its own continuation.
    await page
      .locator('.bc-exchange[data-kind="reply"]')
      .filter({ hasText: "已复现。输错一次验证码" })
      .first()
      .waitFor({ timeout: 32000 });
    const replyAt = Date.now();
    await group.getByText(decision).first().waitFor({ timeout: 32000 });
    console.log("Pair delivery (ms)", { member: replyAt - startAt, lead: Date.now() - replyAt });
    await unopened.waitFor({ state: "hidden" });
    await win.locator("[data-team-member]").filter({ hasText: roles.qa }).waitFor();
    await page.locator(".messages").getByText(decision, { exact: false }).first().waitFor();
    await page
      .locator('.bc-exchange[data-kind="reply"]')
      .filter({ hasText: "已复现。输错一次验证码" })
      .first()
      .waitFor();
    await shot("from-desktop");
    const unsent = "断线前的群聊草稿";
    await box.fill(unsent);
    await disconnect(async () => {
      await page.locator(".bc-list .bc-note[role=status]").waitFor();
      await page.locator("[data-bot-mode] .composer textarea:visible").waitFor();
      assert.equal(await box.inputValue(), unsent);
      const submit = page.locator(".composer-submit-group button:visible");
      assert((await submit.count()) > 0);
      assert.equal(await page.locator(".composer-submit-group button:visible:enabled").count(), 0);
      assert.equal(await page.locator(".turn-line:visible").count(), 0);
      assert.doesNotMatch(
        await page.locator(".messages").innerText(),
        /Reply to message session-message-/,
      );
      await shot("offline");
    });
    await button("选择回复成员").waitFor({ timeout: 30000 });
    assert.equal(await box.inputValue(), unsent);
    await page.locator(".bc-title").click();
    const task = sheet.locator('[data-bot-task="qa"]');
    await task.waitFor();
    await shot("members");
    await task.click();
    const back = page.getByRole("button", { name: /返回群聊/ });
    await back.waitFor();
    await page
      .locator(".messages")
      .getByText("已复现。输错一次验证码", { exact: false })
      .first()
      .waitFor();
    assert.equal(await box.inputValue(), "");
    await shot("task");
    await back.click();
    await button("选择回复成员").waitFor();
    assert.equal(await box.inputValue(), unsent);
    await box.fill("");
    await page.locator(".messages").getByText(decision, { exact: false }).first().waitFor();
    if (process.argv[5])
      await verifyExpo({
        browser,
        win,
        evidence,
        errors,
        decision,
        privateAnswer,
        roles,
        dist: resolve(process.argv[5]),
      });
    assert.deepEqual(errors, []);
  } catch (e) {
    console.error("Paired", events, errors);
    if (page) {
      console.error((await page.locator("body").innerText()).slice(-700));
      await page.screenshot({ path: join(evidence, "paired-failure.png") }).catch(() => {});
    }
    throw e;
  } finally {
    await browser.close();
  }
}

async function verifyExpo({
  browser,
  win,
  evidence,
  errors,
  decision,
  privateAnswer,
  roles,
  dist,
  memberQuestion,
}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: "zh-CN",
    colorScheme: "light",
    serviceWorkers: "block",
  });
  const pair = await win.evaluate(() => window.codeshell.mobileRemote.pairingUrl());
  const url = new URL(pair.pairingUrl);
  assert.equal(url.hostname, "127.0.0.1");
  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.origin === "https://codeshell.site") return guestResponse(route);
    if (target.origin !== url.origin) return route.abort();
    if (target.pathname.startsWith("/api/")) return route.continue();
    const file = resolve(
      dist,
      "." + decodeURIComponent(target.pathname === "/" ? "/index.html" : target.pathname),
    );
    if (!file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  const { disconnect, holdReplies } = await pairingLink(context, url.origin);
  await context.grantPermissions(["local-network-access"], { origin: url.origin });
  const phone = await context.newPage();
  const wire = [];
  phone.on("websocket", (socket) => {
    wire.push(new URL(socket.url()).pathname);
    socket.on("socketerror", (err) => wire.push(String(err).slice(-90)));
    socket.on("framesent", ({ payload }) => {
      const m = JSON.parse(String(payload));
      wire.push(m.method ?? m.type);
    });
    socket.on("framereceived", ({ payload }) => {
      const m = JSON.parse(String(payload));
      wire.push(m.error?.message ?? m.type);
    });
    socket.on("close", () => wire.push("CLOSE"));
  });
  phone.setDefaultTimeout(12000);
  phone.on("pageerror", (err) => errors.push(err.message));
  const capture = (name) =>
    phone.screenshot({ path: join(evidence, "expo-" + name + ".png"), animations: "disabled" });
  const button = (name) => phone.getByRole("button", { name, exact: true });
  try {
    await phone.goto(url.origin);
    await button("跳过登录，扫码直连").click();
    await choosePairingImage(phone, url.href);
    await phone.getByRole("tab", { name: "Bot", exact: true }).click();
    await button("注册体验优化").waitFor();
    await phone.evaluate(() => document.fonts.ready);
    await capture("contacts");
    await button("注册体验优化").click();
    if (memberQuestion) {
      await phone
        .getByText(memberQuestion.prompt, { exact: false })
        .first()
        .waitFor({ timeout: 25000 });
      await phone.getByText("代为转达 · ", { exact: false }).first().waitFor();
      const answer = phone.getByPlaceholder("输入回答");
      // A paired browser has a different, unsent answer to the same question.
      assert.equal(await answer.inputValue(), "");
      await answer.fill(memberQuestion.answer);
      await button("返回").click();
      await button("注册体验优化").click();
      await answer.waitFor();
      assert.equal(await answer.inputValue(), memberQuestion.answer);
      await phone.getByText("一直等", { exact: true }).waitFor({ state: "hidden" });
      assert.equal(await phone.getByText("没能改为一直等", { exact: false }).count(), 0);
      await capture("lead-request");
      await button("回答").click();
      await phone.getByText(decision, { exact: false }).first().waitFor({ timeout: 45000 });
      assert.equal(await button("选择回复成员").count(), 0);
      await capture("leader");
      await phone.getByText("协作记录", { exact: true }).first().click();
      await phone.getByText("交接背景", { exact: true }).first().waitFor();
      await capture("handoff");
      return;
    }
    await phone.getByText(decision, { exact: false }).first().waitFor();
    await button("选择回复成员").waitFor();
    await phone.getByText("已复现。输错一次验证码", { exact: false }).first().waitFor();
    await phone.getByText("提交按钮没有重新启用", { exact: false }).first().waitFor();
    await capture("group");
    await button("群聊信息").click();
    await capture("members");
    await button(roles.qa).click();
    await phone.getByText("已复现。输错一次验证码", { exact: false }).first().waitFor();
    await capture("task");
    await phone.getByRole("button", { name: /返回群聊/ }).click();
    await button("选择回复成员").waitFor();
    await button("群聊信息").click();
    await button("关闭面板").click();
    const editor = phone.getByRole("textbox", { name: "消息输入框", exact: true });
    await editor.click();
    await editor.fill("请复核");
    await editor.press("ArrowLeft");
    await editor.press("ArrowLeft");
    await phone.keyboard.insertText("@");
    assert.equal(await editor.inputValue(), "请@复核");
    assert.equal(await editor.evaluate((e) => e.selectionStart), 2);
    const memberSuggestion = button("@" + roles.web + " · @web");
    await memberSuggestion.waitFor();
    await capture("inline-members");
    await memberSuggestion.tap();
    assert.equal(await editor.inputValue(), "请 @" + roles.web + " 复核");
    assert(await editor.evaluate((e) => document.activeElement === e), "member tap lost focus");
    await phone.keyboard.insertText("尽快");
    assert.equal(await editor.inputValue(), "请 @" + roles.web + " 尽快复核");
    await editor.fill("");
    await button("选择回复成员").click();
    await phone.getByRole("checkbox", { name: roles.web, exact: true }).click();
    await capture("mention");
    await button("完成").click();
    assert.equal(await editor.inputValue(), "@" + roles.web + " ");
    await disconnect(async () => {
      await phone.getByPlaceholder("连接恢复后可发送").waitFor();
      assert.equal(await editor.inputValue(), "@" + roles.web + " ");
      assert(await button("发送").isDisabled());
      assert.doesNotMatch(
        await phone.locator("body").innerText(),
        /Reply to message session-message-|DeepSeek V4/,
      );
      await capture("offline");
    });
    await button("选择回复成员").waitFor({ timeout: 30000 });
    assert.equal(await editor.inputValue(), "@" + roles.web + " ");
    await button("返回").click();
    await phone.getByText("[草稿]", { exact: false }).first().waitFor();
    await capture("saved");
    await button("注册体验优化").click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "@" + roles.web + " ");
    await editor.fill("");
    await button("返回").click();
    await button(roles.web).click();
    await phone.getByText(privateAnswer, { exact: false }).first().waitFor();
    assert.equal(await button("选择回复成员").count(), 0);
    await phone.getByRole("textbox", { name: "消息输入框" }).waitFor();
    await capture("direct");
    await editor.fill("如果连续失败三次呢？");
    await button("发送").click();
    await phone
      .getByText("两种情况都保留手机号。", { exact: false })
      .first()
      .waitFor({ timeout: 25000 });
    await button("停止").waitFor({ state: "hidden" });
    await capture("follow-up");
    await button("聊天信息").click();
    const another = "新开的私聊还没写完";
    await holdReplies(async () => {
      await button("新开对话").click();
      await phone.getByText("正在打开会话", { exact: false }).first().waitFor();
      await editor.fill(another);
      await editor.press("ArrowLeft");
      assert(await button("发送").isDisabled());
      await capture("confirming");
    });
    await button("聊天信息").waitFor();
    assert.equal(await editor.inputValue(), another);
    await phone.waitForFunction(
      () => !!document.querySelector('[aria-label="发送"]:not([aria-disabled="true"])'),
    );
    assert(
      await editor.evaluate((e) => document.activeElement === e),
      "focus lost during creation",
    );
    await phone.keyboard.insertText("做");
    assert.equal(await editor.inputValue(), another.slice(0, -1) + "做" + another.slice(-1));
    await editor.fill(another);
    await button("返回").click();
    const previous = button(roles.web);
    assert((await previous.innerText()).includes(another), "newest draft missing from list");
    await previous.click();
    await editor.waitFor();
    await button("聊天信息").waitFor();
    assert.equal(await editor.inputValue(), another);
    assert(
      await editor.evaluate((e) => document.activeElement !== e),
      "focus leaked to another chat",
    );
    await capture("resumed");
    await editor.fill("");
    await button("返回").click();
    const local = "单聊草稿留在这台手机";
    await button(roles.qa).click();
    await editor.fill(local);
    await button("返回").click();
    await button(roles.lead).click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "");
    await button("返回").click();
    await button(roles.qa).click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), local);
    await editor.fill("");
    await button("返回").click();
    await button("发起群聊").click();
    for (const label of [roles.web, roles.qa])
      await phone.getByRole("checkbox", { name: label, exact: true }).click();
    await capture("new");
    await button("开始群聊").click();
    await button("选择回复成员").waitFor();
    await capture("empty");
    console.log("PASS Expo real pairing, group, private follow-up, new chat");
  } catch (error) {
    console.error(
      "Expo",
      wire.slice(-35),
      errors,
      (await phone.locator("body").innerText()).slice(-600),
    );
    await capture("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
