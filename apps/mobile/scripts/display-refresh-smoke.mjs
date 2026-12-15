// Exercise the exported client with synthetic reads only. No desktop process.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { pairAsGuest } from "./guest-pairing.mjs";
import { identity, workRead } from "./work-fixture.mjs";
const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const url = new URL(process.argv[2]),
  dir = process.argv[3];

assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  for (const width of [390, 320]) {
    // A cold context gets exactly the two saved display enums. Carry over no
    // device, navigation history, pairing, session data or connection state.
    let preferences;
    for (const cold of [false, true]) {
      const height = width === 390 ? 844 : 640;
      const page = await browser.newPage({
        viewport: { width, height },
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
        timezoneId: "Asia/Singapore",
        colorScheme: width === 390 ? "dark" : "light",
      });
      const events = [],
        exceptions = [],
        requests = [],
        report = { width };
      const now = Date.parse("2026-12-10T10:40:00+08:00");
      await page.clock.install({ time: now });
      page.setDefaultTimeout(5500);
      page.on("pageerror", (e) => exceptions.push(e.message));
      const frames = async (n = 30) =>
        page.evaluate(
          (n) =>
            new Promise((done) => {
              const data = [];
              function sample(t) {
                const all = Array.from(
                  globalThis.document.querySelectorAll('[dir="auto"],[dir="ltr"]'),
                );
                const metric = all.find((e) => e.textContent === "12,345");
                const provider = all.find((e) => e.textContent === "工作连接 A");
                const anchor = all.find((e) => e.textContent === "使用记录");
                let el = anchor;
                while (
                  el &&
                  globalThis.getComputedStyle(el).overflowY !== "auto" &&
                  globalThis.getComputedStyle(el).overflowY !== "scroll"
                )
                  el = el.parentElement;
                const pos = metric?.getBoundingClientRect();
                data.push({
                  t: Math.round(t),
                  metric: !!metric,
                  provider: !!provider,
                  visible: !!pos && pos.bottom > 110 && pos.top < globalThis.innerHeight - 60,
                  y: anchor?.getBoundingClientRect().y,
                  scroll: el?.scrollTop,
                });
                if (data.length >= n) done(data);
                else globalThis.requestAnimationFrame(sample);
              }
              globalThis.requestAnimationFrame(sample);
            }),
          n,
        );
      const button = (name) => page.getByRole("button", { name, exact: true });
      const entry = (name) => page.getByRole("button", { name: new RegExp("^" + name + "(，|$)") });
      const txt = (text) => page.getByText(text, { exact: true });
      const shot = async (name) => {
        await page.evaluate(() => globalThis.document.fonts.ready);
        if (dir)
          await page.screenshot({
            path: dir + "/" + width + "-" + name + ".png",
            animations: "disabled",
          });
      };
      const tab = (name) => page.getByRole("tab", { name, exact: true }).click();
      const session = {
        sessionId: "same",
        title: "沿岸路线校对",
        source: "native",
        createdAt: now - 80000,
        hostId: identity.sessionReadHostId,
        projectId: "atlas",
      };
      const project = { id: "atlas", name: "图册", path: "/fixture" };
      let mode = "normal",
        catalog = "normal",
        external = "normal",
        mimi = "normal",
        config = "normal";
      let socket;
      let delayList = false;
      const waiting = [];
      const hold = () => new Promise((r) => waiting.push(r));
      const release = () => waiting.splice(0).forEach((r) => r());
      const providers = ["A", "B", "C"].map((letter) => ({
        id: "sample-" + letter,
        displayName: "工作连接 " + letter,
        source: "connection",
        connectionCount: 1,
        quota: { supported: false },
      }));
      const history = {
        totalTokens: 12345,
        promptTokens: 11120,
        completionTokens: 1225,
        cacheReadTokens: 940,
        apiRequests: 77,
        cliTurns: 12,
        unknownUsageRequests: 0,
      };
      const content = Array.from({ length: 38 }, (_, i) => [
        "assistant_message",
        "段落 " + String(i + 1).padStart(2, "0") + " · 核对路线文字与标注，保留中英文名称。",
      ]);
      const notices = [
        {
          id: "m1",
          who: "mimi",
          text: "已整理地图目录。",
          kind: "text",
          at: now - 1000,
          seq: 1,
          rev: 1,
        },
      ];
      await page.route("**/*", async (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== url.origin) return r.abort();
        const p = u.pathname;
        if (!p.startsWith("/api/")) return r.continue();
        requests.push(p + u.search);
        const respond = (json, status = 200) => r.fulfill({ json, status }).catch(() => {});
        if (p.endsWith("/desktop/session")) return respond({ ok: true });
        if (p.startsWith("/api/v1/configuration")) {
          const global = p.includes("global");
          if (config === "hold") await hold();
          if (config === "denied") return respond({ error: "读取权限已失效" }, 403);
          return respond({
            workspace: { settingsScope: global ? "user" : "local", path: global ? "" : "/fixture" },
            defaults: { permissionMode: "acceptEdits" },
            plugins: [],
            skills: [],
            catalog: [],
            mcpServers: [],
            connections: [],
          });
        }
        if (p.startsWith("/api/v1/usage/")) {
          const other = session.hostId !== identity.sessionReadHostId;
          const range = u.searchParams.get("range");
          if (mode === "hold" || (mode === "range" && range === "7d")) await hold();
          if (mode === "fail") return respond({ error: "本次读取未完成" }, 503);
          if (mode === "denied") return respond({ error: "读取权限已失效" }, 403);
          if (!range) return respond(mode === "empty" ? [] : providers);
          return respond({
            ...history,
            totalTokens: other
              ? 22222
              : range === "7d"
                ? 7777
                : range === "24h"
                  ? 8888
                  : mode === "next"
                    ? 45678
                    : 12345,
          });
        }
        if (p.endsWith("/external-sessions")) {
          const source = u.searchParams.get("source");
          if (external === "hold") await hold();
          if (external === "fail") return respond({ error: "目录暂不可用" }, 503);
          return respond({
            enabled: external !== "off",
            next: null,
            sessions:
              external === "empty"
                ? []
                : [
                    {
                      sessionId: "id",
                      source,
                      cwd: project.path,
                      title: source === "claude" ? "外部索引" : "外部校对",
                      lastActiveAt: now,
                    },
                  ],
          });
        }
        if (p.endsWith("/mimi/chat")) {
          if (mimi === "hold") await hold();
          if (mimi === "denied") return respond({}, 403);
          return respond({
            petSessionId: "pet",
            entries: mimi === "empty" ? [] : notices,
            hasMore: false,
          });
        }
        if (p.endsWith("/mimi")) return respond({ sessionId: "pet" });
        return respond({}, 404);
      });
      await page.routeWebSocket("ws://" + url.host + "/ws", (ws) =>
        ws.onMessage((raw) => {
          socket = ws;
          const e = JSON.parse(raw);
          // Socket liveness uses an unscoped session.list without a request id.
          // Its reply never completes or replaces a paginated catalog read.
          if (e.type === "session.list" && !e.requestId) {
            events.push("probe");
            ws.send(
              JSON.stringify({
                type: "session.list.ok",
                sessions: [],
                nextCursor: null,
                awaitingApprovalSessionIds: [],
              }),
            );
            return;
          }
          events.push(e.method || e.type);
          const reply = (type, body) =>
            ws.send(JSON.stringify({ type, requestId: e.requestId, ...body }));
          if (e.method === "session-v2/sessions/list" && e.params.projectId === "atlas") {
            if (catalog === "busy")
              return reply("session.v2.reply", { error: { code: -32012, message: "busy" } });
            return reply("session.v2.reply", {
              result: {
                hostId: session.hostId,
                projectId: "atlas",
                directoryVersion: 1,
                sessions: catalog === "empty" ? [] : [session],
              },
            });
          }
          if (
            workRead(ws, e, {
              hostId: session.hostId,
              content,
              legacy: e.params?.sessionId === "pet",
            })
          )
            return;
          switch (e.type) {
            case "pair.complete":
              reply("pair.ok", { device: identity.device });
              break;
            case "auth.device":
              reply("auth.ok", { ...identity, capabilities: { fileAttachments: 1 } });
              break;
            case "room.projects":
              reply("room.projects.ok", { projects: [project] });
              break;
            case "room.list":
              reply("room.list.ok", { rooms: [] });
              break;
            case "session.list":
              {
                const complete = () =>
                  reply("session.list.ok", {
                    sessions: [],
                    nextCursor: null,
                    awaitingApprovalSessionIds: [],
                  });
                if (delayList) waiting.push(complete);
                else complete();
              }
              break;
            case "session.select":
              reply("permission.mode", { mode: "default", sessionId: e.sessionId });
              break;
            case "session.history":
              reply("session.history.ok", { sessionId: e.sessionId, events: [] });
              break;
          }
        }),
      );
      const openUsage = async () => {
        await tab("设置");
        await entry("电脑设置").click();
        await entry("用量").click();
      };
      const counts = () => ({
        catalog: events.filter((e) => e === "session-v2/projects/list").length,
        legacy: events.filter((e) => e === "session.list").length,
      });
      try {
        if (cold)
          await page.addInitScript((values) => {
            for (const [key, value] of Object.entries(values))
              globalThis.localStorage.setItem(key, value);
          }, preferences);
        await pairAsGuest(page, url);
        if (cold) {
          await entry("继续会话").waitFor();
          await button("会话与项目").click();
          const group = page.getByRole("tab", { name: "项目", exact: true });
          await group.waitFor();
          assert.equal(await group.getAttribute("aria-selected"), "true");
          await button("图册").last().click();
          await button(session.title).last().waitFor();
          assert.equal(await page.getByLabel("搜索会话").inputValue(), "");
          assert.equal(await page.getByRole("switch", { name: "外部会话" }).isChecked(), false);
          await button("关闭面板").click();
          await openUsage();
          await txt("8,888").waitFor();
          assert.equal(await button("24 小时").getAttribute("aria-selected"), "true");
          assert.deepEqual(
            requests.filter((p) => p.includes("history?range=") || p.includes("external-sessions")),
            ["/api/v1/usage/history?range=24h"],
          );

          assert.deepEqual(exceptions, []);
          console.log("PASS", width, "cold preferences");
          continue;
        }
        await entry("继续会话").waitFor();
        report.start = counts();
        for (let i = 0; i < 2; i++) {
          await button("会话与项目").click();
          await button(session.title).last().waitFor();
          await button("关闭面板").click();
          await entry("继续会话").waitFor();
        }
        report.reopen = counts();

        assert.deepEqual(report.start, report.reopen);
        const pending = async (n) => {
          for (let i = 0; i < 120 && waiting.length < n; i++) await frames(1);
          assert.equal(waiting.length, n);
        };
        const gone = (locator) => locator.waitFor({ state: "detached" });
        const back = () => button("返回上一级设置").click();
        const filter = (name) => page.getByRole("radio", { name, exact: true }).click();
        // RN Web forwards visibilitychange to AppState. A short suspension crosses
        // the home poll boundary but stays below the socket reconnect threshold.
        const visibility = (state) =>
          page.evaluate((value) => {
            Object.defineProperty(globalThis.document, "visibilityState", {
              configurable: true,
              value,
            });
            globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange"));
          }, state);
        await page.clock.fastForward(12200);
        const prior = counts().legacy;
        delayList = true;
        await visibility("hidden");
        await page.clock.fastForward(3400);
        assert.equal(counts().legacy, prior);
        await visibility("visible");
        await pending(1);
        // Let the immediate v2 replies cross the loopback before advancing
        // beyond their timeout. Only the legacy read is being held here.
        await frames(4);
        await page.clock.fastForward(16000);
        assert.equal(counts().legacy, prior + 1);
        console.log(
          width,
          "foreground legacy reads",
          counts().legacy - prior,
          "separate probes",
          events.filter((e) => e === "probe").length,
        );
        assert.ok(await entry("继续会话").isVisible());
        delayList = false;
        release();
        await frames(4);
        await openUsage();
        await txt("12,345").waitFor();
        await txt("12,345").evaluate((e) => e.scrollIntoView({ block: "center" }));
        const [anchor] = await frames(1);
        mode = "hold";
        await button("刷新用量").click();
        await pending(2);
        assert.ok(await button("刷新用量").isDisabled());
        const stable = (f) =>
          f.metric && f.provider && f.visible && f.y === anchor.y && f.scroll === anchor.scroll;
        assert.ok((await frames(20)).every(stable));
        mode = "fail";
        release();
        await txt("本次读取未完成").waitFor();
        assert.ok((await frames(2)).every(stable));
        mode = "next";
        await button("重新读取用量").click();
        await txt("45,678").waitFor();
        assert.equal(requests.filter((r) => r.includes("/usage/")).length, 6);
        // Return a previous range after the user's final selection.
        mode = "range";
        await button("7 天").click();
        await pending(1);
        await gone(txt("45,678"));
        await button("24 小时").click();
        await txt("8,888").waitFor();
        release();
        await frames(5);
        await gone(txt("7,777"));
        assert.ok(await txt("8,888").isVisible());
        await shot("range");
        // A warm settings snapshot never unlocks a write.
        config = "hold";
        await back();
        await pending(1);
        await txt("自动接受编辑").first().waitFor();
        await entry("新会话默认权限").click();
        await txt("每次询问").waitFor();
        assert.ok(await txt("每次询问").evaluate((el) => !!el.closest('[aria-disabled="true"]')));
        config = "denied";
        release();
        await txt("读取权限已失效").waitFor();
        await gone(txt("自动接受编辑"));
        config = "normal";
        await button("重试读取设置").click();
        await txt("自动接受编辑").waitFor();
        await back();
        mode = "normal";
        await entry("用量").click();
        await txt("8,888").waitFor();
        await back();
        mode = "hold";
        await entry("用量").click();
        await pending(2);
        assert.ok(await txt("8,888").isVisible());
        mode = "denied";
        release();
        await txt("读取权限已失效").waitFor();
        await gone(txt("8,888"));
        await gone(txt("工作连接 A"));
        await shot("denied");
        mode = "empty";
        await button("重新读取用量").click();
        await txt("电脑上尚未发现服务商。").waitFor();
        await back();
        await back();
        await tab("会话");
        // Shared V2 poll keeps a stale directory only for an explicit busy error.
        catalog = "busy";
        await page.clock.fastForward(11000);
        await txt("同步未完成，目录只读。").waitFor();
        assert.ok(await entry("继续会话").isDisabled());
        await shot("catalog-busy");
        catalog = "normal";
        await button("重试同步会话").click();
        await gone(button("重试同步会话"));
        assert.ok(await entry("继续会话").isEnabled());
        catalog = "empty";
        await page.clock.fastForward(11000);
        await gone(entry("继续会话"));
        catalog = "busy";
        await page.clock.fastForward(11000);
        await txt("会话同步未完成。").waitFor();
        assert.equal(await page.getByText(/还没有会话/).count(), 0);
        catalog = "normal";
        await button("重试同步会话").click();
        await entry("继续会话").waitFor();
        // External source opt-in, failure and empty replacement.
        await button("会话与项目").click();
        assert.equal(requests.filter((r) => r.includes("external-sessions")).length, 0);
        await filter("Codex");
        await button("外部校对").waitFor();
        await button("关闭面板").click();
        external = "hold";
        await button("会话与项目").click();
        await pending(1);
        assert.ok(await button("外部校对").isDisabled());
        const search = page.getByLabel("搜索会话");
        await search.fill("校对");
        external = "fail";
        release();
        await button("重试读取外部会话").waitFor();
        assert.ok(await button("外部校对").isDisabled());
        assert.equal(await search.evaluate((e) => e === globalThis.document.activeElement), true);
        await shot("external");
        external = "empty";
        await button("重试读取外部会话").click();
        await gone(button("外部校对"));
        await search.fill("");
        external = "normal";
        await filter("Claude Code");
        await button("外部索引").waitFor();
        // Changing one filter while the other provider is busy keeps only the
        // requested source. The still-enabled provider should not restart.
        external = "hold";
        await filter("全部");
        await pending(1);
        const externalCount = requests.length;
        await filter("Codex");
        external = "normal";
        release();
        await button("外部校对").waitFor();
        await gone(button("外部索引"));
        assert.equal(requests.length, externalCount);
        await tab("项目");
        await button("关闭面板").click();
        const saved = await page.evaluate(() =>
          Object.fromEntries(
            Object.keys(globalThis.localStorage)
              .filter((k) => k.startsWith("codeshell.mobile.display."))
              .map((k) => [k, globalThis.localStorage.getItem(k)]),
          ),
        );
        assert.deepEqual(saved, {
          "codeshell.mobile.display.grouping": "project",
          "codeshell.mobile.display.usageRange": "24h",
        });
        preferences = saved;
        await tab("Mimi");
        await txt("已整理地图目录。").waitFor();
        const input = page.getByLabel("给 Mimi 发消息");
        await input.fill("保留输入");
        await tab("会话");
        mimi = "hold";
        await tab("Mimi");
        await pending(1);
        assert.ok(await txt("已整理地图目录。").isVisible());
        await shot("mimi-warm");
        mimi = "empty";
        release();
        await txt("和 Mimi 聊聊").waitFor();
        assert.equal(await input.inputValue(), "保留输入");
        await tab("会话");
        mimi = "denied";
        await tab("Mimi");
        await button("重试同步 Mimi").waitFor();
        assert.ok(await button("发送给 Mimi").isDisabled());
        mimi = "normal";
        await button("重试同步 Mimi").click();
        await txt("已整理地图目录。").waitFor();
        // The same origin and session id can resolve to a new authenticated pair.
        await tab("会话");
        mode = "normal";
        await openUsage();
        await txt("8,888").waitFor();
        mode = "hold";
        await button("刷新用量").click();
        await pending(2);
        session.hostId = "00000000-0000-4000-8000-000000000002";
        session.title = "第二台电脑";
        mode = "normal";
        socket.send(
          JSON.stringify({
            type: "auth.ok",
            device: { id: "second", name: "Phone" },
            sessionReadHostId: session.hostId,
            host: { environmentId: session.hostId, name: "Studio B" },
          }),
        );
        await txt("22,222").waitFor();
        release();
        await frames(8);
        await gone(txt("8,888"));
        assert.ok(await txt("22,222").isVisible());
        await tab("会话");
        await txt(session.title).first().waitFor();
        await gone(txt("沿岸路线校对").first());
        await button("会话与项目").click();
        assert.equal(await page.getByRole("switch", { name: "外部会话" }).isChecked(), false);
        await button("关闭面板").click();
        await entry("继续会话").click();
        const message = page.getByLabel("消息输入框");
        const last = page.getByText(/段落 38/);
        await last.waitFor();
        await message.fill("保持当前草稿");
        const scroll = await last.evaluateHandle((el) => {
          for (let p = el; p; p = p.parentElement)
            if (["scroll", "auto"].includes(globalThis.getComputedStyle(p).overflowY)) return p;
        });
        const visible = () =>
          scroll.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return Array.from(el.querySelectorAll("[dir=auto]"))
              .filter((row) => row.textContent.startsWith("段落 "))
              .map((row) => [
                row.textContent.slice(0, 5),
                Math.round(row.getBoundingClientRect().y),
              ])
              .filter(([, y]) => y > box.top && y < box.bottom);
          });
        await scroll.evaluate((el) => (el.scrollTop = 680));
        await frames(20);
        const reading = await visible();
        assert.ok(reading.length >= 2);
        content.push(["assistant_message", "段落 39 · 新到的补充说明，等待检查。"]);
        await page.clock.fastForward(1600);
        await page.getByText(/段落 39/).waitFor({ state: "attached" });
        await frames(12);
        assert.deepEqual(await visible(), reading);
        await scroll.evaluate((el) => (el.scrollTop = 0));
        await message.pressSequentially("，继续输入");
        await page.setViewportSize({ width, height: width === 320 ? 408 : 490 });
        content.push(["assistant_message", "段落 40 · 新增的最后一条。"]);
        await page.clock.fastForward(1600);
        await page.getByText(/段落 40/).waitFor();
        await frames(12);
        assert.ok((await visible()).some(([label]) => label === "段落 40"));
        assert.equal(
          await message.evaluate((e) => e === globalThis.document.activeElement && e.value),
          "保持当前草稿，继续输入",
        );
        console.log(
          "PASS",
          width,
          "refresh, retry, range, settings, directory, sources, Mimi and same-id reauthentication",
        );
        assert.deepEqual(exceptions, []);
      } catch (e) {
        console.log(
          events.slice(-18),
          requests.slice(-14),
          exceptions,
          (await page.locator("body").innerText()).slice(-600),
        );
        throw e;
      } finally {
        release();
        await page.context().close();
      }
    }
  }
} finally {
  await browser.close();
}
