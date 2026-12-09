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
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8_000);
  const errors = [];
  const events = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const uploaded = [];
  const externalRequests = [];
  let stream;
  const fixtureImage = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    Buffer.alloc(300_000, 21),
  ]);
  await page.route("**/*", (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== url.origin) {
      externalRequests.push(target.origin);
      return route.abort();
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
  await page.routeWebSocket("**/ws", (ws) => {
    sockets++;
    const send = (frame) => ws.send(JSON.stringify(frame));
    stream = (seq, event) => send({ type: "session.stream", sessionId: "book", seq, event });
    ws.onMessage((data) => {
      const frame = JSON.parse(data);
      events.push(frame);
      const reply = (type, rest) =>
        send({ type, sessionId: frame.sessionId, requestId: frame.requestId, ...rest });
      switch (frame.type) {
        case "pair.complete":
          send({ type: "pair.ok", device: { id: "test-phone", name: "Phone" } });
          send({ type: "auth.ok", capabilities: { nativeModelSelection: 1, fileAttachments: 1 } });
          break;
        case "auth.device":
          send({ type: "auth.ok", capabilities: { nativeModelSelection: 1, fileAttachments: 1 } });
          break;
        case "session.list":
          reply("session.list.ok", {
            sessions: [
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
        case "permission.setMode":
          reply("permission.mode", { mode: frame.mode });
          break;
        case "session.history":
          reply("session.history.ok", { events: [] });
          break;
        case "runtime.models":
          reply("runtime.models.ok", {
            models: [],
            nativeCatalog: {
              sessionId: frame.sessionId,
              connections: [{ id: "fixture-text", label: "本地模型" }],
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
  await page.getByRole("button", { name: "下条消息的模型" }).click();
  await page.getByRole("radio", { name: "本地模型 · fixture-text" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "权限模式" }).click();
  await page.getByRole("radio", { name: "允许编辑" }).click();
  await page.getByRole("radio", { name: "跳过确认" }).click();
  await page.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByLabel("消息输入框").fill("把笔记按章节整理");
  assert.equal(await page.getByRole("button", { name: "界面语言" }).count(), 0);
  await page.getByRole("tab", { name: "设置" }).click();
  await page.getByRole("button", { name: "手机设置", exact: true }).click();
  await page.getByRole("button", { name: "界面语言" }).click();
  await page.getByRole("radio", { name: "English" }).click();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  assert.equal(await page.getByLabel("Message input").inputValue(), "把笔记按章节整理");
  await page.getByRole("button", { name: "Permission mode" }).click();
  await page.getByRole("radio", { name: "Allow edits" }).waitFor();
  await page.getByRole("button", { name: "Close" }).click();
  assert.equal(sockets, 1);
  await page.getByRole("tab", { name: "设置" }).click();
  await page.getByRole("button", { name: "手机设置", exact: true }).click();
  await page.getByRole("button", { name: "App language" }).click();
  await page.getByRole("radio", { name: "Follow system" }).click();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  await page.getByLabel("发送", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="消息输入框"]')?.value === "",
  );

  assert.equal(events.find((event) => event.type === "runtime.models")?.sessionId, "book");
  assert.deepEqual(
    events.filter((event) => event.type === "permission.setMode").map((event) => event.mode),
    ["acceptEdits"],
  );
  const sent = events.filter((event) => event.type === "chat.send");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, "book");
  assert.equal(sent[0].nativeConnectionId, "fixture-text");
  assert.equal(sent[0].permissionMode, "acceptEdits");
  assert.equal(await page.getByRole("button", { name: "选择文件" }).count(), 0);
  await page.getByRole("button", { name: "添加附件" }).click();
  const choosingFile = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择文件" }).click();
  const chooser = await choosingFile;
  await chooser.setFiles({ name: "fixture.png", mimeType: "image/png", buffer: fixtureImage });
  await page.getByText("fixture.png", { exact: true }).waitFor();
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText("Image upload failed (401)", { exact: false }).waitFor();
  await page.getByText("fixture.png", { exact: true }).waitFor();
  assert.equal(events.filter((event) => event.type === "chat.send").length, 1);

  await page.getByLabel("发送", { exact: true }).click();
  await page.getByLabel("移除 fixture.png").waitFor({ state: "hidden" });
  const imageOnly = events.filter((event) => event.type === "chat.send").at(-1);
  assert.equal(imageOnly.text, "");
  assert.equal(imageOnly.sessionId, "book");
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
  const filesOnly = events.filter((e) => e.type === "chat.send").at(-1);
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
      .evaluate((el) => getComputedStyle(el).userSelect),
    "text",
  );
  await page.getByRole("link", { name: "公开文档" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "不安全链接" }).count(), 0);
  stream(4, { type: "turn_complete", reason: "completed" });
  await page.getByRole("heading", { name: "正在整理 Markdown" }).waitFor();
  stream(5, { type: "stream_request_start", turnNumber: 2 });
  stream(6, { type: "thinking_delta", text: "先核对资料" });
  await page.getByText("先核对资料", { exact: true }).waitFor();
  stream(7, {
    type: "tool_use_start",
    toolCall: { id: "read-notes", toolName: "Read", args: { path: "notes" } },
  });
  stream(8, {
    type: "tool_result",
    result: { id: "read-notes", result: "路径不存在", isError: true },
  });
  stream(9, { type: "text_delta", text: "核对完毕。" });
  stream(10, { type: "turn_complete", reason: "completed" });
  await page.getByText("核对完毕。", { exact: true }).waitFor();
  assert.equal(await page.getByText("先核对资料", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Read", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "查看运行过程" }).click();
  await page.getByText("Read", { exact: true }).waitFor();
  await page.getByRole("button", { name: /工具 Read/ }).click();
  await page.getByText("路径不存在", { exact: true }).waitFor();
  await page.getByRole("button", { name: "查看思考过程" }).click();
  await page.getByText("先核对资料", { exact: true }).waitFor();
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: language changed without replacing the socket or draft, and the phone sent model, permission, and image choices and rendered streaming Markdown.",
  );
} finally {
  await browser.close();
}
