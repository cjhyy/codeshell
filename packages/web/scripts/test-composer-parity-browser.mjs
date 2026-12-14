/**
 * Desktop-parity composer and question-card input against an owned loopback
 * mock Host: IME Enter guard, pasted and dropped attachments, Enter answers a
 * question, and phone-width inputs stay at 16px so iOS does not zoom.
 * Set CODESHELL_PARITY_SCREENSHOT_DIR to also capture desktop/phone screenshots.
 */
/* global window, document, DataTransfer, File, ClipboardEvent, DragEvent, KeyboardEvent, Event, getComputedStyle */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(path.join(repo, "packages/desktop/package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
const { WebSocketServer, WebSocket } = require("ws");
const output = await mkdtemp(path.join(tmpdir(), "codeshell-web-composer-parity-"));
const bundle = await build({
  stdin: {
    contents: `
import React from 'react';import{createRoot}from'react-dom/client';
import{Workbench}from'./Workbench';import{useHubController}from'./useHubController';
import{ProtocolClient}from'./protocol';
window.hubRunStatusClient=typeof ProtocolClient.prototype.sessionRunStatus==='function';
function Fixture(){const controller=useHubController({hub:true});return <Workbench controller={controller}/>}
createRoot(document.getElementById('root')).render(<Fixture/>);`,
    resolveDir: path.join(repo, "packages/web/app"),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  outdir: output,
  platform: "browser",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
});
const scripts = bundle.outputFiles.find((file) => file.path.endsWith(".js")).text;
const styles = bundle.outputFiles
  .filter((file) => file.path.endsWith(".css"))
  .map((file) => file.text)
  .join("\n");

const hubHost = "fixture-hub-host",
  hubProject = "fixture-hub-project",
  hubSubmit = "session-v2/sessions/submitInput";
const session = {
  cwd: "/owned",
  sessionId: "first",
  title: "Owned first",
  startedAt: 1,
  lastActiveAt: 1,
  model: "owned-model",
  status: "completed",
  turnCount: 1,
  running: false,
  archivedAt: null,
  customTitle: "",
};
const reply = [
  "Saved first",
  "",
  "| 文件 | 状态 |",
  "| --- | --- |",
  "| `app.css` | 已修改 |",
  "",
  "```ts",
  "export const ready = true;",
  "```",
].join("\n");
const approvals = [
  {
    requestId: "owned-question",
    sessionId: "first",
    request: { toolName: "__ask_user__", args: {}, description: "Owned question" },
  },
];
const calls = [];
// Either input route counts as sending; the Hub must use only session-v2 submission.
const sends = (method) => method === hubSubmit || method === "agent/run";
const blocked = [];
const errors = [];
// Hub run state: serve/sessionStatus notifications and serve/sessionRunStatus
// snapshots share one revision (packages/server/src/serve/headless-server.ts).
const running = new Set();
const runStatusCalls = [];
const runStatusId = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
let runStatusRevision = 0;
let uploaded = 0;
let finishCompact;
const send = (socket, id, result, error) => {
  if (socket.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }));
};
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://owned.invalid");
  const json = (data, status = 200) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(data));
  };
  if (url.pathname === "/") {
    response.writeHead(200, { "Content-Type": "text/html" });
    return response.end(
      `<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${styles}</style><div id="root"></div><script>${scripts}</script></html>`,
    );
  }
  if (url.pathname === "/api/v1/files/mentions") {
    if (url.searchParams.get("workspace") !== "/owned") return json({}, 403);
    const term = url.searchParams.get("q");
    if (term === "lag")
      return setTimeout(() => json({ files: [{ path: "stale.txt", kind: "file" }] }), 300);
    const files =
      term === "diagram" || term === "docs/"
        ? [{ path: "docs/Diagram review.md", kind: "file" }]
        : [];
    return json({ files, truncated: false });
  }
  if (url.pathname === "/api/v1/environment") return json({}, 404);
  if (url.pathname === "/api/v1/configuration")
    return json({
      workspace: { path: "/owned", settingsScope: "local", skillDirectories: [] },
      defaults: {},
      connections: [],
      catalog: [],
      skills: [
        { name: "notes", description: "Owned notes", source: "project", enabled: true },
        { name: "notes:review", description: "Owned review", source: "plugin", enabled: true },
        { name: "notes:disabled", description: "Disabled", source: "user", enabled: false },
      ],
      mcpServers: [],
      restartRequired: false,
    });
  if (url.pathname === "/api/v1/sessions") return json({ sessions: [session], nextCursor: null });
  if (url.pathname.startsWith("/api/v1/uploads/") && request.method === "PUT") {
    request.resume();
    return json({
      id: `owned-upload-${++uploaded}`,
      name: decodeURIComponent(request.headers["x-file-name"]),
      size: 5,
      mimeType: "text/plain",
      path: "/owned/upload.txt",
    });
  }
  blocked.push(`${request.method} ${request.url}`);
  json({ error: "Unhandled owned request" }, 404);
});
const sockets = new WebSocketServer({ server, path: "/ws" });
sockets.on("connection", (socket) => {
  socket.on("message", (raw) => {
    const request = JSON.parse(String(raw));
    calls.push(request);
    const { id, method, params } = request;
    if (method === "agent/query" && params.type === "compact") {
      finishCompact = () =>
        send(socket, id, { type: "compact", data: { before: 400, after: 180 } });
      return;
    }
    if (method === "agent/query" && params.type === "sessions")
      return send(socket, id, { type: "sessions", data: [session] });
    if (method === "agent/query" && params.type === "session_detail")
      return send(socket, id, {
        type: "session_detail",
        data: {
          state: {},
          transcript: [
            { message: { role: "user", content: "Owned earlier draft" } },
            { message: { role: "assistant", content: reply } },
            { message: { role: "user", content: "Owned later draft" } },
          ],
          running: false,
        },
      });
    if (method === "agent/query" && params.type === "output_journal")
      return send(socket, id, undefined, {
        code: -32602,
        message: "Unknown query type: output_journal",
      });
    if (method === "serve/approval.snapshot") return send(socket, id, { approvals, leases: [] });
    if (method === "agent/approve") {
      approvals.length = 0;
      return send(socket, id, {});
    }
    // The Hub's ordinary input (packages/server/src/serve/hub-session-input.ts):
    // a session-v2 handshake, then submission of the existing Session's input.
    if (method === "initialize") {
      if (params.sessionVersions?.includes(2) && params.inputReceipts && params.ordinaryInput)
        return send(socket, id, {
          sessionVersion: 2,
          hostId: hubHost,
          capabilities: {
            methods: ["session-v2/projects/list"],
            maxPageFrames: 64,
            inputReceipts: true,
            ordinaryInput: true,
          },
        });
      return send(socket, id, undefined, { code: -32602, message: "Invalid Hub session request" });
    }
    if (
      method === "session-v2/resolve" &&
      params.hostId === hubHost &&
      params.sessionId === session.sessionId
    )
      return send(socket, id, { kind: "v2", projectId: hubProject });
    if (
      method === hubSubmit &&
      params.hostId === hubHost &&
      params.projectId === hubProject &&
      params.sessionId === session.sessionId &&
      params.channel === "native"
    ) {
      // Held: the test only checks admission. The Hub reports the run started.
      running.add(params.sessionId);
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "serve/sessionStatus",
          params: { sessionId: params.sessionId, running: true, revision: ++runStatusRevision },
        }),
      );
      return;
    }
    if (method === "serve/sessionRunStatus") {
      const ids = params?.sessionIds;
      if (
        Array.isArray(ids) &&
        ids.length >= 1 &&
        ids.length <= 64 &&
        ids.every((value) => typeof value === "string" && runStatusId.test(value))
      ) {
        const sessions = [...new Set(ids)].map((sessionId) => ({
          sessionId,
          running: running.has(sessionId),
        }));
        runStatusCalls.push({ sessionIds: [...ids], sessions });
        return send(socket, id, { revision: runStatusRevision, sessions });
      }
      blocked.push(`WS ${method} ${JSON.stringify(params)}`);
      return send(socket, id, undefined, {
        code: -32602,
        message: "sessionIds must list 1-64 session ids",
      });
    }
    blocked.push(`WS ${method}`);
    send(socket, id, undefined, { code: -32601, message: "Unhandled owned method" });
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
});
const until = async (predicate, message) => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const shots = process.env.CODESHELL_PARITY_SCREENSHOT_DIR;
const reports = [];
try {
  if (shots) await mkdir(shots, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    blocked.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/?session=first`);
  await page.getByText("Saved first", { exact: true }).waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, "desktop-1280.png") });

  // Question card: Shift+Enter keeps typing, Enter answers.
  for (const client of sockets.clients)
    if (client.readyState === WebSocket.OPEN)
      client.send(
        JSON.stringify({ jsonrpc: "2.0", method: "agent/approvalRequest", params: approvals[0] }),
      );
  const answer = page.getByRole("textbox", { name: "自定义回答", exact: true });
  await answer.fill("Owned answer");
  await answer.press("Shift+Enter");
  assert.equal(calls.filter((call) => call.method === "agent/approve").length, 0);
  await answer.press("Enter");
  await until(
    () => calls.some((call) => call.method === "agent/approve"),
    "Enter must answer the question",
  );
  const decision = calls.find((call) => call.method === "agent/approve").params.decision;
  assert.equal(decision.approved, true);
  assert.match(decision.answer, /^Owned answer/);
  await page.getByText("Owned question", { exact: true }).waitFor({ state: "detached" });
  reports.push("enter-answers-question");

  const input = page.getByRole("textbox", { name: "任务内容", exact: true });
  await input.fill("/com");
  const slash = page.getByRole("listbox", { name: "斜杠命令" });
  await slash.getByRole("option", { name: "/compact 压缩当前会话上下文" }).waitFor();
  await input.press("Tab");
  assert.equal(await input.inputValue(), "/compact");
  assert.equal(finishCompact, undefined);
  await input.press("Enter");
  await until(() => !!finishCompact, "compact request");
  const request = calls.filter((call) => call.params?.type === "compact");
  assert.equal(request.length, 1);
  assert.deepEqual(request[0].params, { type: "compact", sessionId: "first" });
  await input.fill("new draft while compacting");
  await input.press("Enter");
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  const changeLanguage = (language) =>
    page.evaluate((value) => {
      window.localStorage.setItem("codeshell.uiLanguage", value);
      window.dispatchEvent(new Event("codeshell:language-changed"));
    }, language);
  await changeLanguage("en");
  assert.equal(
    await page.getByRole("textbox", { name: "Task input", exact: true }).inputValue(),
    "new draft while compacting",
  );
  await page.getByText("Compacting conversation…", { exact: true }).waitFor();
  finishCompact();
  await page
    .getByText("Conversation compacted from an estimated 400 to 180 tokens.", { exact: true })
    .waitFor();
  await changeLanguage("zh");
  await page
    .getByText("会话已压缩，估算上下文从 400 减至 180 个 token。", { exact: true })
    .waitFor();
  assert.equal(await input.inputValue(), "new draft while compacting");
  await input.fill("/compact extra");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page
    .getByText("请单独输入 /compact，并保留附件供下一条消息使用。", { exact: true })
    .waitFor();
  assert.equal(await input.inputValue(), "/compact extra");
  assert.equal(calls.filter((call) => call.params?.type === "compact").length, 1);
  await input.fill("");
  reports.push("slash-compacts-selected-session-and-preserves-new-draft");
  reports.push("language-change-updates-pending-and-completed-compaction-without-losing-draft");
  const code = page.locator(".message-code-block pre code");
  await code.locator(".hljs-keyword").first().waitFor();
  assert.equal(await code.textContent(), "export const ready = true;\n");
  reports.push("settled-code-highlighting-preserves-source");

  await input.press("ArrowUp");
  assert.equal(await input.inputValue(), "Owned later draft");
  await input.press("ArrowUp");
  assert.equal(await input.inputValue(), "Owned earlier draft");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  assert.equal(await input.inputValue(), "");
  await input.fill("unsent");
  await input.press("ArrowUp");
  assert.equal(await input.inputValue(), "unsent");
  await input.fill("");
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  reports.push("user-input-history-and-editable-draft");
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await input.fill("Owned draft survives palette");
  await input.press(mod + "+k");
  const menu = page.getByRole("dialog", { name: "命令面板", exact: true });
  const commandInput = menu.getByRole("combobox");
  await commandInput.fill("搜索对话");
  await commandInput.press("Enter");
  const search = page.getByRole("dialog", { name: "搜索对话", exact: true });
  await search.getByRole("combobox").fill("Owned first");
  await search.getByRole("option", { name: "Owned first" }).waitFor();
  await search.getByRole("combobox").press("Escape");
  assert.equal(await input.inputValue(), "Owned draft survives palette");
  await input.press(mod + "+p");
  await search.getByRole("combobox").press("Escape");
  await page.getByRole("button", { name: "命令面板", exact: true }).click();
  await menu.getByRole("combobox").press("Escape");
  await input.fill("");
  const rail = page.locator("#workbench-sidebar");
  assert(await rail.isVisible());
  await input.press(mod + "+b");
  assert(await rail.isVisible());
  await page.getByRole("button", { name: "命令面板", exact: true }).focus();
  await page.keyboard.press(mod + "+b");
  await rail.waitFor({ state: "hidden" });
  await page.keyboard.press(mod + "+b");
  await rail.waitFor();
  await input.press(mod + "+1");
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  reports.push("command-and-session-shortcuts-retain-draft");
  await input.fill("Owned draft survives settings");
  await input.press(mod + "+k");
  await commandInput.fill("外观");
  await commandInput.press("Enter");
  const appearance = page.getByRole("region", { name: "外观", exact: true });
  await appearance.getByRole("button", { name: "深色" }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await appearance.getByRole("button", { name: "跟随系统" }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined);
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  assert.equal(await input.inputValue(), "Owned draft survives settings");
  await input.press(mod + "+k");
  await commandInput.fill("键盘快捷键");
  await commandInput.press("Enter");
  const shortcuts = page.getByRole("region", { name: "键盘快捷键", exact: true });
  await shortcuts.getByText("⌘ / Ctrl + K", { exact: true }).waitFor();
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  assert.equal(await input.inputValue(), "Owned draft survives settings");
  await input.fill("");
  reports.push("appearance-and-shortcut-settings-return-to-draft");
  const mentions = page.getByRole("listbox", { name: "提及技能或项目文件" });
  await input.fill("contact user@notes");
  assert.equal(await mentions.count(), 0);
  await input.fill("Start @no tail");
  await input.evaluate((node) => {
    node.setSelectionRange(9, 9);
  });
  await input.press("ArrowLeft");
  await input.press("ArrowRight");
  await mentions.waitFor();
  assert.equal(await mentions.getByRole("option").count(), 2);
  await input.press("ArrowDown");
  await input.press("Enter");
  assert.equal(await input.inputValue(), "Start @notes:review  tail");
  assert.equal(await input.evaluate((node) => node.selectionStart), "Start @notes:review ".length);
  await input.fill("@not");
  await mentions.waitFor();
  await input.press("Escape");
  assert.equal(await mentions.count(), 0);
  assert.equal(await input.inputValue(), "@not");
  await input.fill(" @no");
  await mentions.getByRole("option", { name: "@notes Owned notes", exact: true }).click();
  assert.equal(await input.inputValue(), " @notes ");
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  await input.fill("");
  reports.push("scoped-enabled-skill-mentions-respect-caret-and-send");
  const slow = page.waitForRequest((req) => new URL(req.url()).searchParams.get("q") === "lag");
  await input.fill("@lag");
  await slow;
  await input.press("Escape");
  await input.fill("clarified draft");
  await input.waitFor({ state: "visible" });
  await input.fill("查看 @diagram");
  const file = mentions.getByRole("option", { name: "@docs/Diagram review.md 文件", exact: true });
  await file.waitFor();
  await input.press("Tab");
  assert.equal(await input.inputValue(), "查看 @docs/Diagram review.md ");
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  await input.fill("@docs/");
  await file.click();
  assert.equal(await input.inputValue(), "@docs/Diagram review.md ");
  reports.push("project-files-use-scoped-search-and-preserve-path-with-spaces");
  // Pasted files become attachments; pasted text stays text.
  await input.evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File(["owned"], "pasted.txt", { type: "text/plain" }));
    node.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await page.getByRole("button", { name: "移除 pasted.txt", exact: true }).waitFor();
  reports.push("paste-file-attaches");

  // Dropped files over the conversation also use the composer attachment path.
  const composer = page.locator("footer.composer");
  const dragging = () => composer.evaluate((node) => node.classList.contains("composer-dragging"));
  const messages = page.locator(".chat .messages");
  await messages.evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File(["owned"], "dropped.txt", { type: "text/plain" }));
    window.__ownedDrop = data;
    node.dispatchEvent(
      new DragEvent("dragenter", { dataTransfer: data, bubbles: true, cancelable: true }),
    );
  });
  assert.equal(await dragging(), true);
  await messages.evaluate((node) =>
    node.dispatchEvent(
      new DragEvent("drop", { dataTransfer: window.__ownedDrop, bubbles: true, cancelable: true }),
    ),
  );
  await page.getByRole("button", { name: "移除 dropped.txt", exact: true }).waitFor();
  assert.equal(await dragging(), false);
  reports.push("drop-file-attaches");

  // An IME confirmation (Safari: keyCode 229, isComposing false) must not send.
  await input.fill("中文输入 @docs/Diagram review.md @no");
  await mentions.waitFor();
  await input.evaluate((node) => {
    const init = { key: "Enter", keyCode: 229, bubbles: true, cancelable: true };
    node.dispatchEvent(new KeyboardEvent("keydown", init));
  });
  await page.waitForTimeout(100);
  assert.equal(calls.filter((call) => sends(call.method)).length, 0);
  assert.equal(await input.inputValue(), "中文输入 @docs/Diagram review.md @no");
  await input.press("Tab");
  assert.equal(await input.inputValue(), "中文输入 @docs/Diagram review.md @notes ");
  await input.press("Enter");
  await until(
    () => calls.some((call) => call.method === hubSubmit),
    "a plain Enter must still send",
  );
  assert.equal(calls.filter((call) => sends(call.method)).length, 1);
  const run = calls.find((call) => call.method === hubSubmit).params.input;
  assert.equal(run.task, "中文输入 @docs/Diagram review.md @notes");
  assert.equal(run.uploadIds.length, 2);
  reports.push("ime-enter-guard-and-send-with-attachments");

  // Phone width: no focused field may be under 16px (iOS auto-zoom).
  await page.setViewportSize({ width: 390, height: 844 });
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("input, textarea, select")]
      .filter((node) => !["checkbox", "radio", "file", "hidden"].includes(node.type))
      .filter((node) => node.getClientRects().length > 0)
      .map((node) => [node.getAttribute("aria-label") || node.name, getComputedStyle(node)])
      .map(([name, style]) => [name, style.fontSize])
      .filter(([, size]) => parseFloat(size) < 16),
  );
  assert.deepEqual(small, [], "phone inputs must be at least 16px");
  if (shots) await page.screenshot({ path: path.join(shots, "phone-390.png") });
  reports.push("phone-inputs-16px");

  assert.deepEqual(errors, []);
  // A run-status reading Web asks only about the Session it shows and sees
  // the held submission as running; an older Web build never asks.
  if (await page.evaluate(() => globalThis.hubRunStatusClient)) {
    assert.ok(runStatusCalls.length > 0, "the selected Session's run state is read from the Hub");
    for (const call of runStatusCalls)
      assert.deepEqual(call.sessionIds, [session.sessionId], JSON.stringify(call));
  } else assert.deepEqual(runStatusCalls, []);
  assert.equal(calls.filter((call) => sends(call.method)).length, 1);
  assert.deepEqual(blocked, []);
  console.log(JSON.stringify({ ok: true, reports }));
} finally {
  await browser.close();
  sockets.close();
  server.close();
}
