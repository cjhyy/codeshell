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
    isMobile: true,
    hasTouch: true,
  });
  const emulation = await page.context().newCDPSession(page);
  await emulation.send("Emulation.setLocaleOverride", { locale: "zh_CN" });
  page.setDefaultTimeout(8_000);
  const errors = [];
  const events = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const uploaded = [];
  const externalRequests = [];
  let historyReads = 0;
  let workReads = 0;
  const sent = [];
  const enhanced = process.env.MOBILE_COMPOSER_TEST === "1";
  const revision = "a".repeat(64);
  let current = "default";
  let confirmMode;
  const turnModel = (effort) => ({ id: "fixture-text", revision, effort });
  let pendingKey;
  let checks = 0;
  let activeGoal = null;
  let conflict = false;
  let pendingGoal;
  let blankRead = false;
  let stateVersion = 1;
  const screenshot = async (name) => {
    if (process.argv[3])
      await page.screenshot({
        path: process.argv[3] + "/" + viewport.width + "-" + name + ".png",
        animations: "disabled",
      });
  };
  const content = [];
  let active = false;
  const attachmentId = "att_0000000000000001_00000000-0000-4000-8000-000000000001";
  const legacy = "book";
  let stream;
  const fixtureImage = Buffer.concat([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=",
      "base64",
    ),
    Buffer.alloc(300_000, 21),
  ]);
  let releaseConfiguration;
  const cold = new Promise((resolve) => {
    releaseConfiguration = resolve;
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== url.origin) {
      externalRequests.push(target.origin);
      return route.abort();
    }
    if (target.pathname === "/api/v1/desktop/session") return route.fulfill({ json: { ok: true } });
    if (target.pathname === "/api/v1/panels")
      return route.fulfill({
        json: {
          workspace: "/fixture",
          hasProject: true,
          panels: [
            {
              id: "notes",
              title: { default: "Notes", en: "Reading notes", "zh-CN": "笔记" },
              enabled: true,
              compatibility: { supported: true, reasons: [] },
            },
            {
              id: "charts",
              title: { default: "Charts", "zh-CN": "图表" },
              enabled: false,
              globalDisabled: true,
              compatibility: { supported: true, reasons: [] },
            },
          ],
        },
      });
    if (target.pathname === "/api/v1/configuration/global") {
      assert.equal(request.method(), "GET");
      return route.fulfill({
        json: {
          workspace: { path: "", settingsScope: "user" },
          defaults: { permissionMode: "default" },
          skills: [],
          mcpServers: [],
          canEditModelConnections: true,
          catalog: [
            {
              id: "local-only",
              displayName: "桌面提供的名称",
              needsKey: false,
              modelPresets: [
                {
                  value: "fixture",
                  label: "样例模型",
                  parameters: [{ name: "enabled", label: "桌面选项", control: "toggle" }],
                },
              ],
            },
          ],
          connections: [],
        },
      });
    }
    if (target.pathname === "/api/v1/configuration") {
      await cold;
      assert.equal(request.method(), "GET");
      assert.equal(decodeURIComponent(request.headers()["x-codeshell-workspace"]), "/fixture");
      return route.fulfill({
        json: {
          workspace: { path: "/fixture", settingsScope: "local" },
          defaults: {},
          skills: [],
          mcpServers: [],
          connections: ["high", "low", "high"].map((reasoning, index) => ({
            id: ["fixture-text", "fixture-light", "fixture-unavailable"][index],
            tag: "text",
            catalogId: "fixture",
            model: "local",
            paramValues: { reasoning },
          })),
          catalog: [
            {
              id: "fixture",
              displayName: "测试服务",
              modelPresets: [
                {
                  value: "local",
                  label: "本地模型",
                  parameters: [
                    {
                      name: "reasoning",
                      label: "思考强度",
                      control: "enum",
                      options: ["low", "high"],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    if (target.pathname === "/api/v1/session-attachments/content") {
      assert.equal(target.searchParams.get("attachmentId"), attachmentId);
      assert.equal(target.searchParams.get("sessionId"), "notes");
      assert.equal(target.searchParams.get("projectId"), "atlas");
      assert.equal(target.searchParams.get("hostId"), identity.sessionReadHostId);
      workReads++;
      const body =
        target.searchParams.get("variant") === "thumbnail"
          ? fixtureImage.subarray(0, fixtureImage.length - 300_000)
          : fixtureImage;
      return route.fulfill({
        contentType: "image/png",
        body,
        headers: { "Content-Length": String(body.length) },
      });
    }
    if (target.pathname === "/api/v1/files/content") {
      assert.equal(target.searchParams.get("workspace"), "/fixture");
      assert.equal(target.searchParams.get("path"), ".code-shell/attachments/book/history.png");
      historyReads++;
      return route.fulfill({ contentType: "image/png", body: fixtureImage });
    }
    if (target.pathname.startsWith("/api/mobile/uploads/") && request.method() === "PUT") {
      const id = target.pathname.split("/").at(-1);
      uploaded.push({ id, bytes: request.postDataBuffer() });
      return route.fulfill({ status: id === "image-ticket-1" ? 401 : 201 });
    }
    return route.continue();
  });
  let tickets = 0;
  let sockets = 0;
  await page.routeWebSocket("ws://" + url.host + "/ws", (ws) => {
    sockets++;
    const send = (frame) => ws.send(JSON.stringify(frame));
    stream = (seq, event) => send({ type: "session.stream", sessionId: "book", seq, event });
    ws.onMessage((data) => {
      const frame = JSON.parse(data);
      events.push(frame);
      if (
        workRead(ws, frame, {
          content,
          active,
          stateVersion,
          legacy: frame.params?.sessionId === legacy,
          gap: true,
        })
      )
        return;
      if (frame.method === "session-v2/sessions/getInputReceipt") {
        assert.deepEqual(frame.params, pendingKey);
        checks++;
        send({
          type: "session.v2.reply",
          requestId: frame.requestId,
          result: conflict
            ? { ...pendingKey, status: "unknown" }
            : { ...pendingKey, status: "accepted", turnId: "turn" },
        });
        return;
      }
      if (frame.method === "session-v2/sessions/submitInput") {
        const { input, channel, ...key } = frame.params;
        assert.equal(channel, "mobile");
        assert.equal(key.operationId, key.inputId);
        assert.equal(key.hostId, identity.sessionReadHostId);
        assert.equal(key.projectId, "atlas");
        assert.equal(key.sessionId, "notes");
        sent.push({ ...input, sessionId: key.sessionId });
        if (conflict) {
          assert.equal(input.goalInput.action, "replace");
          assert.equal(input.goalInput.expectedGoalId, "goal-b");
          activeGoal = { ...activeGoal, revision: 2, objective: "桌面刚改的目标" };
          stateVersion++;
          pendingKey = key;
          send({
            type: "session.v2.reply",
            requestId: frame.requestId,
            result: { receipt: { ...key, status: "unknown" } },
          });
          return;
        }
        if (input.goalInput?.action === "create")
          pendingGoal = { goalId: "goal-a", revision: 1, objective: input.text, paused: false };
        if (input.goalInput?.action === "continue") {
          activeGoal = { ...activeGoal, revision: 2 };
          stateVersion++;
        }
        if (input.goalInput?.action === "replace") {
          activeGoal = { goalId: "goal-b", revision: 1, objective: input.text, paused: false };
          stateVersion++;
        }
        if (sent.length === 4) {
          pendingKey = key;
          send({
            type: "session.v2.reply",
            requestId: frame.requestId,
            result: { receipt: { ...key, status: "unknown" } },
          });
          return;
        }
        const attachments = input.attachments.map(({ name, mime, size }, index) => ({
          attachmentId: index ? attachmentId.slice(0, -1) + "2" : attachmentId,
          name,
          mime,
          size,
        }));
        content.push([
          "session_user_message",
          input.text,
          attachments.length ? { attachments } : {},
        ]);
        send({
          type: "session.v2.reply",
          requestId: frame.requestId,
          result: { receipt: { ...key, status: "accepted", turnId: "turn" } },
        });
        return;
      }
      const reply = (type, rest) =>
        send({ type, sessionId: frame.sessionId, requestId: frame.requestId, ...rest });
      switch (frame.type) {
        case "pair.complete":
          send({ type: "pair.ok", device: identity.device });
          break;
        case "auth.device":
          send({
            type: "auth.ok",
            ...identity,
            capabilities: {
              nativeModelSelection: 1,
              fileAttachments: 1,
              ...(enhanced && { composer: 1, goalControls: 1 }),
            },
          });
          break;
        case "session.list":
          reply("session.list.ok", {
            sessions: [
              {
                id: "notes",
                title: "本周笔记",
                cwd: "/fixture",
                updatedAt: Date.now() + 10000,
                origin: "desktop",
              },
              {
                id: "book",
                title: "读书笔记",
                origin: "desktop",
                cwd: "/fixture",
                updatedAt: Date.now(),
              },
            ],
            nextCursor: null,
          });
          break;
        case "session.select":
          reply("permission.mode", { mode: "default" });
          break;
        case "goal.get":
          if (pendingGoal) blankRead = true;
          reply("goal.state", { ok: true, goal: activeGoal });
          break;
        case "composer.read":
        case "composer.setMode": {
          assert.ok(enhanced);
          const target = frame.target;
          const respond = () =>
            reply("composer.result", {
              catalog: {
                target,
                goalInput: { runtime: "native", current: activeGoal, revision },
                commands: [
                  {
                    command: "/review",
                    name: "复核笔记",
                    source: "项目技能",
                    description: "按章节检查内容",
                    revision,
                  },
                ],
                approval: {
                  current,
                  revision,
                  options: [
                    {
                      value: "default",
                      label: "请求批准",
                      description: "操作前询问",
                      risk: "normal",
                    },
                    {
                      value: "acceptEdits",
                      label: "接受编辑",
                      description: "允许自动编辑文件，需在电脑确认。",
                      risk: "elevated",
                    },
                    {
                      value: "bypassPermissions",
                      label: "完全访问",
                      description: "高风险，电脑确认后跳过工具审批。",
                      risk: "high",
                    },
                  ],
                },
                models: [
                  { id: "fixture-text", label: "本轮测试", efforts: ["low", "high"], revision },
                ],
              },
            });
          if (frame.type === "composer.setMode")
            confirmMode = () => {
              current = frame.mode;
              respond();
            };
          else respond();
          break;
        }
        case "permission.setMode":
          reply("permission.mode", { mode: frame.mode });
          break;
        case "session.history":
          reply("session.history.ok", {
            events: [
              {
                type: "user_message",
                text: "上次的截图",
                attachments: [
                  {
                    name: "history.png",
                    size: fixtureImage.length,
                    mime: "image/png",
                    path: ".code-shell/attachments/book/history.png",
                  },
                  {
                    name: "other.png",
                    size: 42,
                    mime: "image/png",
                    path: ".code-shell/attachments/other/private.png",
                  },
                ],
              },
            ],
          });
          break;
        case "runtime.models":
          reply("runtime.models.ok", {
            models: [],
            nativeCatalog: {
              sessionId: frame.sessionId,
              connections: [
                { id: "fixture-text", label: "本地模型" },
                { id: "fixture-light", label: "本地模型" },
              ],
            },
          });
          break;
        case "attachment.upload.begin": {
          const uploadId = `image-ticket-${++tickets}`;
          reply("attachment.upload.ready", {
            clientId: frame.clientId,
            uploadId,
            putUrl: "/api/mobile/uploads/" + uploadId,
            expiresAt: Date.now() + 60_000,
          });
          break;
        }
        case "chat.send":
          reply("chat.accepted", { clientMessageId: frame.clientMessageId, attachments: [] });
          break;
      }
    });
  });

  await pairAsGuest(page, url);
  await page.getByRole("button", { name: "继续会话" }).click();
  // Current mode, model capabilities and a working setter do not declare switchable modes.
  const modelButton = page.getByRole("button", { name: "下条消息的模型" });
  await modelButton.waitFor();
  const modes = page.getByRole("button", { name: "权限模式" });
  if (enhanced) {
    await modes.click();
    await page.getByRole("radio", { name: /完全访问/ }).click();
    await page.getByRole("button", { name: "确认切换" }).waitFor();
    await screenshot("mode-confirm");
    assert.equal(await page.getByText(/Codex 完全访问/).count(), 0);
    await page
      .getByText(/电脑确认后.*工具审批/)
      .first()
      .waitFor();
    assert.ok(!confirmMode);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.getByRole("radio", { name: /接受编辑/ }).click();
    await page
      .getByText(/等待电脑确认/)
      .first()
      .waitFor();
    assert.equal(current, "default");
    assert.equal(events.filter((e) => e.type === "composer.setMode").length, 1);
    confirmMode();
    await modes.click();
    await page.getByRole("radio", { name: /接受编辑/ }).waitFor();
    await page.getByRole("radio", { name: /接受编辑/, checked: true }).waitFor();
    await page.getByRole("button", { name: "关闭", exact: true }).click();
  } else assert.equal(await modes.count(), 0);
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  const spinner = page.getByLabel("正在读取模型", { exact: true });
  await spinner.waitFor();
  await page.waitForTimeout(350);
  const indicator = await spinner.boundingBox();
  console.log("会话设置", indicator);
  await screenshot("loading-models");
  // This WorkbenchSheet is right aligned at 94% width. Measure against its own center.
  const center = page.viewportSize().width * (1 - 0.94 / 2);
  assert.ok(
    indicator &&
      Math.abs(indicator.y - 97) < 3 &&
      Math.abs(indicator.x + indicator.width / 2 - center) < 3,
  );

  releaseConfiguration();
  await page.getByRole("button", { name: /测试服务/ }).click();
  assert.equal(await page.getByRole("radio", { name: /fixture-unavailable/ }).count(), 0);
  await page.getByRole("radio", { name: /fixture-light.*low/ }).click();
  await page.getByRole("button", { name: "关闭面板" }).click();
  await modelButton.getByText(/本地模型.*low/).waitFor();
  await page.getByLabel("消息输入框").fill("/");
  if (enhanced) {
    const item = page.getByRole("button", { name: /^\/review/ });
    await item.waitFor();
    await screenshot("slash");
    await item.click();
    assert.equal(await page.getByLabel("消息输入框").inputValue(), "/review ");
    assert.equal(sent.length, 0);
  } else assert.equal(await page.getByRole("button", { name: /^\// }).count(), 0);
  await modelButton.click();
  await page.getByRole("radio", { name: /本地模型.*fixture-light.*low/ }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await modelButton.getByText(/本地模型.*low/).waitFor();
  await modelButton.click();
  await page.getByRole("radio", { name: /本地模型.*fixture-text.*high/ }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await modelButton.getByText(/本地模型.*high/).waitFor();
  const pickEffort = async (effort) => {
    await modelButton.click();
    const entry = page.getByRole("radio", { name: new RegExp("本轮测试.*" + effort) });
    await entry.waitFor();
    await entry.click({ trial: true });
    await screenshot(sent.length ? "effort-" + sent.length : "effort");
    await entry.click();
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    await modelButton.getByText(new RegExp("本轮测试.*" + effort)).waitFor();
  };
  if (enhanced) await pickEffort("high");
  await screenshot("composer");
  const text = enhanced ? "/review 把笔记按章节整理" : "把笔记按章节整理";
  await page.getByLabel("消息输入框").fill(text);
  assert.equal(await page.getByRole("button", { name: "界面语言" }).count(), 0);
  await page.getByRole("tab", { name: "设置" }).click();
  await page.getByRole("button", { name: "手机设置", exact: true }).click();
  await page.getByRole("button", { name: "界面语言" }).click();
  await page.getByRole("radio", { name: "English" }).click();
  assert.equal(await page.getByRole("tab", { name: "Sessions", exact: true }).count(), 1);
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: "Sessions and projects" }).waitFor();
  const untranslated = await page
    .getByText(/^(原项目|加载最新内容|发一条消息开始)$/)
    .allTextContents();
  await page.getByRole("button", { name: "Open Dot" }).click();
  await page.getByText("Terminal", { exact: true }).waitFor();
  await page.getByText("Panels", { exact: true }).waitFor();
  const panels = page.getByText("Panels", { exact: true });
  await panels.click({ trial: true });
  await screenshot("english-tools");
  await panels.click();
  await page.getByText("Manage panels", { exact: true }).click({ trial: true });
  await screenshot("english-panels");
  assert.deepEqual(
    {
      untranslated,
      panels: await page.getByRole("button", { name: /^Reading notes.*Open panel/ }).count(),
      disabled: await page.getByRole("button", { name: /^Charts.*Disabled/ }).count(),
    },
    { untranslated: [], panels: 1, disabled: 1 },
  );
  assert.ok(await page.getByRole("button", { name: /^Charts/ }).isDisabled());
  assert.ok(await page.getByRole("button", { name: /^Reading notes/ }).isEnabled());
  await page.getByRole("button", { name: "Close panel" }).click();
  assert.equal(await page.getByLabel("Message input").inputValue(), text);
  assert.equal(
    await page.getByRole("button", { name: "Permission mode" }).count(),
    enhanced ? 1 : 0,
  );
  await page.getByRole("button", { name: "Model for next message" }).click();
  await page.getByRole("radio", { name: /本地模型.*fixture-text.*high/ }).waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(sockets, 1);
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("button", { name: /^Computer settings/ }).click();
  await page.getByText("Default permissions for new sessions", { exact: true }).waitFor();
  await page.getByText("Model", { exact: true }).waitFor();
  await page.getByText("Ask every time", { exact: true }).waitFor();
  await screenshot("english-settings");
  const backSettings = page.getByRole("button", { name: "Back to settings", exact: true });
  await page.getByRole("button", { name: /^Default permissions for new sessions/ }).click();
  await page.getByRole("radio", { name: "Ask every time", checked: true }).waitFor();
  await page.getByText("Auto-accept edits", { exact: true }).waitFor();
  await page.getByText("Allow all", { exact: true }).waitFor();
  await screenshot("english-permissions");
  await backSettings.click();
  await page.getByText("Model", { exact: true }).click();
  await page.getByText("Chat model", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByText("桌面提供的名称", { exact: true }).waitFor();
  const modelId = page.getByLabel("Model ID", { exact: true });
  await modelId.fill("fixture");
  await page.getByText("桌面选项", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Off", exact: true }).scrollIntoViewIfNeeded();
  await screenshot("english-model-editor");
  await modelId.fill("");
  await page.getByRole("button", { name: "Close panel" }).click();
  await backSettings.click();
  await backSettings.click();
  await page.getByRole("button", { name: "Phone settings", exact: true }).click();
  await page.getByRole("button", { name: "App language" }).click();
  await page.getByRole("radio", { name: "English", checked: true }).waitFor();
  await page.getByRole("radio", { name: "Follow system" }).click();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  // Exercise the real AppState listener and Intl locale in the isolated Web export.
  const foreground = async (locale) => {
    await emulation.send("Emulation.setLocaleOverride", { locale });
    const actual = await page.evaluate(() => {
      globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange"));
      return Intl.DateTimeFormat().resolvedOptions().locale;
    });
    assert.equal(actual, locale.replace("_", "-"));
  };
  await foreground("en_US");
  assert.equal(await page.getByLabel("Message input").inputValue(), text);
  await screenshot("system-english");
  await foreground("zh_CN");
  assert.equal(await page.getByLabel("消息输入框").inputValue(), text);
  assert.equal(sockets, 1);
  assert.equal(sent.length, 0);
  await page.getByLabel("发送", { exact: true }).click();
  await page.waitForFunction(
    () => globalThis.document.querySelector('[aria-label="消息输入框"]')?.value === "",
  );

  assert.equal(events.find((event) => event.type === "runtime.models")?.sessionId, "notes");
  assert.deepEqual(
    events.filter((event) => event.type === "permission.setMode").map((event) => event.mode),
    [],
  );
  assert.equal(events.filter((event) => event.type === "chat.send").length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, "notes");
  if (enhanced) {
    assert.deepEqual(sent[0].turnModel, turnModel("high"));
    assert.deepEqual(sent[0].command, { name: "/review", revision });
    assert.ok(!("nativeConnectionId" in sent[0]));
  } else assert.equal(sent[0].nativeConnectionId, "fixture-text");
  assert.equal(sent[0].permissionMode, enhanced ? "acceptEdits" : "default");
  assert.ok(!("effort" in sent[0]) && !("modelKey" in sent[0]));
  assert.equal(await page.getByRole("button", { name: "选择文件" }).count(), 0);
  await page.getByRole("button", { name: "添加附件" }).click();
  const camera = page.getByRole("button", { name: "拍照", exact: true });
  await camera.waitFor();
  const first = await camera.boundingBox();
  const last = await page.getByRole("button", { name: "当前目标", exact: true }).boundingBox();
  const inputBox = await page.getByLabel("消息输入框").boundingBox();
  assert.ok(
    first.x >= 0 &&
      first.x === last.x &&
      first.y >= 0 &&
      first.y + first.height <= last.y &&
      last.y + last.height < inputBox.y,
  );
  await page.mouse.click(viewport.width - 40, 112);
  await camera.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "添加附件" }).click();
  await camera.waitFor();
  await page.keyboard.press("Escape");
  await camera.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "添加附件" }).click();
  await page.getByRole("button", { name: "插件", exact: true }).waitFor();
  await page.getByRole("button", { name: "当前目标", exact: true }).click();
  await page.getByText(/当前会话没有目标/).waitFor();
  await page.getByRole("button", { name: "关闭面板", exact: true }).click();
  await modelButton.click();
  await page.getByRole("radio", { name: /fixture-light.*low/ }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  if (enhanced) await pickEffort("low");
  await page.getByRole("button", { name: "添加附件" }).click();
  const choosingFile = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择文件" }).click();
  const chooser = await choosingFile;
  await chooser.setFiles({ name: "fixture.png", mimeType: "image/png", buffer: fixtureImage });
  await page.getByRole("img", { name: "fixture.png", exact: true }).waitFor();
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText("Image upload failed (401)", { exact: false }).waitFor();
  await page.getByRole("img", { name: "fixture.png", exact: true }).waitFor();
  assert.equal(sent.length, 1);
  await screenshot("upload-retry");

  await page.getByLabel("发送", { exact: true }).click();
  await page.getByLabel("移除 fixture.png").waitFor({ state: "hidden" });
  await page.getByRole("img", { name: "fixture.png", exact: true }).waitFor();
  await page.getByRole("button", { name: "查看图片 fixture.png", exact: true }).click();
  await page.waitForFunction(
    (bytes) =>
      Array.from(globalThis.document.querySelectorAll('[aria-modal="true"] img')).some(
        (img) => img.src.startsWith("data:image/png;base64,") && img.src.length >= bytes,
      ),
    (fixtureImage.length * 4) / 3,
  );
  await page.getByRole("button", { name: "关闭图片", exact: true }).click();
  const imageOnly = sent.at(-1);
  if (enhanced) assert.deepEqual(imageOnly.turnModel, turnModel("low"));
  else assert.equal(imageOnly.nativeConnectionId, "fixture-light");
  assert.ok(!("effort" in imageOnly) && !("queue" in imageOnly));
  await modelButton.click();
  await page.getByRole("radio", { name: /本地模型.*fixture-text.*high/ }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  assert.equal(imageOnly.text, "");
  assert.equal(imageOnly.sessionId, "notes");
  assert.equal(imageOnly.attachments[0].uploadId, "image-ticket-2");
  assert.deepEqual(uploaded, [
    { id: "image-ticket-1", bytes: fixtureImage },
    { id: "image-ticket-2", bytes: fixtureImage },
  ]);
  // Multiple original files can be the entire message, including formats with no registered MIME.
  await page.getByRole("button", { name: "添加附件" }).click();
  const pickingDocuments = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择文件" }).click();
  const documents = await pickingDocuments;
  assert.equal(await documents.element().getAttribute("accept"), "*/*");
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF");
  const sourceCode = Buffer.from("print('hello')\n");
  await documents.setFiles([
    { name: "笔记.pdf", mimeType: "application/pdf", buffer: pdf },
    { name: "example.py", mimeType: "text/plain", buffer: sourceCode },
  ]);
  await page.getByLabel("移除 笔记.pdf").waitFor();
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByLabel("移除 笔记.pdf").waitFor({ state: "hidden" });
  const filesOnly = sent.at(-1);
  assert.equal(filesOnly.text, "");
  assert.deepEqual(
    filesOnly.attachments.map((a) => [a.name, a.mime, a.transport]),
    [
      ["笔记.pdf", "application/pdf", "upload"],
      ["example.py", "text/plain", "upload"],
    ],
  );
  assert.deepEqual(
    uploaded.slice(-2).map((item) => item.bytes),
    [pdf, sourceCode],
  );
  assert.ok(workReads > 0);
  active = true;
  content.push(["text_delta", "正在处理"], ["text_delta", "补充要求"]);
  await page.getByText("正在处理补充要求", { exact: true }).waitFor();
  const handles = page.getByRole("button", { name: "查看条目详情 · 回复片段", exact: true });
  assert.equal(await handles.count(), 1);
  await page.getByRole("button", { name: /展开 2 条片段记录/ }).click();
  assert.equal(await handles.count(), 2);
  await handles.last().click();
  await page.getByText("正在处理", { exact: true }).waitFor();
  await page.getByRole("button", { name: /收起 2 条片段记录/ }).click();
  assert.equal(await handles.count(), 1);
  await page.getByLabel("消息输入框").fill("补充一条要求");
  await page.getByRole("button", { name: "停止", exact: true }).waitFor();
  assert.ok(await page.getByRole("button", { name: "发送", exact: true }).isEnabled());
  assert.equal(await page.getByText(/较早的会话记录已缺失|较早的部分输出不完整/).count(), 0);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByLabel("消息输入框").focus();
  await page.setViewportSize({ width: 320, height: 352 });
  await page.getByRole("button", { name: "添加附件" }).click();
  const goal = page.getByRole("button", { name: "当前目标", exact: true });
  await goal.scrollIntoViewIfNeeded();
  const end = await goal.boundingBox();
  const box = await page.getByLabel("消息输入框").boundingBox();
  assert.ok(
    end && end.x >= 0 && end.x + end.width <= 320 && end.y >= 0 && end.y + end.height < box.y,
  );
  if (process.argv[3]) await page.screenshot({ path: process.argv[3] + "/320-chat-menu.png" });
  await page.keyboard.press("Escape");
  await goal.waitFor({ state: "hidden" });
  await page.setViewportSize(viewport);
  // The legacy renderer receives stream events and path-scoped images. V2 owns input.
  await page.getByRole("button", { name: "会话与项目" }).click();
  await page.getByRole("button", { name: "读书笔记", exact: true }).click();
  await page.getByText(/旧会话仅供查看/).waitFor();
  assert.equal(await page.getByRole("button", { name: "发送", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "权限模式" }).count(), 0);
  assert.equal(historyReads, 0);
  await page.getByRole("button", { name: "查看图片 history.png", exact: true }).click();
  await page.getByRole("img", { name: "history.png", exact: true }).last().waitFor();
  await page.getByRole("button", { name: "关闭图片", exact: true }).click();
  assert.ok(historyReads > 0);
  assert.equal(typeof stream, "function");
  stream(1, { type: "stream_request_start", turnNumber: 1 });
  stream(2, { type: "text_delta", text: "## 正在整理 Markdown\n\n**中文** 与 English" });
  await page.getByRole("heading", { name: "正在整理 Markdown" }).waitFor();
  const longLine = "const longLine = " + JSON.stringify("mixed 中文 text ".repeat(24)) + ";";
  stream(3, {
    type: "text_delta",
    text:
      "\n\n```ts\n" +
      longLine +
      "\n```\n\n" +
      "| 项目 | Status | 数量 |\n| --- | --- | ---: |\n| 测试 | Ready | 3 |\n\n" +
      "[公开文档](https://example.test/) [不安全链接](javascript:alert(1))\n\n" +
      "![外部图像](https://example.test/pixel.png)",
  });
  const code = page.getByLabel("代码块");
  const table = page.getByLabel("表格");
  await code.getByText(longLine, { exact: true }).waitFor();
  await table.getByText("Ready", { exact: true }).waitFor();
  assert.ok(await code.evaluate((el) => el.scrollWidth > el.clientWidth));
  assert.ok(await table.evaluate((el) => el.scrollWidth > el.clientWidth));
  assert.equal(
    await code
      .getByText(longLine, { exact: true })
      .evaluate((el) => globalThis.getComputedStyle(el).userSelect),
    "text",
  );
  await page.getByRole("link", { name: "公开文档" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "不安全链接" }).count(), 0);
  stream(4, { type: "turn_complete", reason: "completed" });
  await page.getByRole("heading", { name: "正在整理 Markdown" }).waitFor();
  stream(5, { type: "stream_request_start", turnNumber: 2 });
  stream(6, { type: "thinking_delta", text: "先核对资料" });
  await page.getByRole("button", { name: "查看思考过程" }).waitFor();
  assert.equal(await page.getByText("先核对资料", { exact: true }).count(), 0);
  stream(7, {
    type: "tool_use_start",
    toolCall: { id: "read-notes", toolName: "Read", args: { path: "notes" } },
  });
  await page.getByRole("button", { name: /运行中.*读取 ×1/ }).waitFor();
  assert.equal(await page.getByText("Read", { exact: true }).count(), 0);
  stream(8, {
    type: "tool_result",
    result: { id: "read-notes", result: "路径不存在", isError: true },
  });
  stream(9, { type: "text_delta", text: "核对完毕。" });
  stream(10, { type: "turn_complete", reason: "completed" });
  await page.getByText("核对完毕。", { exact: true }).waitFor();
  assert.equal(await page.getByText("先核对资料", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Read", { exact: true }).count(), 0);
  await page.getByRole("button", { name: /读取 ×1.*失败/ }).click();
  await page.getByText("Read", { exact: true }).waitFor();
  await page.getByRole("button", { name: /工具 Read/ }).click();
  await page.getByText("路径不存在", { exact: true }).waitFor();
  await page.getByRole("button", { name: "查看思考过程" }).click();
  await page.getByText("先核对资料", { exact: true }).waitFor();
  const diagnostic =
    "thread/resume failed: thread-store conflict: thread fixture already has an active writer (code -32600)";
  stream(11, { type: "error", error: diagnostic });
  await page.getByText("会话正被其他进程使用").waitFor();
  assert.equal(await page.getByText(diagnostic, { exact: true }).count(), 0);
  await page.getByRole("button", { name: "查看错误详情" }).click();
  await page.getByText(diagnostic, { exact: true }).waitFor();
  await page.getByRole("button", { name: "会话与项目" }).click();
  await page.getByRole("button", { name: "本周笔记", exact: true }).click();
  assert.equal(await page.getByLabel("消息输入框").inputValue(), "补充一条要求");
  assert.equal(sent.length, 3);
  if (enhanced) await pickEffort("high");
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText("等待核对送达记录", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("消息输入框").inputValue(), "补充一条要求");
  assert.ok(await page.getByRole("button", { name: "添加附件" }).isDisabled());
  await screenshot("uncertain");
  await foreground("en_US");
  await page.getByText(/Delivery is unconfirmed/).waitFor();
  assert.equal(await page.getByLabel("Message input").inputValue(), "补充一条要求");
  await screenshot("uncertain-en");
  await foreground("zh_CN");
  await page.getByText(/无法确认消息是否已送达/).waitFor();
  assert.equal(await page.getByLabel("消息输入框").inputValue(), "补充一条要求");
  assert.equal(sockets, 1);
  assert.equal(sent.length, 4);
  assert.equal(checks, 0);
  if (enhanced) {
    // A terminal V2 read must trigger receipt reconciliation without a resend.
    active = false;
    content.push(["text_delta", "核对本轮完成"]);
  } else await page.getByLabel("核对送达记录", { exact: true }).click();
  await page.getByText("等待核对送达记录", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.getByLabel("消息输入框").inputValue(), "");
  assert.equal(checks, 1);
  assert.equal(await page.getByText(/无法确认消息是否已送达/).count(), 0);
  assert.equal(sent.length, 4);
  if (enhanced) assert.deepEqual(sent[3].turnModel, turnModel("high"));
  else assert.equal(sent[3].nativeConnectionId, "fixture-text");
  await page.getByRole("button", { name: "添加附件" }).click();
  const pursue = page.getByRole("button", { name: "追求目标", exact: true });
  if (enhanced) {
    await pursue.click();
    await page.getByLabel("消息输入框").fill("汇总本周笔记，完成条件是每章附有出处");
    await screenshot("goal-draft");
    assert.equal(sent.length, 4);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(
      await page.getByLabel("消息输入框").inputValue(),
      "汇总本周笔记，完成条件是每章附有出处",
    );
    await page.getByRole("button", { name: "添加附件" }).click();
    await pursue.click();
    await page.getByLabel("发送", { exact: true }).click();
    await page.waitForFunction(
      () => globalThis.document.querySelector('[aria-label="消息输入框"]').value === "",
    );
    assert.deepEqual(sent[4].goalInput, { action: "create", revision });
    // The receipt arrives first and the first read still sees an empty Goal.
    for (let i = 0; i < 50 && !blankRead; i++) await page.waitForTimeout(100);
    assert.equal(blankRead, true);
    assert.equal(await page.getByText("🎯 " + sent[4].text, { exact: true }).count(), 0);
    activeGoal = pendingGoal;
    pendingGoal = undefined;
    stateVersion++;
    await page.getByText("🎯 " + sent[4].text, { exact: true }).waitFor();
    await page.getByRole("button", { name: "添加附件" }).click();
    await page.getByRole("button", { name: "继续当前目标" }).waitFor();
    await page.getByRole("button", { name: "替换当前目标" }).scrollIntoViewIfNeeded();
    await screenshot("goal-options");
    await page.keyboard.press("Escape");
    await page.getByLabel("消息输入框").fill("仅补充背景");
    await page.getByLabel("发送", { exact: true }).click();
    await page.waitForFunction(
      () => globalThis.document.querySelector('[aria-label="消息输入框"]').value === "",
    );
    assert.equal(sent.length, 6);
    assert.equal(sent[5].goalInput, undefined);
    active = false;
    const tool = (id, status) => [
      status === "started" ? "tool_use_start" : "tool_result",
      "进度 " + id,
      { source: { runtime: "native", producer: "protocol", agentId: id } },
      { name: "Read", status, stepId: id.repeat(64) },
    ];
    const final = "笔记已整理，第二章缺少来源";
    content.push(
      tool("a", "started"),
      tool("b", "started"),
      tool("b", "failed"),
      tool("a", "succeeded"),
      ["assistant_message", final],
      ["turn_complete", final],
    );
    await page.getByText(final, { exact: true }).waitFor();
    await page.getByText("读取 2 次 · 失败 1 次").click();
    await page.getByText("b · Read · 失败").waitFor();
    await page.getByText("a · Read · 已完成").waitFor();
    assert.equal(await page.getByText(final, { exact: true }).count(), 1);
    await screenshot("steps");
    for (const [action, name, text, expectedRevision] of [
      ["continue", "继续当前目标", "继续核对第一章", 1],
      ["replace", "替换当前目标", "改为核对附录，完成时列出缺项", 2],
    ]) {
      const before = sent.length;
      await page.getByRole("button", { name: "添加附件" }).click();
      await page.getByRole("button", { name }).click();
      await page.getByLabel("消息输入框").fill(text);
      assert.equal(sent.length, before);
      await screenshot("goal-" + action);
      await page.getByLabel("发送", { exact: true }).click();
      await page.waitForFunction(
        () => globalThis.document.querySelector('[aria-label="消息输入框"]').value === "",
      );
      assert.equal(sent.length, before + 1);
      assert.deepEqual(sent.at(-1).goalInput, {
        action,
        revision,
        expectedGoalId: "goal-a",
        expectedRevision,
      });
      await page.getByText("🎯 " + activeGoal.objective, { exact: true }).waitFor();
    }
    assert.equal(activeGoal.goalId, "goal-b");
    // Reproduce the managed adapter's ambiguous final-save conflict on the phone.
    conflict = true;
    const before = sent.length;
    await page.getByRole("button", { name: "添加附件" }).click();
    await page.getByRole("button", { name: "替换当前目标" }).click();
    await page.getByLabel("消息输入框").fill("过期的替换");
    await page.getByLabel("发送", { exact: true }).click();
    await page.getByText("🎯 桌面刚改的目标", { exact: true }).waitFor();
    await page.getByLabel("核对送达记录", { exact: true }).click();
    await page.getByText("等待核对送达记录", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("消息输入框").inputValue(), "过期的替换");
    assert.equal(sent.length, before + 1);
    assert.ok(checks > 1);
    await screenshot("goal-conflict");
  } else assert.equal(await pursue.count(), 0);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: language changed without replacing the socket or draft, and the phone sent model, permission, and image choices and rendered streaming Markdown.",
  );
} finally {
  await browser.close();
}
