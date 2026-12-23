/* global window */
import { loadReaderDocument } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "esbuild";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { installWorkbenchReadFixture } from "./workbench-read-fixture.mjs";

export async function seedHistory(isolated, sessionId, title, objective, summary, {
  archived = true, settings,
} = {}) {
  const root = isolated.codeShellHome,
    cwd = join(root, "no-repo"),
    sessions = join(root, "sessions");
  await mkdir(cwd, { recursive: true });
  const manager = new SessionManager(sessions);
  const { state } = manager.create(cwd, "fixture", "fixture", sessionId, null, "desktop");
  const directory = new SessionV2Directory(join(root, "session-v2"), sessions, cwd);
  try {
    assert.ok(
      directory.register({
        projectId: unassignedSessionProject,
        sessionId,
        settings,
        createdAt: state.startedAt,
      }),
    );
    for (let i = 1; i <= 12; i++) {
      const runId = "history-" + i;
      manager.startSessionRun(state, runId);
      const journal = new SessionOutputJournal(sessions, sessionId, runId);
      const text = i === 12 ? summary : "Result " + i;
      journal.append({
        type: "session_user_message",
        sessionId,
        runId,
        clientMessageId: runId,
        text: i === 12 ? objective : "Question " + i,
      });
      if (i === 12) {
        journal.append({
          type: "tool_use_start",
          runId,
          toolCall: { id: "sample", toolName: "Inspect", args: {} },
        });
        journal.append({
          type: "tool_result",
          runId,
          result: { id: "sample", toolName: "Inspect", result: "Synthetic tool result" },
        });
      }
      journal.append({ type: "text_delta", runId, text });
      journal.append({ type: "turn_complete", runId, reason: "completed", text });
    }
    manager.updateSessionState(sessionId, { title, status: "completed" });
    if (archived) {
      assert.ok(directory.archiveRegistered(sessionId, true));
      assert.ok(directory.archiveState(sessionId).archivedAt);
    }
  } finally {
    directory.close();
  }
}

export async function recordRequests(app, win) {
  await app.evaluate(installWorkbenchReadFixture);
  await app.evaluate(({ ipcMain }) => {
    const calls = (globalThis.historyRequests = []);
    for (const method of [
      ...[
        "projects/list",
        "sessions/list",
        "sessions/open",
        "sessions/subscribeDirectory",
        "sessions/unsubscribeDirectory",
        "sessions/changes",
        "sessions/updateMeta",
        "turns/list",
        "items/list",
        "items/read",
        "sessions/submitInput",
      ].map((m) => "session-v2/" + m),
    ]) {
      globalThis.__workbenchFixtureReads.set(method, (p, forward) => {
        calls.push({
          method,
          limit: p.limit,
          includeArchived: p.includeArchived,
          customTitle: p.customTitle,
          sessionId: p.sessionId,
          view: p.initialTurnsPage?.itemsView,
        });
        forward();
      });
    }
    for (const name of [
      "transcript",
      "transcriptPage",
      "outputJournal",
      "rawEvents",
      "rename",
      "titles",
    ]) {
      const channel = "sessions:" + name;
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => {
        calls.push({ method: channel });
        throw Error("Unexpected history IPC");
      });
    }
  });
  await win.reload();
  await win.waitForLoadState();
}

