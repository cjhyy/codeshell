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
  for (const width of [390, 320]) {
    const height = width === 390 ? 844 : 640;
    const page = await browser.newPage({
      viewport: { width, height },
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
      timezoneId: "Asia/Singapore",
      colorScheme: width === 390 ? "dark" : "light",
      serviceWorkers: "block",
    });
    const now = Date.UTC(2026, 11, 14, 4, 30);
    await page.clock.install({ time: now });
    const events = [],
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(4500);
    const content = Array.from({ length: 38 }, (_, i) => [
      "assistant_message",
      "段落 " + (i + 1) + " · 核对路线文字与标注，保留中英文名称。",
    ]);
    const session = {
      sessionId: "same",
      title: "沿岸路线校对",
      source: "native",
      createdAt: now - 80000,
      hostId: identity.sessionReadHostId,
      projectId: "atlas",
    };
    const terminal = {
      id: "desk",
      cwd: "/fixture",
      title: "地图预览",
      origin: "desktop",
      pid: 1234,
      cols: 42,
      rows: 24,
    };
    let socket, releaseTasks, releasePage, releaseList;
    let mode = "hold",
      history = "ready",
      holdCatalog = false,
      through = 1005;
    const tasks = Array.from({ length: 28 }, (_, i) => {
      const status = [
        "waiting",
        "paused",
        "running",
        "queued",
        "failed",
        "interrupted",
        "done",
        "cancelled",
      ][Math.min(i, 7)];
      return {
        id: "t_" + String(i).padStart(22, "0"),
        kind: ["delegation", "shell", "job", "subagent", "shell", "job", "automation"][i] ?? "job",
        status,
        group: ["waiting", "waiting", "running", "running", "failed", "interrupted"][i] ?? "done",
        ordinal: i + 1,
        createdAt: now - 1000000,
        updatedAt: now - 60000,
        sessionId: i === 0 ? "same" : "unknown",
        sessionTitle:
          i === 0
            ? session.title
            : i === 1
              ? "海岸线与地形等高线 · Coastal landmarks and topographic survey · ".repeat(2)
              : "确认图例和比例尺",
        stale: i === 1,
        attempt: i === 0 ? 2 : undefined,
      };
    });
    const rooms = ["codex", "claude-code", "codex"].map((kind, i) => ({
      kind,
      id: "room-" + i,
      name: i === 2 ? "归档资料" : "地图校样",
      cwd: i === 1 ? "/draft" : "/fixture",
      open: i !== 2,
      observing: i === 1,
      permissionMode: "default",
      createdAt: now - 500000,
      lastActiveAt: now - i * 60000,
    }));
    const requests = [];
    const count = (type) => events.filter((e) => e === type).length;
    const send = (type, body) => socket.send(JSON.stringify({ type, ...body }));
    const message = (seq, text) => ({
      type: "text",
      from: "agent",
      seq,
      ts: now - 10000,
      text: text ?? "沿岸标志 · " + seq,
    });
    const catalog = () => send("room.list.ok", { rooms });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await page.waitForTimeout(20);
      }
      assert.fail("Expected synthetic request");
    };
    await page.route("**/*", async (route) => {
      const path = new URL(route.request().url());
      if (path.origin !== url.origin) return route.abort();
      const p = path.pathname;
      if (p === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
      if (p === "/api/v1/panels") return route.fulfill({ json: { panels: [] } });
      if (p.endsWith("/tasks")) {
        assert.equal(route.request().method(), "GET");
        assert.equal(path.search, "?limit=100");
        events.push("tasks");
        const snapshot = {
          schemaVersion: 1,
          tasks: mode === "empty" ? [] : mode === "moved" ? tasks.slice(1) : tasks,
          partial: mode === "ready" || mode === "hold",
          truncated: mode === "ready" || mode === "hold",
          refreshedAt: now - 30000,
        };
        if (mode === "hold")
          await new Promise((r) => {
            releaseTasks = r;
          });
        return route
          .fulfill({ status: typeof mode === "number" ? mode : 200, json: snapshot })
          .catch(() => {});
      }
      if (p.endsWith("/mimi/chat")) {
        events.push("notices");
        return route.fulfill({
          json: {
            petSessionId: "pet",
            hasMore: false,
            entries: ["notice", "text"].map((kind, i) => ({
              id: "n" + i,
              who: "mimi",
              kind,
              seq: i + 1,
              rev: 1,
              text: i ? "NOT_A_NOTICE" : "【出图提醒】留意校样颜色与图例位置。",
              at: now - 300000,
            })),
          },
        });
      }
      if (p.startsWith("/api/")) return route.fulfill({ json: {}, status: 404 });
      return route.continue();
    });
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
      ws.onMessage((raw) => {
        socket = ws;
        const e = JSON.parse(raw);
        events.push(e.method || e.type);
        const reply = (type, body) =>
          ws.send(JSON.stringify({ type, requestId: e.requestId, ...body }));
        if (e.method === "session-v2/sessions/list" && e.params.projectId === "atlas")
          return reply("session.v2.reply", {
            result: {
              hostId: session.hostId,
              projectId: "atlas",
              directoryVersion: 1,
              sessions: [session],
            },
          });
        if (workRead(ws, e, { hostId: session.hostId, content })) return;
        switch (e.type) {
          case "pair.complete":
            return reply("pair.ok", { device: identity.device });
          case "auth.device":
            return reply("auth.ok", {
              ...identity,
              workAttachmentUploads: 1,
              sessionReadHostId: session.hostId,
              host: {
                environmentId: session.hostId,
                name: session.hostId === identity.sessionReadHostId ? "Studio Mac" : "Studio B",
              },
              device: {
                id: session.hostId === identity.sessionReadHostId ? "phone" : "other",
                name: "Phone",
              },
              capabilities: { fileAttachments: 1, mobilePush: { enabled: true } },
            });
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
            return reply("permission.mode", { mode: "default", sessionId: e.sessionId });
          case "session.history":
            return reply("session.history.ok", { sessionId: e.sessionId, events: [] });
          case "room.list":
            assert.equal(e.includePendingApprovals, true);
            if (holdCatalog) {
              releaseList = catalog;
              return;
            }
            return catalog();
          case "room.history": {
            assert.ok(e.page && e.requestId.startsWith("room-browser:"));
            assert.equal(e.limit, 200);
            requests.push([e.roomId, e.sinceSeq ?? e.cursor]);
            if (history === "failed")
              return reply("room.error", { roomId: e.roomId, message: "fixture failure" });
            const since = e.cursor ? Number(e.cursor) : e.sinceSeq;
            const last = e.roomId === "room-0" ? through : 2;
            const end = Math.min(last, since + 200);
            const messages = Array.from({ length: end - since }, (_, i) => {
              const n = since + i + 1;
              if (e.roomId !== "room-0") return message(n, "另一房间 · " + n);
              if (n === 1004)
                return {
                  seq: n,
                  type: "tool",
                  from: "agent",
                  tool: "Review",
                  summary: "已核对 12 张图",
                  args: { value: "RAW_ARGS" },
                  ts: now,
                };
              return message(
                n,
                n === 1005
                  ? "已完成校对。\nCoastline-map-index-with-a-very-long-unbroken-legend-reference-2026 · 复核页码。"
                  : undefined,
              );
            });
            const finish = () =>
              reply("room.history.ok", {
                roomId: e.roomId,
                messages,
                latestSeq: last,
                page: {
                  snapshotId: "sample",
                  throughSeq: last,
                  complete: end === last,
                  nextCursor: end === last ? undefined : String(end),
                },
              });
            if (history === "hold") {
              releasePage = finish;
              return;
            }
            return finish();
          }

          case "terminal.list":
            return reply("terminal.list.ok", { enabled: true, terminals: [terminal] });
          case "terminal.open":
            assert.equal(e.terminalId, terminal.id);
            return reply("terminal.opened", {
              terminal,
              replay: "Atlas  /  preview\r\n12 pages ready\r\n",
            });
        }
      }),
    );
    const btn = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
    const txt = (name) => page.getByText(name, { exact: true }).filter({ visible: true });
    const shot = async (name) => {
      await page.evaluate(() => globalThis.document.fonts.ready);
      await page.waitForTimeout(450);
      await page.screenshot({ path: process.argv[3] + "/" + width + "-" + name + ".png" });
    };
    try {
      await pairAsGuest(page, url);
      const next = btn(/^继续会话/);
      await next.waitFor();
      const drawer = btn("会话与项目"),
        inbox = btn("任务与提醒"),
        library = btn("房间"),
        close = btn("关闭面板");
      const refresh = btn("刷新"),
        back = btn("返回"),
        retry = btn("重试");
      const tab = (name) => page.getByRole("tab", { name, exact: true });
      const absent = (locator) => locator.waitFor({ state: "hidden" });
      const room0 = btn(/^Codex · 地图校样/),
        room1 = btn(/^Claude Code · 地图校样/);
      const task = btn(/^Mimi (委派|delegation) #1/);
      await inbox.click();
      await txt("正在读取…").waitFor();
      await shot("loading");
      assert.equal(count("tasks"), 1);
      mode = "ready";
      releaseTasks();
      releaseTasks = undefined;
      await task.waitFor();
      await back.click();
      await txt("已知 1 待处理").waitFor();
      await shot("home");
      assert.equal(count("room.history"), 0);
      await drawer.click();
      await library.waitFor();
      await shot("drawer");
      await close.click();
      await inbox.click();
      await task.waitFor();
      assert.equal(count("tasks"), 1);
      assert.equal(count("notices"), 0);
      await task.click();
      await btn("查看所属会话").waitFor();
      await txt("已暂停 · 可能过期").waitFor();
      await shot("tasks");
      await btn(/^后台命令 #2/).click();
      await txt("当前无法核实会话，仅供查看。").waitFor();
      assert.equal(await btn("查看所属会话").count(), 0);
      await task.click();
      mode = "hold";
      await refresh.click();
      await waitFor(() => releaseTasks);
      const samples = await task.evaluate(
        (el) =>
          new Promise((resolve) => {
            const frames = [];
            function tick() {
              const rect = el.getBoundingClientRect();
              frames.push(el.isConnected && rect.height > 0 ? rect.y : null);
              if (frames.length === 24) resolve(frames);
              else globalThis.requestAnimationFrame(tick);
            }
            tick();
          }),
      );
      assert.ok(samples.every((y) => y !== null && y === samples[0]));
      assert.equal(count("tasks"), 2);
      await shot("updating");
      mode = 503;
      releaseTasks();
      await retry.waitFor();
      assert.equal(await task.count(), 0);
      await shot("unavailable");
      mode = "empty";
      await retry.click();
      await txt("暂无后台任务").waitFor();
      await shot("empty");
      mode = "ready";
      await refresh.click();
      await task.waitFor();
      await tab("提醒").click();
      await txt("出图提醒").waitFor();
      assert.equal(await txt("NOT_A_NOTICE").count(), 0);
      await shot("notices");
      await tab("后台任务").click();
      if (!(await btn("查看所属会话").isVisible())) await task.click();
      mode = "moved";
      await btn("查看所属会话").click();
      await txt("无法核实所属会话，已更新列表。").waitFor();
      assert.equal(count("session.select"), 0);
      mode = "ready";
      await refresh.click();
      await task.waitFor();
      if (!(await btn("查看所属会话").isVisible())) await task.click();
      await btn("查看所属会话").click();
      const input = page.getByLabel("消息输入框");
      await input.fill("草稿 · 图例");
      await btn("添加附件").click();
      const choosing = page.waitForEvent("filechooser");
      await btn("选择文件").click();
      await (
        await choosing
      ).setFiles({ name: "legend.txt", mimeType: "text/plain", buffer: Buffer.from("map") });
      const attachment = page.getByLabel("移除 legend.txt");
      await attachment.waitFor();
      const last = page.getByText(/段落 38/);
      await last.waitFor();
      const conversation = await last.evaluateHandle((el) => {
        for (let p = el; p; p = p.parentElement)
          if (["scroll", "auto"].includes(globalThis.getComputedStyle(p).overflowY)) return p;
      });
      await conversation.evaluate((el) => {
        el.scrollTop = 680;
      });
      await page.waitForTimeout(220);
      const position = () => conversation.evaluate((el) => el.scrollTop);
      const anchor = await position();
      assert.ok(anchor > 0);
      await drawer.click();
      await page.getByLabel("搜索会话").fill("校对");
      const reads = count("room.list");
      await library.click();
      await room1.waitFor();
      assert.equal(count("room.list"), reads);
      send("room.message", { roomId: "room-0", msg: message(1005) });
      await txt("1 未读 · 审批未知").waitFor();
      await shot("rooms");
      assert.equal(await btn(/审批.*同意|拒绝/).count(), 0);
      await tab("Claude Code").click();
      assert.equal(await room0.count(), 0);
      await tab("全部").click();
      const search = page.getByLabel("搜索房间");
      await search.fill("地图");
      await page.setViewportSize({ width, height: height - 224 });
      await shot("search");
      await page.setViewportSize({ width, height });
      rooms.forEach((room, i) => {
        room.pendingApprovalIds = i === 0 ? ["ask"] : [];
      });
      await refresh.click();
      await txt("1 未读 · 1 待审批").waitFor();
      history = "hold";
      await room1.click();
      await waitFor(() => releasePage);
      const returnRooms = btn("返回房间列表");
      await returnRooms.click();
      history = "ready";
      await room0.click();
      const newest = page.getByText(/^已完成校对/);
      await newest.waitFor();
      releasePage();
      await txt("未显示更早的记录 · 5").waitFor();
      assert.equal(await txt("另一房间 · 2").count(), 0);
      assert.equal(await page.getByText("RAW_ARGS").count(), 0);
      assert.equal(requests.filter(([room]) => room === "room-0").length, 6);
      await shot("log");
      history = "hold";
      releasePage = undefined;
      await refresh.click();
      await waitFor(() => releasePage);
      await newest.waitFor();
      assert.equal(await refresh.isDisabled(), true);
      await page.clock.fastForward(5100);
      await txt("读取较慢，正在等待电脑…").waitFor();
      await newest.waitFor();
      history = "ready";
      releasePage();
      await page.waitForFunction(
        () =>
          globalThis.document
            .querySelector('[aria-label="刷新"]')
            ?.getAttribute("aria-disabled") !== "true",
      );
      send("room.message", { roomId: "room-0", msg: message(1007) });
      const gap = btn("记录有缺口 · 读取更新");
      await gap.waitFor();
      await shot("gap");
      through = 1007;
      history = "failed";
      await gap.click();
      await retry.waitFor();
      await newest.waitFor();
      await shot("log-error");
      history = "ready";
      await retry.click();
      await txt("沿岸标志 · 1007").waitFor();
      await returnRooms.click();
      assert.equal(await search.inputValue(), "地图");
      await back.click();
      assert.equal(await page.getByLabel("搜索会话").inputValue(), "校对");
      await close.click();
      assert.equal(await input.inputValue(), "草稿 · 图例");
      assert.equal(await position(), anchor);
      assert.equal(count("session.select"), 1);
      await shot("restored");
      await btn("打开 Dot").click();
      await txt("终端").click();
      await btn("返回 Dot").waitFor();
      await btn(/选择终端.*地图预览/).waitFor();
      const keyboard = page.locator('[data-key="keyboard"]');
      assert.equal(await keyboard.getAttribute("aria-pressed"), "false");
      await keyboard.click();
      await page.locator('[data-key="keyboard"][aria-pressed="true"]').waitFor();
      await page.setViewportSize({ width, height: height - 224 });
      await shot("terminal");
      await keyboard.click();
      await page.locator('[data-key="keyboard"][aria-pressed="false"]').waitFor();
      await page.setViewportSize({ width, height });
      await btn("返回 Dot").click();
      await btn("关闭面板").click();
      assert.equal(await input.inputValue(), "草稿 · 图例");
      assert.equal(await position(), anchor);
      await attachment.waitFor();
      assert.equal(count("terminal.open"), 1);
      assert.equal(count("terminal.detach"), 1);
      await drawer.click();
      await library.click();
      await room0.click();
      await txt("沿岸标志 · 1007").waitFor();
      holdCatalog = true;
      const oldCount = requests.length;
      await socket.close();
      await txt("已离线，记录可能过期。").waitFor();
      await shot("offline");
      await page.clock.fastForward(3500);
      await waitFor(() => releaseList);
      await txt("等待新目录，记录可能过期。").waitFor();
      assert.equal(requests.length, oldCount);
      await shot("reconnecting");
      through++;
      holdCatalog = false;
      releaseList();
      await txt("沿岸标志 · 1008").waitFor();
      assert.deepEqual(requests.slice(oldCount), [["room-0", 1007]]);
      const savedRooms = rooms.splice(0);
      catalog();
      await txt("该房间已从目录移除。").waitFor();
      await txt("暂无房间").waitFor();
      await absent(txt("沿岸标志 · 1008"));
      await shot("removed");
      rooms.push(...savedRooms, { ...savedRooms[1], id: "same-provider" });
      catalog();
      await btn(/Claude Code · 地图校样 · .*#1/).waitFor();
      await btn(/Claude Code · 地图校样 · .*#2/).waitFor();
      rooms.pop();
      catalog();
      await room1.waitFor();
      await absent(txt("该房间已从目录移除。"));
      await back.click();
      await inbox.click();
      await task.waitFor();
      mode = 500;
      await refresh.click();
      await txt("更新失败，内容可能过期。").waitFor();
      await task.waitFor();
      await task.click();
      assert.equal(await btn("查看所属会话").count(), 0);
      mode = "ready";
      await retry.click();
      await btn("查看所属会话").waitFor();
      mode = 403;
      await refresh.click();
      await txt("请重新确认连接。").waitFor();
      assert.equal(await task.count(), 0);
      mode = 404;
      await retry.click();
      await txt("请更新桌面端以查看任务。").waitFor();
      await back.click();
      await absent(inbox);
      await close.click();
      await tab("设置").click();
      await btn("手机设置").click();
      await btn(/界面语言/).click();
      await page.getByRole("radio", { name: "English" }).click();
      await tab("Sessions").click();
      await btn("Sessions and projects").click();
      await btn("Rooms").click();
      await room1.click();
      await txt("另一房间 · 2").waitFor();
      await shot("english-room");
      const switchHost = (hostId, device, name) => {
        session.hostId = hostId;
        session.title = name + " · 第二版";
        send("auth.ok", {
          device: { id: device, name: "Phone" },
          sessionReadHostId: hostId,
          host: { environmentId: hostId, name },
        });
      };
      rooms.splice(0);
      mode = "ready";
      switchHost("00000000-0000-4000-8000-000000000002", "second", "Studio B");
      await absent(txt("另一房间 · 2"));
      await btn("Tasks & reminders").last().click();
      await task.waitFor();
      await shot("english-tasks");
      mode = "hold";
      releaseTasks = undefined;
      await btn("Refresh").click();
      await waitFor(() => releaseTasks);
      mode = "empty";
      switchHost("00000000-0000-4000-8000-000000000003", "third", "Studio C");
      await btn("Tasks & reminders").last().click();
      await txt("No background tasks").waitFor();
      releaseTasks();
      await page.waitForTimeout(100);
      await txt("No background tasks").waitFor();
      assert.equal(await task.count(), 0);
      assert.deepEqual(
        events.filter(
          (type) =>
            /^(?:ccRoom\.|push\.|chat\.|attachment\.|session\.create|terminal\.(?:kill|input|create)|session-v2\/sessions\/submitInput)/.test(
              type,
            ) ||
            (type.startsWith("room.") &&
              !["room.projects", "room.history", "room.list"].includes(type)),
        ),
        [],
      );
      assert.equal(
        await page.evaluate(() =>
          Object.values(globalThis.localStorage).some((s) =>
            /草稿 · 图例|出图提醒|地图校样|沿岸标志|Atlas {2}\/ {2}preview|海岸线与地形/.test(s),
          ),
        ),
        false,
      );
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, events, requests, samples, anchor }));
    } catch (error) {
      console.log(events, errors, (await page.locator("body").innerText()).slice(-650));
      throw error;
    } finally {
      await page.context().close();
    }
  }
} finally {
  await browser.close();
}
