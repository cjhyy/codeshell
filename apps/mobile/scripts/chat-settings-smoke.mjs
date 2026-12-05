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
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(8_000);
  const errors = [];
  const events = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const uploaded = [];
  const fixtureImage = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    Buffer.alloc(300_000, 21),
  ]);
  await page.route("**/*", (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== url.origin) return route.abort();
    if (target.pathname.startsWith("/api/mobile/uploads/") && request.method() === "PUT") {
      const id = target.pathname.split("/").at(-1);
      uploaded.push({ id, bytes: request.postDataBuffer() });
      return route.fulfill({ status: id === "image-ticket-1" ? 401 : 201 });
    }
    return route.continue();
  });
  let tickets = 0;
  await page.routeWebSocket("**/ws", (ws) => {
    const send = (frame) => ws.send(JSON.stringify(frame));
    ws.onMessage((data) => {
      const frame = JSON.parse(data);
      events.push(frame);
      const reply = (type, rest) =>
        send({ type, sessionId: frame.sessionId, requestId: frame.requestId, ...rest });
      switch (frame.type) {
        case "pair.complete":
          send({ type: "pair.ok", device: { id: "test-phone", name: "Phone" } });
          send({ type: "auth.ok", capabilities: { nativeModelSelection: 1 } });
          break;
        case "auth.device":
          send({ type: "auth.ok", capabilities: { nativeModelSelection: 1 } });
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

  await page.goto(url.href);
  await page.getByLabel("配对链接").fill(url.origin + "/mobile?pairing=" + "A".repeat(43));
  await page.getByText("连接", { exact: true }).click();
  await page.getByText("读书笔记", { exact: true }).click();
  await page.getByRole("button", { name: "模型和权限" }).click();
  await page.getByRole("radio", { name: "本地模型 · fixture-text" }).click();
  await page.getByRole("radio", { name: "允许编辑" }).click();
  await page.getByRole("radio", { name: "跳过确认" }).click();
  await page.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByLabel("消息输入框").fill("把笔记按章节整理");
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
  const choosingFile = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择图片文件" }).click();
  const chooser = await choosingFile;
  await chooser.setFiles({ name: "fixture.png", mimeType: "image/png", buffer: fixtureImage });
  await page.getByText("fixture.png", { exact: true }).waitFor();
  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText("Image upload failed (401)", { exact: false }).waitFor();
  await page.getByText("fixture.png", { exact: true }).waitFor();
  assert.equal(events.filter((event) => event.type === "chat.send").length, 1);

  await page.getByLabel("发送", { exact: true }).click();
  await page.getByText("fixture.png", { exact: true }).waitFor({ state: "hidden" });
  const imageOnly = events.filter((event) => event.type === "chat.send").at(-1);
  assert.equal(imageOnly.text, "");
  assert.equal(imageOnly.sessionId, "book");
  assert.equal(imageOnly.attachments[0].uploadId, "image-ticket-2");
  assert.deepEqual(uploaded, [
    { id: "image-ticket-1", bytes: fixtureImage },
    { id: "image-ticket-2", bytes: fixtureImage },
  ]);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: phone sent model and permissions, cancelled bypass, and retried an expired image upload.",
  );
} finally {
  await browser.close();
}
