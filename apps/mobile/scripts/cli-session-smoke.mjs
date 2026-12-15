import { identity, workRead } from "./work-fixture.mjs";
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
  const viewport =
    process.env.MOBILE_COMPOSER_WIDTH === "320"
      ? { width: 320, height: 740 }
      : { width: 390, height: 844 };
  const page = await browser.newPage({
    viewport,
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8_000);
  const sent = [];
  const enhanced = process.env.MOBILE_COMPOSER_TEST === "1";
  const errors = [];
  const cwd = "/fixture/library";
  const thread = "codex-test-thread";
  const roomId = "codex-fixture-room";
  const modelKey = "codex/fixture";
  let room;
  let busy = true;
  let ack;
  const diagnostic =
    "Codex thread-store conflict: thread codex-test-thread already has an active writer";
  const rgb = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
  ];
  const shot = async (name) => {
    if (process.argv[3])
      await page.screenshot({
        path: process.argv[3] + "/" + viewport.width + "-" + name + ".png",
        animations: "disabled",
      });
  };
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  const claudeThread = "claude-recent-thread";
  await page.route("**/api/v1/desktop/session", (route) => route.fulfill({ json: { ok: true } }));
  const roomImage = "att_aaaaaaaaaaaaaaaa_11111111-1111-1111-1111-111111111111";
  const reads = [];
  await page.route("**/api/v1/session-attachments/content?**", (route) => {
    const q = new URL(route.request().url()).searchParams;
    assert.equal(q.get("attachmentId"), roomImage);
    assert.equal(q.get("roomId"), roomId);
    assert.equal(q.get("thread"), thread);
    assert.equal(q.get("workspace"), cwd);
    assert.equal(q.get("seq"), "1");
    assert.equal(q.get("offset"), "42");
    reads.push(q.get("variant"));
    const body = Buffer.from(rgb[0], "base64");
    return route.fulfill({
      body,
      contentType: "image/png",
      headers: { "content-length": String(body.length) },
    });
  });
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
      if(enhanced && workRead(ws,event))return;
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
          send({
            type: "auth.ok",
            device: { id: "phone", name: "Phone" },
            ...(enhanced && {sessionReadHostId:identity.sessionReadHostId}),
            capabilities: {
              ccRoomModelSelection: 1,
              turnQueue: 1,
              ...(enhanced && { composer: 1, roomRecovery: 1, fileAttachments: 1 }),
            },
          });
          break;
        case "auth.device":
          send({
            type: "auth.ok",
            device: { id: "phone", name: "Phone" },
            ...(enhanced && {sessionReadHostId:identity.sessionReadHostId}),
            capabilities: {
              ccRoomModelSelection: 1,
              turnQueue: 1,
              ...(enhanced && { composer: 1, roomRecovery: 1, fileAttachments: 1 }),
            },
          });
          break;
        case "composer.read":
        case "composer.setMode":
          assert.ok(enhanced && room && !room.observing);
          assert.deepEqual(event.target, { kind: "codex", id: roomId, sessionId: thread });
          if (event.type === "composer.setMode") room.permissionMode = event.mode;
          reply("composer.result", {
            catalog: {
              target: event.target,
              approval: {
                revision: "a".repeat(64),
                current: room.permissionMode,
                options: [
                  {
                    value: "default",
                    label: "只读",
                    description: "在只读沙箱中运行。",
                    risk: "normal",
                  },
                  {
                    value: "acceptEdits",
                    label: "工作区写入",
                    description: "允许在工作区内写入。",
                    risk: "elevated",
                  },
                  {
                    value: "bypassPermissions",
                    label: "完全访问",
                    description: "高风险，关闭沙箱并跳过批准。",
                    risk: "high",
                  },
                ],
              },
            },
          });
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
            ...(enhanced &&
              event.sessionId === thread && {
                roomActivity: [
                  {
                    seq: 1,
                    ts: 1,
                    from: "user",
                    type: "text",
                    text: "附件 · #1",
                    attachments: [
                      {
                        name: "记录.png",
                        mime: "image/png",
                        size: 69,
                        attachmentId: roomImage,
                        offset: 42,
                        preview: "thumbnail",
                      },
                    ],
                  },
                ],
              }),
            messages: [
              ...(event.sessionId === thread
                ? Array.from({ length: 30 }, (_, index) => ({
                    role: "user",
                    text: "近期记录 " + index,
                  }))
                : []),
              { role: "user", text: "之前的讨论" },
              { role: "assistant", text: "**记录已恢复**", ts: 2 },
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
        case "room.check":
          assert.ok(enhanced);
          assert.equal(event.roomId, roomId);
          assert.equal(event.sessionId, thread);
          if (event.input) {
            assert.equal(event.input.clientMessageId, ack.id);
            assert.deepEqual(event.input.attachments, ack.images);
          }
          reply("room.checked", {
            writer: busy ? "occupied" : "clear",
            ...(busy && { diagnostic }),
            ...(event.input && { clientMessageId: ack.id, delivery: "unknown" }),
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
          if (event.text === "三张图") {
            assert.equal(event.expectedSessionId, thread);
            assert.deepEqual(
              event.attachments.map((a) => a.dataUrl.split(",")[1]),
              rgb,
            );
            if (busy)
              reply("room.error", {
                reason: "writer_occupied",
                delivery: "rejected",
                message: "未发送",
                diagnostic,
                clientMessageId: event.clientMessageId,
              });
            else
              ack = {
                id: event.clientMessageId,
                images: event.attachments,
                deliver: (roomId) =>
                  send({ type: "room.accepted", roomId, clientMessageId: event.clientMessageId }),
              };
            break;
          }
          if (event.text === "下一步核对") {
            const target = { kind: "room", roomId };
            const clientMessageId = event.clientMessageId;
            send({ type: "chat.queued", target, clientMessageId, entryId: "entry-1", position: 1 });
            send({
              type: "queue.state",
              target,
              epoch: "epoch-1",
              revision: 1,
              entries: [
                {
                  id: "entry-1",
                  clientMessageId,
                  text: event.text,
                  attachments: [],
                  status: "queued",
                  createdAt: Date.now(),
                  ownDevice: true,
                },
              ],
            });
            break;
          }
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

  if (enhanced) {
    await page.getByRole("img", { name: "记录.png" }).waitFor();
    assert.ok(reads.length && reads.every((value) => value === "thumbnail"));
    await button("查看图片 记录.png").click();
    await button("关闭图片").waitFor();
    await page.waitForFunction(() =>
      [...document.images].some(
        (img) => img.getBoundingClientRect().width > 200 && img.src.startsWith("data:image/png"),
      ),
    );
    await shot("room-picture");
    await button("关闭图片").click();
    assert.equal(reads.filter((x) => x === null).length, 1);
  }
  // Both providers end with the same marker. Require the Codex-only rows
  // and a measured scroll range before trying to page the virtualized list.
  await page.getByText("近期记录 29", { exact: true }).waitFor();
  const scrollBox = await page.waitForFunction(() => {
    const node = Array.from(globalThis.document.querySelectorAll("*")).find(
      (el) => el.textContent === "记录已恢复",
    );
    for (let el = node?.parentElement; el; el = el.parentElement) {
      if (
        el.textContent.includes("近期记录 29") &&
        el.clientHeight > 0 &&
        el.scrollHeight > el.clientHeight &&
        ["auto", "scroll"].includes(globalThis.getComputedStyle(el).overflowY)
      )
        return el;
    }
    return null;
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

  if (enhanced) {
    await button("重新检查").click();
    await page.getByText(/会话正在使用中/).waitFor();
    assert.ok(await button("继续对话 / 接管").isDisabled());
    await button("查看错误详情").click();
    await page.getByText(diagnostic, { exact: true }).waitFor();
    // The inverted FlatList must leave both ends readable under the open diagnostic.
    for (const [end, label] of [
      ["oldest", "最早的记录"],
      ["latest", "记录已恢复"],
    ]) {
      await scrollBox.evaluate((el, old) => {
        el.scrollTop = old ? el.scrollHeight : 0;
      }, end === "oldest");
      const row = page.getByText(label, { exact: true });
      await row.waitFor();
      await page.waitForFunction((label) => {
        const el = [...document.querySelectorAll("*")].find(
          (n) => n.textContent === label && !n.childElementCount,
        );
        if (!el) return false;
        const { left, top, bottom, width } = el.getBoundingClientRect();
        return [top + 2, bottom - 2].every((y) =>
          el.contains(document.elementFromPoint(left + width / 2, y)),
        );
      }, label);
      await shot("observing-" + end);
    }
    await shot("observing");
    busy = false;
    await button("重新检查").click();
    await page.getByText(/电脑未发现受管进程占用/).waitFor();
    assert.equal(sent.filter((e) => e.type === "ccRoom.takeOver").length, 0);
  }
  await page.getByRole("button", { name: "继续对话 / 接管" }).click();
  await page.getByText(/Codex 默认的只读沙箱/).waitFor();
  await page.getByRole("button", { name: "确认接管" }).click();
  await page.getByRole("button", { name: "下条消息的模型" }).click();
  await page.getByRole("radio", { name: "Codex Fixture" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  if (enhanced) {
    await button("权限模式").click();
    await page.getByRole("radio", { name: /完全访问/ }).click();
    await page.getByText(/Codex 将关闭沙箱并跳过批准/).waitFor();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.getByRole("radio", { name: /工作区写入/ }).click();
    await button("权限模式").click();
    await page.getByRole("radio", { name: /工作区写入/ }).waitFor();
    await page.getByRole("radio", { name: /工作区写入/, checked: true }).waitFor();
    if (process.argv[3])
      await page.screenshot({
        path: process.argv[3] + "/" + viewport.width + "-room-mode.png",
        animations: "disabled",
      });
    await button("关闭").click();
    assert.equal(room.permissionMode, "acceptEdits");
    assert.equal(sent.filter((e) => e.type === "composer.setMode").length, 1);
  } else assert.equal(await button("权限模式").count(), 0);
  await button("下条消息的模型").getByText("Codex Fixture").waitFor();
  if (enhanced) {
    busy = true;
    await page.getByLabel("消息输入框").fill("三张图");
    await button("添加附件").click();
    const picker = page.waitForEvent("filechooser");
    await button("选择文件").click();
    await (
      await picker
    ).setFiles(
      rgb.map((bytes, index) => ({
        name: index + ".png",
        mimeType: "image/png",
        buffer: Buffer.from(bytes, "base64"),
      })),
    );
    for (let i = 0; i < 3; i++) await page.getByLabel("移除 " + i + ".png").waitFor();
    const third = page.getByLabel("移除 2.png");
    const scroll = await third.evaluate((el) => {
      for (let box = el.parentElement; box; box = box.parentElement) {
        if (!["scroll", "auto"].includes(getComputedStyle(box).overflowX)) continue;
        box.scrollLeft = box.scrollWidth;
        return box.scrollLeft;
      }
    });
    if (viewport.width === 320) assert.ok(scroll > 0);
    assert.ok((await third.boundingBox()).x + 44 <= viewport.width);
    await shot("third");
    await button("查看图片 2.png").click();
    await button("关闭图片").click();
    await third.click();
    await third.waitFor({ state: "hidden" });
    await shot("removed");
    await button("添加附件").click();
    const again = page.waitForEvent("filechooser");
    await button("选择文件").click();
    await (
      await again
    ).setFiles({ name: "2.png", mimeType: "image/png", buffer: Buffer.from(rgb[2], "base64") });
    await third.waitFor();
    await button("发送").click();
    await page.getByText(/消息未发送，草稿已保留/).waitFor();
    await shot("refusal");
    assert.equal(await page.getByLabel("消息输入框").inputValue(), "三张图");
    assert.equal(room.permissionMode, "acceptEdits");
    busy = false;
    await button("重新检查").click();
    await page.getByText(/电脑未发现受管进程占用/).waitFor();
    await button("发送").click();
    await page.getByText("等待核对送达记录", { exact: true }).waitFor({ timeout: 22000 });
    await shot("unknown-images");
    assert.equal(
      await page.getByLabel("消息输入框").isEditable(),
      false,
      "editing would detach the three images from the unresolved input",
    );
    const checks = () => sent.filter((e) => e.type === "room.check" && e.input).length;
    const before = checks();
    await button("核对送达记录").click();
    await page.getByText("等待核对送达记录", { exact: true }).waitFor();
    const attempts = sent.filter((e) => e.type === "room.send");
    assert.equal(attempts[0].clientMessageId, attempts[1].clientMessageId);
    ack.deliver("different");
    await page.waitForTimeout(200);
    assert.ok(checks() > before);
    assert.equal(sent.filter((e) => e.type === "room.send").length, 2);
    assert.equal(await page.getByLabel("消息输入框").inputValue(), "三张图");
    assert.ok(await page.getByText(/无法确认消息是否已送达/).count());
    ack.deliver(roomId);
    await page.getByLabel("移除 2.png").waitFor({ state: "hidden" });
    assert.equal(await page.getByText(/无法确认消息是否已送达/).count(), 0);
    assert.equal(await page.getByLabel("消息输入框").inputValue(), "");
  }
  await page.getByLabel("消息输入框").fill("继续整理讨论");
  await page.getByLabel("发送", { exact: true }).click();
  await page.waitForFunction(
    () => globalThis.document.querySelector('[aria-label="消息输入框"]')?.value === "",
  );
  await page.getByLabel("消息输入框").fill("下一步核对");
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText(/已排队/).waitFor();
  assert.equal(await page.getByLabel("消息输入框").inputValue(), "");
  await button("下条消息的模型").click();
  assert.equal(await page.getByRole("radio", { name: "Codex Fixture" }).isDisabled(), true);
  await button("关闭").click();
  const turns = sent.filter((event) => event.type === "room.send");
  assert.deepEqual(
    turns.map(({ roomId: id, text }) => [id, text]),
    [
      ...(enhanced
        ? [
            [roomId, "三张图"],
            [roomId, "三张图"],
          ]
        : []),
      [roomId, "继续整理讨论"],
      [roomId, "下一步核对"],
    ],
  );
  assert.equal(
    sent.some((event) => event.type === "chat.send"),
    false,
  );
  for (const turn of turns) {
    assert.equal(turn.queue, true);
    assert.deepEqual(Object.keys(turn).sort(), [
      "attachments",
      "clientMessageId",
      ...(enhanced ? ["expectedSessionId"] : []),
      "queue",
      "roomId",
      "text",
      "type",
    ]);
  }
  const settings = sent.filter(
    (event) => event.type === "ccRoom.openSession" && event.roomId === roomId,
  );
  assert.deepEqual(
    settings.map(({ mode, modelKey: key }) => [mode, key]),
    [["default", modelKey]],
  );
  await page.getByLabel("返回会话列表").click();
  await button("Codex 读书笔记").waitFor();
  assert.equal(
    sent.some((event) => event.type === "ccRoom.unsubscribeTranscript" && event.roomId === roomId),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: drawer external-session discovery by time, project and provider, restored the transcript, took over, changed the room model without overriding permissions, and sent only to the bound CLI room.",
  );
} finally {
  await browser.close();
}
