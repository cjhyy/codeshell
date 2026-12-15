// Run against an offline Expo export on loopback. No real pairing, terminal or model.
import { identity, workRead } from "./work-fixture.mjs";
import { pairAsGuest } from "./guest-pairing.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  for (const width of [320, 390]) {
    const height = width === 320 ? 640 : 844;
    const page = await browser.newPage({
      viewport: { width, height },
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
      timezoneId: "Asia/Singapore",
      colorScheme: width === 390 ? "dark" : "light",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(4200);
    const now = Date.UTC(2026, 11, 14, 4, 30);
    await page.clock.install({ time: now });
    const errors = [],
      events = [],
      gets = [],
      posts = [],
      paths = [];
    page.on("pageerror", (e) => errors.push(e.name));
    let socket,
      release,
      releaseAuth,
      holdAuth = false,
      mode = "ready",
      hostId = identity.sessionReadHostId;
    const session = {
      sessionId: "same",
      title: "沿岸路线校对",
      source: "native",
      createdAt: now - 80000,
      projectId: "atlas",
    };
    const content = Array.from({ length: 38 }, (_, i) => [
      "assistant_message",
      "段落 " + (i + 1) + " · 核对路线文字与标注，保留中英文名称。",
    ]);
    const room = {
      kind: "codex",
      id: "room",
      name: "地图校样",
      cwd: "/draft",
      open: true,
      observing: true,
      sessionId: "external",
      permissionMode: "default",
      createdAt: now - 80000,
      lastActiveAt: now,
    };
    const auth = () => ({
      ...identity,
      sessionReadHostId: hostId,
      host: { environmentId: hostId, name: "Studio Mac" },
      workAttachmentUploads: 1,
      capabilities: { turnQueue: 1, fileAttachments: 1 },
    });
    const model = { label: "Atlas Mini", token: "a".repeat(22) };
    const limits = {
      maxBodyBytes: 98304,
      maxMessages: 12,
      maxMessageChars: 4000,
      maxTotalChars: 16000,
      maxReplyChars: 6000,
      maxReplyTokens: 1024,
      timeoutMs: 60000,
      dedupeTtlMs: 600000,
      dedupeEntries: 64,
    };
    let workspace;
    await page.route("**/*", async (r) => {
      const req = r.request(),
        path = new URL(req.url());
      if (path.origin !== url.origin) return r.abort();
      const p = path.pathname;
      if (!p.startsWith("/api/")) return r.continue();
      paths.push(req.method() + " " + p);
      const finish = (json, status = 200) =>
        r.fulfill({ json, status, headers: { "Cache-Control": "no-store" } }).catch(() => {});
      if (p === "/api/v1/desktop/session") return finish({ ok: true });
      assert.ok(req.method() === "GET" || p === "/api/v1/mobile-workbench/quick-chat");
      if (p === "/api/v1/panels") return finish({ panels: [] });
      if (p.endsWith("/tasks"))
        return finish({
          schemaVersion: 1,
          tasks: [],
          partial: false,
          truncated: false,
          refreshedAt: now,
        });
      if (p.endsWith("/external-sessions"))
        return finish({
          enabled: true,
          sessions:
            path.searchParams.get("source") === "codex"
              ? [
                  {
                    source: "codex",
                    sessionId: room.sessionId,
                    cwd: room.cwd,
                    title: "外部校样",
                    lastActiveAt: now,
                  },
                ]
              : [],
          next: null,
        });
      if (p !== "/api/v1/mobile-workbench/quick-chat") return finish({}, 404);
      assert.equal(path.search, "");
      assert.equal(
        req.headers()["x-codeshell-workspace"],
        workspace && encodeURIComponent(workspace),
      );
      const kind = mode;
      if (req.method() === "GET") {
        gets.push(kind);
        if (kind === "old") return finish({}, 404);
        if (kind === "unavailable")
          return finish({ schemaVersion: 1, available: false, reason: "model_unavailable" });
        return finish({ schemaVersion: 1, available: true, model, limits });
      }
      assert.equal(req.method(), "POST");
      const q = req.postDataJSON();
      posts.push(q);
      assert.deepEqual(Object.keys(q).sort(), ["messages", "modelToken", "requestId"]);
      assert.ok(/^[A-Za-z0-9_-]{8,64}$/.test(q.requestId) && !q.requestId.startsWith("qchat-"));
      assert.equal(q.modelToken, model.token);
      assert.ok(q.messages.length % 2 === 1 && q.messages.length <= 11);
      let total = 0;
      for (const [i, m] of q.messages.entries()) {
        assert.deepEqual(Object.keys(m).sort(), ["content", "role"]);
        assert.equal(m.role, i % 2 ? "assistant" : "user");
        total += [...m.content].length;
      }
      assert.ok(total <= 16000);
      if (kind === "busy") return finish({ code: "busy", retry: "same_request" }, 429);
      if (kind === "denied") return finish({}, 401);
      if (kind === "changed") {
        model.token = "b".repeat(22);
        return finish({ code: "model_changed", retry: "same_request", model }, 409);
      }
      const response = {
        schemaVersion: 1,
        requestId: q.requestId,
        model: { ...model },
        reply: { content: "答复 " + posts.length + " · 沿海步道，向东看日出。" },
      };
      if (kind === "long") {
        response.reply.content = [
          ...("答复 5 · " + "Windward headland · 沿海步道与日出观景点。🌊\n".repeat(300)),
        ]
          .slice(0, 6000)
          .join("");
        response.reply.truncated = true;
      }
      if (kind === "duplicate") {
        response.duplicate = true;
        response.reply.truncated = response.reply.sanitized = true;
      }
      if (kind === "hold")
        await new Promise((done) => {
          release = done;
        });
      return finish(response);
    });
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
      ws.onMessage((raw) => {
        socket = ws;
        const e = JSON.parse(raw);
        events.push(e.method || e.type);
        const reply = (type, body) =>
          ws.send(
            JSON.stringify({
              type,
              requestId: e.requestId,
              roomId: e.roomId,
              sessionId: e.sessionId,
              ...body,
            }),
          );
        if (e.method === "session-v2/sessions/list" && e.params.projectId === "atlas")
          return reply("session.v2.reply", {
            result: {
              hostId,
              projectId: "atlas",
              directoryVersion: 1,
              sessions: [{ ...session, hostId }],
            },
          });
        if (workRead(ws, e, { hostId, content })) return;
        switch (e.type) {
          case "pair.complete":
            return reply("pair.ok", { device: identity.device });
          case "auth.device":
            if (holdAuth) {
              releaseAuth = () => reply("auth.ok", auth());
              return;
            }
            return reply("auth.ok", auth());
          case "room.projects":
            return reply("room.projects.ok", {
              projects: [{ id: "atlas", name: "图册", path: "/fixture" }],
            });
          case "session.list":
            return reply("session.list.ok", {
              sessions: [],
              nextCursor: null,
              awaitingApprovalSessionIds: [],
            });
          case "session.select":
            return reply("permission.mode", { mode: "default" });
          case "session.history":
            return reply("session.history.ok", { events: [] });
          case "room.list":
            return reply("room.list.ok", { rooms: [room] });
          case "room.history":
            return reply("room.history.ok", {
              messages: [],
              latestSeq: 0,
              page: { snapshotId: "fixture", throughSeq: 0, complete: true },
            });
          case "ccRoom.probe":
            return reply("ccRoom.probe.ok", { kind: e.kind, available: true });
          case "ccRoom.openSession":
            return reply("ccRoom.opened", {
              roomId: room.id,
              status: "observing",
              permissionMode: "default",
            });
          case "ccRoom.subscribeTranscript":
            return reply("ccRoom.transcriptSubscribed", {
              active: true,
              roomCursor: 0,
              messages: [{ role: "assistant", text: "历史校样" }],
              totalCount: 1,
              startIndex: 0,
              hasMore: false,
            });
        }
      }),
    );
    const btn = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
    const txt = (name) => page.getByText(name, { exact: true }).filter({ visible: true });
    const shot = async (name) => {
      await page.evaluate(() => globalThis.document.fonts.ready);
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.argv[3] + "/" + width + "-quick-" + name + ".png" });
    };
    const wait = async (test) => {
      for (let i = 0; i < 180; i++) {
        if (test()) return;
        await page.waitForTimeout(20);
      }
      assert.fail("expected synthetic request");
    };
    const input = page.getByLabel("快聊输入框");
    const send = btn("发送快聊");
    const open = async (cwd, ready = true) => {
      const n = gets.length;
      workspace = cwd;
      await btn("快聊").last().click();
      await input.waitFor();
      if (ready) await txt(model.label).waitFor();
      await wait(() => gets.length > n);
      assert.equal(gets.length, n + 1);
    };
    const close = btn("关闭快聊");
    const absent = (loc) => loc.waitFor({ state: "hidden" });
    const discard = async () => {
      await close.click();
      await btn("丢弃并关闭").click();
      await absent(input);
    };
    try {
      await pairAsGuest(page, url);
      const next = btn(/^继续会话/);
      await next.waitFor();
      assert.equal(gets.length, 0);
      await open();
      await shot("home");
      await btn("快聊说明").click();
      await txt(/电脑在内存/).waitFor();
      await shot("privacy");
      await btn("知道了").click();
      await input.fill("快聊测试 🌊\n沿海路线上哪里适合看日出？");
      await page.setViewportSize({ width, height: height - 240 });
      await shot("keyboard");
      mode = "hold";
      await send.dblclick();
      await wait(() => release);
      assert.equal(posts.length, 1);
      await btn("停止等待").waitFor();
      await shot("waiting");
      await page.setViewportSize({ width, height });
      await page.keyboard.press("Escape");
      await shot("confirm");
      await btn("继续快聊").click();
      release();
      await txt(/答复 1 ·/).waitFor();
      assert.equal(await input.inputValue(), "");
      mode = "duplicate";
      await input.fill("能再短些吗？");
      await send.click();
      await txt(/回复已截断/).waitFor();
      assert.equal(await txt(/答复 2 ·/).count(), 1);
      assert.deepEqual(
        posts[1].messages.map((m) => m.role),
        ["user", "assistant", "user"],
      );
      await shot("thread");
      const clear = async () => {
        await btn("清空快聊").click();
        await btn("确认清空").click();
        assert.equal(await input.inputValue(), "");
      };
      await clear();
      await absent(txt(/答复 2 ·/));
      const long = "🌊".repeat(4000);
      await input.fill(long + "x");
      await txt("问题过长").waitFor();
      assert.ok(await send.isDisabled());
      assert.ok((await input.inputValue()) === long + "x");
      await input.fill(long);
      mode = "busy";
      await send.click();
      await txt(/电脑正忙/).waitFor();
      assert.equal(posts.length, 3);
      assert.ok(posts[2].messages[0].content === long);
      mode = "changed";
      await send.click();
      await btn("确认新模型").waitFor();
      assert.equal(posts.length, 4);
      assert.equal(posts[2].requestId, posts[3].requestId);
      assert.ok(await send.isDisabled());
      await shot("model");
      await btn("确认新模型").click();
      mode = "long";
      await send.click();
      await txt(/答复 5 ·/).waitFor();
      assert.notEqual(posts[3].requestId, posts[4].requestId);
      await shot("long");
      assert.equal([...(await txt(/答复 5 ·/).innerText())].length, 6000);
      mode = "ready";
      await clear();
      for (let i = 1; i <= 7; i++) {
        await input.fill("第 " + i + " 次核对");
        if (i === 7) await txt(/仅发送最近/).waitFor();
        await send.click();
        await txt(new RegExp("答复 " + (5 + i) + " ·")).waitFor();
        assert.equal(posts.length, 5 + i);
        assert.equal(posts.at(-1).messages.length, Math.min(11, 2 * i - 1));
      }
      assert.equal(posts.at(-1).messages[0].content, "第 2 次核对");
      await txt("较早的对话未发送给模型").waitFor();
      await txt("第 1 次核对").waitFor();
      await shot("context");
      const inView = async (loc) =>
        loc.evaluate((el) => {
          const box = el.getBoundingClientRect();
          for (let p = el.parentElement; p; p = p.parentElement) {
            if (["scroll", "auto"].includes(globalThis.getComputedStyle(p).overflowY)) {
              const frame = p.getBoundingClientRect();
              return box.top >= frame.top - 1 && box.bottom <= frame.bottom + 1;
            }
          }
          return false;
        });
      assert.ok(await inView(txt(/答复 12 ·/)), "latest reply should stay above the composer");
      await clear();
      const hold = async () => {
        mode = "hold";
        release = undefined;
        const n = posts.length;
        await send.click();
        await wait(() => release);
        assert.equal(posts.length, n + 1);
        await btn("停止等待").waitFor();
      };
      await input.fill("待确认答复");
      await hold();
      await btn("停止等待").click();
      const acknowledge = btn("了解，再次提问");
      await acknowledge.waitFor();
      assert.ok(await send.isDisabled());
      release();
      await shot("cancel");
      assert.equal(await input.inputValue(), "待确认答复");
      assert.equal(posts.length, 13);
      await acknowledge.click();
      await hold();
      assert.notEqual(posts[12].requestId, posts[13].requestId);
      await page.clock.fastForward(61000);
      await btn("停止等待").waitFor();
      await page.clock.fastForward(9500);
      await acknowledge.waitFor();
      release();
      assert.equal(await input.inputValue(), "待确认答复");
      await acknowledge.click();
      await hold();
      const initial = gets.length;
      holdAuth = true;
      await socket.close();
      await txt(/连接中断/).waitFor();
      assert.equal(await input.inputValue(), "待确认答复");
      await shot("offline");
      release();
      mode = "ready";
      await page.clock.fastForward(3500);
      await wait(() => releaseAuth);
      holdAuth = false;
      releaseAuth();
      await acknowledge.waitFor();
      assert.equal(gets.length, initial + 1);
      assert.equal(posts.length, 15);
      await absent(txt(/答复 1[345] ·/));
      await discard();
      mode = "unavailable";
      await open(undefined, false);
      await btn("重新读取").waitFor();
      mode = "ready";
      await btn("重新读取").click();
      await txt(model.label).waitFor();
      await close.click();
      await next.click();
      const original = page.getByLabel("消息输入框");
      await original.fill("图例核对 · 草稿");
      await btn("添加附件").click();
      const choosing = page.waitForEvent("filechooser");
      await btn("选择文件").click();
      await (
        await choosing
      ).setFiles({ name: "legend.txt", mimeType: "text/plain", buffer: Buffer.from("map") });
      const attachment = page.getByLabel("移除 legend.txt");
      await attachment.waitFor();
      const conversation = await page.getByText(/段落 38/).evaluateHandle((el) => {
        for (let p = el; p; p = p.parentElement)
          if (["scroll", "auto"].includes(globalThis.getComputedStyle(p).overflowY)) return p;
      });
      await conversation.evaluate((el) => {
        el.scrollTop = 680;
      });
      await page.waitForTimeout(240);
      const position = () => conversation.evaluate((el) => el.scrollTop);
      const anchor = await position();
      assert.ok(anchor > 0);
      const start = events.length;
      await open("/fixture");
      await input.fill("来自会话的独立提问");
      await send.click();
      await txt(/答复 16 ·/).waitFor();
      assert.equal(posts[15].messages.length, 1);
      await discard();
      await attachment.waitFor();
      assert.equal(await original.inputValue(), "图例核对 · 草稿");
      assert.equal(await position(), anchor);
      assert.deepEqual(
        events.slice(start).filter((e) => /session.select|^room[.]|session.create/.test(e)),
        [],
      );
      await shot("return");
      await btn("会话与项目").click();
      await btn("房间").click();
      await btn(/^Codex · 地图校样/).click();
      await btn("返回房间列表").waitFor();
      await open("/draft");
      await page.keyboard.press("Escape");
      await absent(input);
      await btn("返回房间列表").waitFor();
      await btn("关闭面板").click();
      await page.getByRole("switch", { name: "外部会话" }).click();
      await btn("外部校样").click();
      await txt("历史校样").waitFor();
      const queue = (revision) =>
        socket.send(
          JSON.stringify({
            type: "queue.state",
            epoch: "one",
            revision,
            target: { kind: "room", roomId: "room" },
            entries: [
              {
                id: "entry-1",
                clientMessageId: "fresh-id",
                text: "待处理的原房间消息 " + revision,
                attachments: [],
                status: "queued",
                createdAt: now,
                ownDevice: true,
              },
            ],
          }),
        );
      queue(1);
      await txt("待处理的原房间消息 1").waitFor();
      await open("/draft");
      queue(2);
      await input.fill("独立问答，保留房间");
      await send.click();
      await txt(/答复 17 ·/).waitFor();
      await discard();
      await txt("待处理的原房间消息 2").waitFor();
      await txt("历史校样").waitFor();
      await shot("external");
      await page.getByLabel("返回会话列表").click();
      await btn("关闭面板").click();

      await attachment.waitFor();
      assert.equal(await original.inputValue(), "图例核对 · 草稿");
      await open("/fixture");
      await input.fill("不应跨电脑");
      await hold();
      hostId = "00000000-0000-4000-8000-000000000002";
      socket.send(JSON.stringify({ type: "auth.ok", ...auth() }));
      await absent(input);
      release();
      await txt(/工作会话授权已结束/).waitFor();
      assert.ok(await btn("快聊").isDisabled());
      await shot("switch");
      socket.send(
        JSON.stringify({ type: "auth.ok", ...auth(), device: { id: "second", name: "Phone" } }),
      );
      await next.waitFor();
      mode = "ready";
      await open();
      assert.equal(await input.inputValue(), "");
      await absent(txt(/答复 18 ·/));
      mode = "denied";
      await input.fill("不应跨配对");
      await send.click();
      await absent(input);
      assert.equal(posts.length, 19);
      mode = "ready";
      await open();
      assert.equal(await input.inputValue(), "");
      await close.click();
      const tab = (name) => page.getByRole("tab", { name, exact: true });
      await tab("设置").click();
      await btn("手机设置").click();
      await btn(/界面语言/).click();
      await page.getByRole("radio", { name: "English" }).click();
      await tab("Sessions").click();
      await btn("Quick chat").click();
      const english = page.getByLabel("Quick chat question");
      await english.fill("How far can we walk along the coast? 🐚");
      await page.setViewportSize({ width, height: height - 240 });
      await shot("english");
      mode = "hold";
      release = undefined;
      await btn("Send question").click();
      await btn("Stop waiting").waitFor();
      await wait(() => release);
      await page.setViewportSize({ width, height });
      await page.keyboard.press("Escape");
      await btn("Discard and close").click();
      await absent(english);
      release();
      mode = "old";
      await btn("Quick chat").click();
      await txt(/Update the computer app/).waitFor();
      await absent(txt(/答复 20 ·/));
      assert.ok(await btn("Send question").isDisabled());
      await btn("Close quick chat").click();
      await absent(btn("Quick chat"));
      assert.equal(posts.length, 20);
      assert.equal(new Set(posts.map((q) => q.requestId)).size, 19);
      assert.equal(events.filter((e) => e === "session.select").length, 2);
      assert.equal(events.filter((e) => e === "ccRoom.unsubscribeTranscript").length, 1);
      assert.deepEqual(
        [...new Set(paths)].sort(),
        [
          "GET /api/v1/mobile-workbench/external-sessions",
          "GET /api/v1/mobile-workbench/quick-chat",
          "GET /api/v1/mobile-workbench/tasks",
          "POST /api/v1/desktop/session",
          "POST /api/v1/mobile-workbench/quick-chat",
        ].sort(),
      );
      assert.equal(gets.length, 12);
      assert.equal(paths.filter((p) => p === "POST /api/v1/desktop/session").length, 4);
      assert.equal(events.filter((e) => e === "ccRoom.openSession").length, 1);
      assert.deepEqual(
        events.filter((e) =>
          /^(session.create|session.send|chat.send|room.send|room.open|room.close|queue[.](resume|retry|cancel)|approval[.]|terminal[.])/.test(
            e,
          ),
        ),
        [],
      );
      assert.equal(
        await page.evaluate(() =>
          [globalThis.localStorage, globalThis.sessionStorage].some((store) =>
            /待确认答复|沿海步道|快聊测试|不应跨|a{22}|b{22}/.test(JSON.stringify(store)),
          ),
        ),
        false,
      );
      console.log(JSON.stringify({ anchor, methods: [...new Set(events)] }));
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, gets: gets.length, posts: posts.length, events, paths }));
    } finally {
      await page.context().close();
    }
  }
} finally {
  await browser.close();
}
