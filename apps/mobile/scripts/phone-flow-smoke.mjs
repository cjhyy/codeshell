/* global document, requestAnimationFrame */
// Run against an Expo web export. No real computer, account or CLI is accessed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { guestResponse, choosePairingImage } from "./guest-pairing.mjs";
const requireDesktop = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
);
const { chromium } = requireDesktop("playwright");
const dist = resolve(process.argv[2]);
const preview = process.argv[3] === "--preview";
const width = Number(process.env.PHONE_WIDTH || 390);
const dark = process.env.PHONE_DARK === "1";
const longList = process.env.PHONE_LONG_LIST === "1";
const checkQueue = process.env.PHONE_QUEUE_CHECK === "1" && !preview;
const home = await mkdtemp(join(tmpdir(), "phone-flow-host-"));
const host = spawn("bun", [fileURLToPath(new URL("./dev-host.ts", import.meta.url))], {
  env: {
    PATH: process.env.PATH,
    HOME: home,
    DEV_HOST_STATE: home,
    DEV_HOST_DROP_MIMI_PUSH: dark && !preview ? "1" : "0",
    DEV_HOST_LONG_LIST: longList ? "1" : "0",
    DEV_HOST_QUEUE_CHECK: checkQueue ? "1" : "0",
    HOST: "127.0.0.1",
    PORT: "0",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const exit = once(host, "exit");
let browser, page;
const shot = async (name) => {
  if (!process.argv[3] || !page || preview) return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled([...document.images].map((el) => el.decode()));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await page.screenshot({
    path: join(process.argv[3], width + "-" + name + ".png"),
    animations: "disabled",
  });
};
// Hold each stage so that a slow network cannot hide a blank or stale screen.
async function checkLogin(origin) {
  const registration = Promise.withResolvers();
  let failRegistration = true;
  const account = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    username: "alice",
    displayName: "Alice",
    role: "member",
  };
  const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const hostId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const login = Promise.withResolvers();
  const device = Promise.withResolvers();
  const computers = Promise.withResolvers();
  const details = Promise.withResolvers();
  let reads = 0;
  let signedIn = false;
  await page.route("https://codeshell.site/api/v1/account/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const expiresAt = Date.now() + 900_000;
    if (path.endsWith("/status")) {
      if (failRegistration) {
        failRegistration = false;
        return route.fulfill({ status: 503 });
      }
      await registration.promise;
      return guestResponse(route);
    }
    if (path.endsWith("/login")) {
      await login.promise;
      signedIn = true;
      return route.fulfill({
        json: {
          account,
          sessionId,
          accessToken: "A".repeat(43),
          refreshToken: "b".repeat(43),
          accessTokenExpiresAt: expiresAt,
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        },
      });
    }
    if (!signedIn) return guestResponse(route);
    if (path.endsWith("/web/device")) {
      await device.promise;
      return route.fulfill({
        json: { device: { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, secret: "s".repeat(43) },
      });
    }
    if (path.endsWith("/web/session") && route.request().headers().authorization) {
      await details.promise;
      return route.fulfill({
        json: {
          authenticated: true,
          csrfToken: "c".repeat(43),
          account,
          session: { id: sessionId, expiresAt },
          cloudTarget: { enabled: false },
          overview: {
            account,
            features: {},
            security: { hasPassword: true, githubLinked: false },
            capabilities: { sessions: true, passwordChange: true, admin: false, links: false },
            stats: { activeSessions: 1, loginMethods: 1 },
          },
        },
      });
    }
    if (path.endsWith("/web/remote-hosts")) {
      reads++;
      await computers.promise;
      return route.fulfill({
        json: {
          hosts: [
            {
              hostId,
              environmentId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
              name: "电脑 A",
              online: true,
              revoked: false,
              passcodeAvailable: true,
              publicOrigin: "https://" + hostId + ".example.com",
            },
          ],
        },
      });
    }
    return guestResponse(route);
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "重新检查注册方式" }).click();
  await page.getByLabel("用户名", { exact: true }).fill(account.username);
  await page.getByLabel("密码", { exact: true }).fill("fixture-only");
  try {
    await page.getByText("正在读取注册方式…", { exact: true }).waitFor();
    assert.equal(await page.getByText("重新检查注册方式", { exact: true }).count(), 0);
    await shot("registration");
    await page.getByText("登录", { exact: true }).click();
    await page.getByText("正在登录…", { exact: true }).waitFor();
    registration.resolve();
    await shot("signing-in");
    const firstRead = page.waitForRequest((r) => r.url().endsWith("/web/remote-hosts"));
    login.resolve();
    await firstRead;
    await page.getByText("正在登记这台手机…", { exact: true }).waitFor();
    await shot("joining");
    assert.equal(await page.getByText("电脑 A", { exact: true }).count(), 0);
    device.resolve();
    await page.getByText("正在读取电脑列表…", { exact: true }).waitFor();
    await shot("loading-computers");
    // A foreground event during login must not abort and restart the directory.
    await page.evaluate(() => document.dispatchEvent(new globalThis.Event("visibilitychange")));
    computers.resolve();
    await page.getByText("电脑 A", { exact: true }).waitFor();
    await page.getByText("正在验证账号…", { exact: true }).waitFor();
    await page.evaluate(() => document.dispatchEvent(new globalThis.Event("visibilitychange")));
    await page.getByRole("button", { name: /^电脑 A/ }).click();
    await page.getByLabel("电脑口令", { exact: true }).fill("123456");
    await page.getByRole("button", { name: "用口令连接", disabled: true }).waitFor();
    await shot("computers");
    assert.equal(reads, 1, "one directory read on sign-in");
  } finally {
    registration.resolve();
    login.resolve();
    device.resolve();
    computers.resolve();
    details.resolve();
  }
  await page.getByRole("button", { name: "用口令连接", disabled: false }).waitFor();
  assert.equal(reads, 1, "focus after a just-finished directory read must not restart it");
  console.log("PASS login stages, early computer list and pending account confirmation", reads);
}

async function walkthrough() {
  const pairing = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("Dev host did not start")), 15000);
    const lines = createInterface({ input: host.stdout });
    lines.on("line", (line) => {
      if (line.startsWith("http://127.0.0.1:")) {
        clearTimeout(timeout);
        resolve(new URL(line));
      }
    });
    host.on("exit", () => {
      clearTimeout(timeout);
      reject(Error("Dev host ended"));
    });
  });
  browser = await chromium.launch({
    headless: !preview,
    handleSIGINT: !preview,
    executablePath: process.env.CODESHELL_TEST_CHROMIUM,
  });
  page = await browser.newPage({
    viewport: { width, height: width <= 320 ? 645 : preview ? 740 : 844 },
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
    colorScheme: dark ? "dark" : "light",
  });
  page.setDefaultTimeout(7500);
  const unexpected = [];
  // Keep one authenticated page alive across successive transport losses.
  // This uses only the isolated dev host, including when left running overnight.
  const cycles = preview ? 0 : Number(process.env.PHONE_SOAK_CYCLES ?? 0);
  let transport;
  let connections = 0;
  let catalogs = 0;
  let holdSync = false;
  const held = [];
  if (cycles > 0)
    await page.routeWebSocket(pairing.origin.replace("http:", "ws:") + "/**", (socket) => {
      const server = socket.connectToServer();
      transport = socket;
      connections++;
      socket.onMessage((frame) => {
        const { type, method } = JSON.parse(String(frame));
        if (type === "runtime.models") catalogs++;
        if (holdSync && /^session-v2\/sessions\/(changes|subscribe|open)$/.test(method)) {
          held.push({ method, resume: () => server.send(frame) });
          return;
        }
        server.send(frame);
      });
    });
  const typed = [];
  const views = [];
  const takeovers = [];
  const created = [];
  let externalRequests = 0;
  let disabled = false;
  let staleFile = false;
  let downloaded = 0;
  page.on("download", () => downloaded++);
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      const event = JSON.parse(String(payload));
      if (event.type === "session-v2/rooms/create")
        created.push([event.kind, event.cwd, event.permissionMode]);
      if (event.type === "terminal.input" && !event.reply) typed.push(event.data);
      if (event.type === "session-v2/rooms/cli/openSession") views.push(event.view);
      if (event.type === "session-v2/rooms/cli/takeOver") takeovers.push(event.sessionId);
    }),
  );
  page.on("pageerror", (error) => unexpected.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400) console.log(response.status(), new URL(response.url()).pathname);
  });
  await page.context().route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === "https://codeshell.site") return guestResponse(route);
    if (url.origin !== pairing.origin) {
      unexpected.push(url.origin);
      return route.abort();
    }
    if (preview && url.pathname === "/mobile/") {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: '<meta name="viewport" content="width=device-width"><p>演示电脑未安装面板。连接自己的电脑后，可在这里管理面板。</p>',
      });
    }
    if (url.pathname === "/api/v1/mobile-workbench/external-sessions") {
      externalRequests++;
      if (disabled && url.searchParams.get("source") === "codex")
        return route.fulfill({ json: { enabled: false, sessions: [], next: null } });
    }
    if (url.pathname === "/api/v1/files/content" && staleFile)
      return route.fulfill({
        body: "changed",
        headers: { "content-length": "7", "content-type": "application/octet-stream" },
      });
    if (url.pathname.startsWith("/api/")) return route.continue();
    const file = resolve(
      dist,
      "." + decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname),
    );
    if (!file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.context().grantPermissions(["local-network-access"], { origin: pairing.origin });
  if (process.env.PHONE_LOGIN_CHECK === "1" && !preview) {
    await checkLogin(pairing.origin);
    assert.deepEqual(unexpected, []);
    return;
  }
  await page.goto(pairing.origin);
  const by = (role, name) => page.getByRole(role, { name, exact: true });
  const button = (name) => by("button", name).click();
  const tab = (name) => by("tab", name).click();
  const text = (name) => page.getByText(name, { exact: true });
  await button("跳过登录，扫码直连");
  await choosePairingImage(page, pairing.href);
  await text("修复登录页样式").waitFor();
  await page.evaluate(() => document.fonts.ready);
  if (preview) {
    console.log("手机端预览已就绪。关闭预览窗口或按 Ctrl+C 结束。");
    await Promise.race([
      once(page, "close"),
      once(browser, "disconnected"),
      once(process, "SIGINT"),
      exit,
    ]);
    return;
  }
  if (cycles > 0) {
    const idle = Number(process.env.PHONE_SOAK_IDLE_MS ?? 0);
    const history = page.getByText("登录按钮在手机上", { exact: false });
    const draft = "重新连接后保留这条草稿";
    const composer = page.getByRole("textbox").last();
    const enabledSend = page.getByRole("button", { name: "发送", exact: true, disabled: false });
    let previousRead = 0;
    let previousConnection;
    for (let i = 0; i < cycles; i++) {
      // Pause both round trips on each warm open after a reconnect. Reading must not
      // depend on the network, while sending still requires a live binding.
      holdSync = i % 2 === 1;
      const started = Date.now();
      await button("修复登录页样式");
      await history.waitFor();
      const openMs = Date.now() - started;
      if (holdSync) {
        const notice = text("正在同步最新消息…");
        const positions = [];
        const titles = [];
        async function recordPosition() {
          positions.push((await history.boundingBox()).y);
          const box = await text("修复登录页样式").boundingBox();
          titles.push(box.x + box.width / 2);
        }
        for (const expected of [/\/changes$/, /\/(subscribe|open)$/]) {
          const deadline = Date.now() + 5000;
          while (!held.length && Date.now() < deadline) await page.waitForTimeout(20);
          assert.equal(held.length, 1, "expected a single pending sync request");
          const pending = held.shift();
          assert.match(pending.method, expected);
          await notice.waitFor();
          assert.ok(await history.isVisible());
          assert.equal(await enabledSend.count(), 0);
          if (i === 1) await shot("sync-" + pending.method.split("/").pop());
          await recordPosition();
          pending.resume();
        }
        holdSync = false;
        await notice.waitFor({ state: "hidden" });
        await enabledSend.waitFor();
        assert.equal(await composer.inputValue(), draft);
        if (i === 1) await shot("sync-ready");
        await recordPosition();
        assert.ok(Math.max(...titles) - Math.min(...titles) <= 2, "title shifted: " + titles);
        assert.ok(
          Math.max(...positions) - Math.min(...positions) <= 2,
          "history shifted: " + positions,
        );
        await composer.fill("");
        console.log("PASS cached history and draft while paused at changes and rebind", width);
      }
      if (i % 2 === 0) {
        const previous = connections;
        assert.ok(transport);
        await transport.close({ code: 1012, reason: "fixture restart" });
        const deadline = Date.now() + 15000;
        while (connections === previous && Date.now() < deadline) await page.waitForTimeout(100);
        assert.ok(connections > previous, "phone did not reconnect");
      }
      await history.waitFor();
      await by("button", "下条消息的模型").waitFor();
      const before = catalogs;
      const warm = previousConnection === connections && Date.now() - previousRead < 25000;
      for (const model of ["GPT-6.1 Codex", "沿用会话模型"]) {
        await button("下条消息的模型");
        await by("radio", model).click();
        await by("button", "刷新模型").waitFor({ state: "hidden" });
      }
      assert.ok(catalogs - before <= 1, "opening a warm menu fetched the catalog again");
      if (warm) assert.equal(catalogs, before, "reopening the same Session within the TTL");
      if (catalogs > before) previousRead = started;
      previousConnection = connections;
      if (i % 2 === 0 && i + 1 < cycles) {
        await composer.fill(draft);
        await enabledSend.waitFor();
      }
      await button("返回");
      await by("button", "修复登录页样式").waitFor();
      await tab("外部");
      await text("检查移动端布局").waitFor();
      await tab("全部");
      await by("button", "修复登录页样式").waitFor();
      assert.deepEqual(unexpected, []);
      console.log(
        "PASS cycle",
        i + 1,
        "history ms",
        openMs,
        "connections",
        connections,
        "catalogs",
        catalogs,
        new Date().toISOString(),
      );
      if (i + 1 < cycles && idle > 0) await page.waitForTimeout(idle);
    }
    return;
  }
  if (checkQueue) {
    await text("正在读取更多会话…").waitFor();
    await shot("partial-list");
    await button("修复登录页样式");
    await page.getByText("登录按钮在手机上", { exact: false }).waitFor();
    const post = async (value) => {
      await page.getByRole("textbox").last().fill(value);
      await button("发送");
    };
    await post("先处理第一条");
    await page.getByPlaceholder("跟进这项任务…").waitFor();
    await post("排队的第二条");
    await by("button", "展开 1 条待发送消息").waitFor();
    await post("排队的第三条");
    await by("button", "展开 2 条待发送消息").waitFor();
    await shot("queue-collapsed");
    await button("展开 2 条待发送消息");
    await by("button", "将第 2 条上移").waitFor();
    await by("button", "取消第 1 条").waitFor();
    await shot("queue-expanded");
    await button("收起待发送消息");
    await button("返回");
    await button("修复登录页样式");
    await page
      .getByText(/收到：「排队的第三条」/)
      .first()
      .waitFor({ timeout: 30000 });
    for (const value of ["先处理第一条", "排队的第二条", "排队的第三条"])
      assert.equal(await text(value).count(), 1);
    assert.equal(await page.getByText(/条消息待发送/).count(), 0);
    assert.deepEqual(unexpected, []);
    await shot("queue-done");
    console.log(
      "PASS slow directory, queue disclosure and delivery after reopening the chat",
      width,
    );
    return;
  }
  await shot("home");
  assert.equal(externalRequests, 0);
  const search = "搜索会话、项目或消息摘要";
  if (longList) {
    const list = page.getByTestId("session-home");
    // The virtualized list initially contains only one batch of rows.
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="session-home"]');
      return el && el.scrollHeight >= el.clientHeight + 920;
    });
    await list.evaluate((el) => {
      el.scrollTop = 920;
    });
    const atOffset = () =>
      page.waitForFunction(
        () =>
          Math.abs((document.querySelector('[data-testid="session-home"]')?.scrollTop ?? 0) - 920) <
          2,
      );
    await atOffset();
    await button("滚动测试 15");
    await page.getByText("测试历史内容", { exact: false }).waitFor();
    // Let the unmounted RN Web list dispatch its delayed scroll-end event.
    await page.waitForTimeout(200);
    await button("返回");
    await atOffset();
    await button(search);
    await by("textbox", search).fill("登录");
    await button("修复登录页样式");
    await page.getByText("登录按钮在手机上", { exact: false }).waitFor();
    await button("返回");
    assert.equal(await by("textbox", search).inputValue(), "登录");
    assert.equal(
      await by("textbox", search).evaluate((el) => el === document.activeElement),
      false,
    );
    await button("关闭");
  }
  // With no selected project, a shortcut must ask before opening anything.
  await tab("工具");
  await shot("tools");
  await button("项目文件");
  await by("button", "codeshell，/fixture/projects/codeshell").waitFor();
  await shot("projects");
  await button("关闭面板");
  await tab("会话");
  await tab("外部");
  await text("整理构建产物").waitFor();
  await text("检查移动端布局").waitFor();
  await shot("external");
  await text("全部项目").click();
  await text("codeshell").last().click();
  await text("检查移动端布局").waitFor({ state: "hidden" });
  await text("整理构建产物").waitFor();
  await text("codeshell").first().click();
  await text("全部项目").last().click();
  await text("检查移动端布局").waitFor();
  await button(search);
  await by("textbox", search).fill("RELEASE.txt");
  await text("检查移动端布局").waitFor({ state: "hidden" });
  await text("整理构建产物").waitFor();
  await by("radio", "Codex").click();
  await button("整理构建产物");
  await by("button", "返回会话列表").waitFor();
  await page
    .getByTestId("work-session-transcript")
    .getByText("发布清单已保存到", { exact: false })
    .waitFor();
  await shot("codex");
  await button("查找对话");
  await by("textbox", "搜索已加载的内容").fill("release.txt");
  await text("1 条结果").waitFor();
  await by("radio", "提问").click();
  await text("没有匹配的内容").waitFor();
  await by("radio", "回复").click();
  await text("1 条结果").waitFor();
  await shot("room-search");
  await button("关闭面板");
  await button("项目文件");
  await text("/fixture/projects/codeshell").waitFor();
  await button("dist");
  await by("button", "下载 release.txt").waitFor();
  await button("关闭面板");
  await text("继续对话 / 接管").click();
  await text("确认接管").waitFor();
  await shot("confirm");
  await text("取消").click();
  await button("返回会话列表");
  assert.equal(await by("textbox", search).inputValue(), "RELEASE.txt");
  assert.equal(await by("radio", "Codex").getAttribute("aria-checked"), "true");
  await button("关闭");
  await by("radio", "Claude Code").click();
  await button("检查移动端布局");
  await by("button", "返回会话列表").waitFor();
  await page
    .getByTestId("work-session-transcript")
    .getByText("登录页在窄屏下", { exact: false })
    .waitFor();
  await shot("claude");
  assert.deepEqual(views, [true, true]);
  // Cancelling the first transcript's confirmation must never try to take over.
  assert.deepEqual(takeovers, []);
  await text("继续对话 / 接管").click();
  await text("确认接管").click();
  await text("演示电脑仅支持查看外部会话。").waitFor();
  await text("查看模式").waitFor();
  await button("返回会话列表");
  await tab("设置");
  await shot("settings");
  await button("默认权限");
  await text("新会话默认权限").waitFor();
  await button("返回");
  await by("button", "默认模型").waitFor();
  await button("用量");
  await text("使用记录").waitFor();
  assert.equal(await by("button", "返回上一级设置").count(), 0);
  await shot("usage");
  await button("返回");
  await button("Mimi 设置");
  await button("更换头像");
  await by("radio", "Maki").waitFor();
  await shot("avatars");
  await by("radio", "Maki").click();
  await by("button", "更换头像").waitFor();
  await button("关闭面板");
  await tab("Mimi");
  await page.waitForFunction(() =>
    [...document.images].some((img) => img.src.includes("maki.") && img.complete),
  );
  await shot("mimi");
  const mimi = by("textbox", "给 Mimi 发消息");
  let messages = 0;
  const uploads = [];
  await page.route("**/api/v1/mobile-workbench/mimi**", (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      messages++;
      if (req.url().endsWith("/attachments")) {
        uploads.push(req.postDataJSON());
        if (uploads.length === 1)
          return route.fulfill({ status: 503, json: { error: "演示上传失败" } });
      }
    }
    return route.fallback();
  });
  await mimi.fill("手机文字测试");
  await button("发送给 Mimi");
  await text("演示电脑收到了你的消息：手机文字测试").waitFor();
  assert.equal(messages, 1);
  const addMimiFile = async (action, file) => {
    await button("添加附件");
    const chooser = page.waitForEvent("filechooser");
    await button(action);
    await (await chooser).setFiles(file);
    await by("button", "移除 " + file.name).waitFor();
  };
  const note = { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("phone test") };
  await addMimiFile("选择文件", note);
  await button("发送给 Mimi");
  await text("演示上传失败").waitFor();
  await by("button", "移除 note.txt").waitFor();
  await button("发送给 Mimi");
  await text("演示电脑收到了 1 个附件").waitFor();
  assert.equal(uploads[1].message, "");
  assert.equal(uploads[1].sessionId, "dev-mimi");
  assert.equal(uploads[1].attachments[0].dataBase64, note.buffer.toString("base64"));
  await addMimiFile("选择文件", note);
  const photo = {
    name: "avatar.png",
    mimeType: "image/png",
    buffer: await readFile(new URL("../assets/mimi-avatars/mimi.png", import.meta.url)),
  };
  await addMimiFile("从照片选择图片", photo);
  await mimi.fill("图文测试");
  await button("发送给 Mimi");
  await text("演示电脑收到了 2 个附件").waitFor();
  assert.equal(uploads[2].message, "图文测试");
  assert.equal(uploads[2].attachments[1].dataBase64, photo.buffer.toString("base64"));
  assert.deepEqual(
    uploads[2].attachments.map((file) => file.kind),
    ["file", "image"],
  );
  assert.equal(messages, 4);
  await text("演示上传失败").waitFor({ state: "hidden" });
  await by("img", "avatar.png").waitFor();
  await button("查看图片 avatar.png");
  await button("放大图片");
  await text("160%").waitFor();
  await button("还原图片大小");
  await text("100%").waitFor();
  const cdp = await page.context().newCDPSession(page);
  const centerY = page.viewportSize().height / 2;
  const pinch = (type, distance) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: distance
        ? [-1, 1].map((direction, id) => ({
            x: width / 2 + direction * distance,
            y: centerY,
            id,
          }))
        : [],
    });
  await pinch("touchStart", 35);
  for (const span of [40, 50, 65, 70]) await pinch("touchMove", span);
  await pinch("touchEnd", 0);
  await cdp.detach();
  await page.getByText(/^(1[5-9]\d|2\d\d)%$/).waitFor();
  await shot("pinch");
  await button("还原图片大小");
  await text("100%").waitFor();
  await button("关闭图片");
  await shot("mimi-sent");
  const photos = [1, 2, 3, 4].map((n) => ({ ...photo, name: "preview-" + n + ".png" }));
  await button("添加附件");
  const multiple = page.waitForEvent("filechooser");
  await button("从照片选择图片");
  await (await multiple).setFiles(photos);
  await by("button", "移除 preview-4.png").waitFor();
  for (const file of photos) {
    const remove = await by("button", "移除 " + file.name).boundingBox();
    assert.ok(remove && remove.x >= 0 && remove.x + remove.width <= width, "all photos fit");
  }
  await shot("four-photos");
  for (const file of photos) await button("移除 " + file.name);
  assert.equal(messages, 4);
  await button("会话与项目");
  await by("radio", "Codex").click();
  await button("整理构建产物");
  await page
    .getByTestId("work-session-transcript")
    .getByText("发布清单已保存到", { exact: false })
    .waitFor();
  await button("返回会话列表");
  await by("radio", "Codex").waitFor();
  await button("关闭面板");
  await button("Mimi 设置");
  await by("button", "更换头像").waitFor();
  await button("关闭面板");
  await tab("工具");
  // An explicit home selection carries into Tools, even after clearing the filter.
  const workspace = by("button", "选择项目");
  await workspace.getByText("/fixture/projects/codeshell", { exact: true }).waitFor();
  await tab("会话");
  await text("全部项目").click();
  await text("web-app").last().click();
  await tab("工具");
  await workspace.getByText("/fixture/projects/web-app", { exact: true }).waitFor();
  await button("插件");
  await text("design-kit").waitFor();
  await button("返回");
  await text("/fixture/projects/web-app").waitFor();
  await button("选择项目");
  await by("textbox", "搜索项目名称或路径").fill("codeSHELL");
  await by("button", "web-app，/fixture/projects/web-app").waitFor({ state: "hidden" });
  await text("codeshell").last().click();
  await button("项目文件");
  await button("dist");
  await by("button", "下载 release.txt").waitFor();
  await by("radio", "最近修改").click();
  await shot("files");
  await button("在此目录搜索");
  await by("textbox", "在此目录搜索").fill("changeLOG");
  await by("button", "下载 release.txt").waitFor({ state: "hidden" });
  await button("预览 CHANGELOG.md");
  await page.getByText("在手机上搜索、预览和保存文件", { exact: false }).waitFor();
  await shot("preview");
  await by("radio", "原文").click();
  await page.getByText("# 移动端更新", { exact: false }).waitFor();
  await button("返回列表");
  await button("关闭");
  await button("预览 mimi.png");
  await page.waitForFunction(() =>
    [...document.images].some(
      (img) => img.src.startsWith("data:image/png;base64,") && img.naturalWidth > 1,
    ),
  );
  await button("返回列表");
  await by("radio", "大小").click();
  await by("button", "下载 release.txt").waitFor();
  staleFile = true;
  await button("下载 release.txt");
  await page.getByText("未保存。", { exact: false }).waitFor();
  assert.equal(downloaded, 0);
  staleFile = false;
  const downloading = page.waitForEvent("download");
  await button("下载 release.txt");
  const download = await downloading;
  assert.equal(download.suggestedFilename(), "release.txt");
  assert.equal(await readFile(await download.path(), "utf8"), "Release checklist\n");
  await button("关闭面板");
  await tab("会话");
  await tab("工具");
  await text("codeshell").waitFor();
  await shot("workspace");
  for (const provider of ["Codex", "Claude Code"]) {
    await button("新建 " + provider + " 会话");
    assert.equal(await by("radio", "codeshell").getAttribute("aria-checked"), "true");
    assert.equal(await by("radio", "web-app").getAttribute("aria-checked"), "false");
    if (longList) {
      const start = await by("button", "在电脑上启动").boundingBox();
      assert.ok(start && start.y + start.height <= page.viewportSize().height);
      const projectSearch = by("textbox", "搜索项目名称或路径");
      await projectSearch.fill("web-app");
      await by("radio", "codeshell").waitFor({ state: "hidden" });
      assert.ok(await by("button", "在电脑上启动").isDisabled());
      await projectSearch.fill("codeSHELL");
      await by("radio", "web-app").waitFor({ state: "hidden" });
      await by("radio", "codeshell").click();
    }
    if (provider === "Codex") await shot("create-cli");
    await button("在电脑上启动");
    await page
      .getByTestId("work-session-transcript")
      .getByText("已创建演示会话", { exact: false })
      .waitFor();
    await button("返回会话列表");
  }
  assert.deepEqual(created, [
    ["codex", "/fixture/projects/codeshell", "default"],
    ["claude-code", "/fixture/projects/codeshell", "default"],
  ]);
  const projectRead = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/v1/configuration",
  );
  await button("Skill");
  assert.equal(
    decodeURIComponent((await projectRead).headers()["x-codeshell-workspace"]),
    "/fixture/projects/codeshell",
  );
  await text("release-notes").waitFor();
  await shot("skills");
  await button("返回");
  await by("button", "项目会话").waitFor();
  await button("项目会话");
  await text("整理发布清单").waitFor();
  await text("修复登录页样式").waitFor({ state: "hidden" });
  await text("codeshell").first().click();
  await text("全部项目").last().click();
  await tab("工具");
  await button("面板");
  await page.getByText("管理面板", { exact: true }).waitFor();
  await shot("panels");
  await button("关闭面板");
  await button("Panel CLI");
  await button("新建终端");
  await by("button", "填入命令").waitFor();
  await shot("panel-cli");
  assert.deepEqual(typed, []);
  await button("填入命令");
  await page.waitForFunction(() =>
    document.body.innerText.replace(/\s+/g, "").includes("demo$code-shellpanelconsole"),
  );
  assert.deepEqual(typed, ["code-shell panel console"]);
  await shot("inserted");
  await button("关闭面板");
  await button("终端");
  await shot("terminal");
  await button("关闭面板");
  await tab("会话");
  await tab("全部");
  await button("修复登录页样式");
  await page.getByText("登录按钮在手机上", { exact: false }).waitFor();
  await shot("chat");
  for (const model of ["GPT-6.1 Codex", "Opus（Claude Code）", "沿用会话模型"]) {
    await button("下条消息的模型");
    await by("radio", model).click();
    await by("button", "刷新模型").waitFor({ state: "hidden" });
    if (model !== "沿用会话模型")
      await by("button", "下条消息的模型").getByText(model, { exact: true }).waitFor();
  }
  await button("查找对话");
  await by("textbox", "搜索已加载的内容").fill("键盘");
  await text("2 条结果").waitFor();
  await shot("search");
  await button("关闭面板");
  await button("会话选项");
  await text("项目文件").click();
  await button("dist");
  await by("button", "下载 release.txt").waitFor();
  await button("关闭面板");
  await button("返回");
  disabled = true;
  await tab("外部");
  await by("radio", "Codex").click();
  await page.getByText("电脑尚未开启 Codex", { exact: false }).waitFor();
  assert.equal(await text("整理构建产物").count(), 0);
  await shot("disabled");
  disabled = false;
  await button("重试读取外部会话");
  await text("整理构建产物").waitFor();
  await by("radio", "全部来源").click();
  await tab("设置");
  await button("手机设置");
  await button("界面语言");
  await text("English").click();
  await button("Back");
  await tab("Tools");
  await shot("tools-en");
  await tab("Sessions");
  await text("检查移动端布局").waitFor();
  await shot("external-en");
  assert.deepEqual(takeovers, ["demo-claude-layout"]);
  assert.deepEqual(unexpected, []);
  console.log("PASS phone navigation, both CLI transcripts, avatar, panels, files and chat", width);
}
try {
  await walkthrough();
} catch (error) {
  if (!preview)
    console.log(
      await page
        ?.locator("body")
        .innerText()
        .catch(() => ""),
    );
  await shot("failure");
  throw error;
} finally {
  await browser?.close();
  host.kill("SIGINT");
  await exit;
  await rm(home, { recursive: true, force: true });
}