export async function exercise(app, page, directory, name, title, objective) {
  await mkdir(directory, { recursive: true });
  const shot = (key) => page.screenshot({ path: join(directory, name + "-" + key + ".png") });
  const list = page.locator("[data-sessions-page]");
  const button = (scope, text) => scope.getByRole("button", { name: text, exact: true });
  const heading = (text) => list.getByRole("heading", { name: text, exact: true });
  try {
    await heading(title).waitFor();
    assert.equal(await list.getByRole("listitem").count(), 1);
    await shot("list");
    for (const text of ["合成记录新标题", ""]) {
      await button(list, "重命名").click();
      const editor = list.getByRole("textbox", { name: "会话标题" });
      await editor.fill(text);
      await editor.press("Enter");
      await heading(text || title).waitFor();
      await shot(text ? "renamed" : "cleared");
    }
    await button(list, "查看记录").click();
    await page.getByText("只读历史记录", { exact: true }).waitFor();
    await page.getByText(objective, { exact: true }).waitFor();
    await shot("detail");
    const feed = page.locator("[data-session-feed]");
    assert.equal(await feed.locator("[data-turn-id]").count(), 10);
    await feed.locator("[data-process]").click();
    await feed.locator('[data-disclosure="toolCall"]').click();
    const result = feed.getByText("Synthetic tool result", { exact: true });
    await result.waitFor();
    // Wait for keyboard scrolling to finish before capturing the content.
    async function reveal(edge, target) {
      await feed.press(edge);
      await page.waitForFunction(
        (node) => {
          const viewport = node.closest("[data-session-feed]").getBoundingClientRect();
          const box = node.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        },
        await target.elementHandle(),
      );
    }
    await reveal("End", result);
    await shot("expanded");
    await button(feed, "更早的消息").click();
    const early = feed.getByText("Result 1", { exact: true });
    await early.waitFor();
    await reveal("Home", early);
    assert.equal(await feed.locator("[data-turn-id]").count(), 12);
    await shot("older");
    await button(page.getByRole("region", { name: "查看记录", exact: true }), "刷新").click();
    await page.locator('[data-session-feed][aria-busy="false"]').waitFor();
    await early.waitFor();
    await reveal("Home", early);
    await shot("refreshed");
    await button(page, "返回会话历史").click();
    await heading(title).waitFor();
    assert.ok(
      await list
        .getByRole("searchbox")
        .evaluate((node) => node === node.ownerDocument.activeElement),
    );
    const calls = await app.evaluate(() => globalThis.historyRequests);
    assert.deepEqual(
      calls.filter((c) => c.method.endsWith("/updateMeta")).map((c) => c.customTitle),
      ["合成记录新标题", null],
    );
    for (const method of [
      "projects/list",
      "sessions/list",
      "sessions/subscribeDirectory",
      "sessions/open",
      "turns/list",
      "sessions/changes",
    ]) {
      assert.ok(
        calls.some((c) => c.method === "session-v2/" + method),
        method,
      );
    }
    assert.ok(
      calls.every(
        (c) =>
          c.method.startsWith("session-v2/") &&
          !c.method.endsWith("/resolve") &&
          !c.method.endsWith("/submitInput"),
      ),
    );
    assert.ok(
      calls.some((c) => c.method.endsWith("/sessions/list") && c.limit === 64 && c.includeArchived),
    );
    console.log(
      "PASS",
      name,
      "PageRegistry, archived unassigned work, Host title, 12 turns, refresh, return",
    );
  } catch (error) {
    await shot("failure");
    throw error;
  } finally {
    const calls = await app.evaluate(() => globalThis.historyRequests);
    await writeFile(join(directory, name + "-requests.json"), JSON.stringify(calls, null, 2));
  }
}

// Relay a fresh document with the production sandbox preload to a
// standalone Chromium page. The only exposed native capability is Session v3.
export async function chromiumHistory(app, win, executablePath, ...args) {
  await loadReaderDocument(win);
  const desktop = join(import.meta.dirname, "..");
  const bundle = await build({
    stdin: {
      resolveDir: join(desktop, "src/renderer"),
      loader: "tsx",
      contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {PAGE_REGISTRY} from "./pages/PageRegistry";
    import {I18nProvider} from "./i18n/I18nProvider";
    window.codeshell={sessionV3:{listen(receive){
      window.notice=receive;
      window.start().then(frameGeneration=>receive({type:"ready",frameGeneration,request:window.rpc,retireSession:window.retire}));
      return ()=>{};
    }}};
    createRoot(document.getElementById("root")).render(<I18nProvider><React.Suspense>{PAGE_REGISTRY.get("sessions").render({activeProjectPath:null})}</React.Suspense></I18nProvider>);`,
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    outdir: args[0],
    loader: { ".wav": "empty", ".png": "empty", ".css": "empty" },
    tsconfig: join(desktop, "tsconfig.json"),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch({
    executablePath,
    args: ["--use-mock-keychain", "--password-store=basic"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    const errors = [];
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    await page.route("**/*", (r) =>
      r.request().url() === "https://history.invalid/"
        ? r.fulfill({
            contentType: "text/html",
            body: '<div id="root" style="height:100vh"></div>',
          })
        : r.abort(),
    );
    await page.goto("https://history.invalid/");
    await win.exposeFunction("forwardNotice", (event) =>
      page.evaluate((e) => window.notice(e), event),
    );
    await app.evaluate(() => {
      globalThis.historyRequests.length = 0;
    });
    await page.exposeFunction("start", () =>
      win.evaluate(
        () =>
          new Promise((resolve, reject) => {
            window.stopRelay = window.codeshell.sessionV3.listen((e) => {
              if (e.type === "ready") {
                window.relay = e;
                resolve(e.frameGeneration);
              } else if (e.type === "notice") void window.forwardNotice(e);
              else reject(Error(e.type));
            });
          }),
      ),
    );
    await page.exposeFunction("rpc", (method, params) =>
      win.evaluate(([m, p]) => window.relay.request(m, p), [method, params]),
    );
    await page.exposeFunction("retire", (id) =>
      win.evaluate((id) => window.relay.retireSession(id), id),
    );
    const assets = join(desktop, "out/renderer/assets");
    for (const file of await readdir(assets))
      if (file.startsWith("main-") && file.endsWith(".css"))
        await page.addStyleTag({ path: join(assets, file) });
    await page.addScriptTag({
      type: "module",
      content: bundle.outputFiles.find((f) => f.path.endsWith(".js")).text,
    });
    await exercise(app, page, ...args);
    assert.deepEqual(errors, []);
  } finally {
    await win.evaluate(() => window.stopRelay?.());
    await browser.close();
  }
}
