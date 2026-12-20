/*
 * Task center renderer/bridge acceptance in real Electron. Synthetic IPC sources
 * run under an isolated profile; no model, real task, or user data is changed.
 */
/* global document, localStorage, window */
import { installWorkbenchReadFixture } from "./workbench-read-fixture.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  captureRendererErrors,
  findCodeShellWindow,
  launchCodeShellElectron,
  seedViewOnlyWorkbench,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isolated = await makeIsolatedElectronHome("codeshell-task-inbox-e2e-");
let app;
let win;
try {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({ autoUpdates: false }),
  );
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  app = await launchCodeShellElectron({
    appDir,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
  });
  win = await findCodeShellWindow(app);
  const errors = captureRendererErrors(win);
  await win.setViewportSize({ width: 1280, height: 820 });
  // This synthetic fixture exercises the Main read fallback. The real sources
  // suite covers the negotiated utility process and persistent data.
  // With v3 the directory needs a live port even when task reads fall back to Main.
  await win.locator('[data-sidebar-action="toggle"]').waitFor();
  await app.evaluate(installWorkbenchReadFixture, ["tasks/list", "tasks/get"]);
  await app.evaluate(({ ipcMain }) => {
    const now = Date.now();
    const make = (id, status, patch = {}) => ({
      schemaVersion: 1,
      taskKey: `session:${id}`,
      source: "session",
      sourceId: id,
      parentSessionId: "fixture-background-parent",
      title: `任务 ${id}`,
      status,
      createdAt: now - 1000,
      updatedAt: now,
      sourceRevision: "r1",
      artifacts: [],
      capabilities: ["open"],
      ...patch,
    });
    const fixture = (globalThis.__taskInboxFixture = {
      version: 1,
      actions: [],
      intents: [],
      listCalls: 0,
      headTransfers: [],
      records: [
        make("waiting", "waiting", {
          capabilities: ["pause", "cancel", "retry"],
          workspacePath: "/workspace/one",
          summary: "等待审批后继续",
        }),
        make("running", "running", {
          source: "background-job",
          workspacePath: "/workspace/two",
          capabilities: ["cancel"],
        }),
        make("failure", "failed", { error: "来源错误示例", stale: true, capabilities: ["pause"] }),
        make("interrupted", "interrupted", { capabilities: ["open"] }),
        make("history", "done", {
          source: "legacy-run",
          sourceId: "run-fixture",
          capabilities: ["open"],
          summary: "历史运行结果",
        }),
        ...Array.from({ length: 2046 }, (_, index) =>
          make(`archive-${index}`, "done", { capabilities: [] }),
        ),
      ],
    });
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace("taskInbox:list", (_event, query = {}) => {
      fixture.listCalls += 1;
      const offset = Number(query.cursor ?? 0);
      const matches = fixture.records.filter(
        (row) =>
          query.visibility === "all" || Boolean(row.hidden) === (query.visibility === "hidden"),
      );
      if (query.groupHead) {
        // Same contract as Main's pages (src/shared/task-inbox-groups.ts):
        // each group's head plus background-work counts and projects.
        const group = (status) =>
          ["waiting", "paused"].includes(status)
            ? "waiting"
            : ["queued", "running"].includes(status)
              ? "running"
              : status === "failed"
                ? "failed"
                : status === "interrupted"
                  ? "interrupted"
                  : "done";
        const background = (row) =>
          ["mimi-delegation", "subagent", "background-shell", "background-job"].includes(
            row.source,
          ) ||
          row.capabilities.includes("verify") ||
          (row.source === "session" && !!(row.automationId || row.parentSessionId));
        const groupCounts = { waiting: 0, running: 0, failed: 0, interrupted: 0, done: 0 };
        const projects = new Set();
        const records = [];
        for (const row of matches) {
          if (!background(row)) continue;
          const project = row.projectId ?? row.workspacePath ?? "";
          if (project) projects.add(project);
          if (groupCounts[group(row.status)]++ < query.groupHead) records.push(row);
        }
        fixture.headTransfers.push({ requested: query.groupHead, rows: records.length });
        return {
          version: fixture.version,
          records,
          errors: [{ source: "automation", message: "synthetic partial outage" }],
          groupCounts,
          projects: [...projects].sort(),
        };
      }
      const records = matches.slice(offset, offset + 200);
      return {
        version: fixture.version,
        records,
        errors: [{ source: "automation", message: "synthetic partial outage" }],
        ...(offset + 200 < matches.length ? { nextCursor: String(offset + 200) } : {}),
      };
    });
    replace("taskInbox:intent", (_event, input) => {
      fixture.intents.push(input);
      if (input.type === "clear") {
        const count = fixture.records.length;
        fixture.records = fixture.records.filter(
          (row) =>
            !["done", "failed", "cancelled"].includes(row.status) ||
            (input.before !== undefined && row.updatedAt >= input.before),
        );
        fixture.version++;
        return { status: "ok", count: count - fixture.records.length };
      }
      const row = fixture.records.find((row) => row.taskKey === input.taskKey);
      if (!row || input.expectedRevision !== row.sourceRevision) return { status: "stale" };
      if (input.type === "delete") fixture.records = fixture.records.filter((item) => item !== row);
      else row.hidden = input.type === "hide";
      fixture.version++;
      return { status: "ok" };
    });
    replace("taskInbox:act", (_event, input) => {
      fixture.actions.push(input);
      return {
        status: "ok",
        record: fixture.records.find((record) => record.taskKey === input.taskKey),
      };
    });
    replace("runs:list", () => [
      {
        runId: "run-fixture",
        objective: "原始运行详情",
        status: "completed",
        cwd: "/workspace/one",
        createdAt: now - 1000,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        sessionId: null,
        error: null,
      },
    ]);
    replace("runs:get", (_event, id) => {
      if (id !== "run-fixture") throw new Error("Wrong original run selected");
      return {
        runId: id,
        objective: "原始运行详情",
        status: "completed",
        cwd: "/workspace/one",
        createdAt: now - 1000,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        sessionId: null,
        error: null,
        summary: "已选中准确的原始运行",
        prompt: null,
        model: null,
        provider: null,
        durationMs: null,
        usage: null,
        attemptCount: 1,
        latestCheckpointId: null,
        latestApprovalId: null,
        tags: [],
        metadata: {},
        checkpoints: [],
        artifacts: [],
        events: [],
      };
    });
  });
  await win.reload();
  await win.locator('[data-sidebar-action="toggle"]').waitFor();
  // Preload checks this capability on the workbench port. Session reads negotiate separately.
  assert(
    await app.evaluate(
      () =>
        globalThis.__fixtureMethods.includes("links/listLocalProviders") &&
        !globalThis.__fixtureMethods.includes("tasks/list") &&
        !globalThis.__fixtureMethods.includes("tasks/get"),
    ),
    "Task reads unavailable on the live workbench port",
  );
  const initialCalls = await app.evaluate(() => globalThis.__taskInboxFixture.listCalls);
  await navigateSettingsMenu(win, "后台工作", { activity: true });
  await win.getByRole("heading", { name: "后台工作", level: 1 }).waitFor();
  await win.getByText("2050 项", { exact: true }).waitFor();
  assert(
    (await win.locator("article[data-task-key]").count()) === 54,
    "Rendering is bounded per group at 2050 background records",
  );
  const transfer = await app.evaluate(() => {
    const store = globalThis.__taskInboxFixture;
    return { calls: store.listCalls, head: store.headTransfers.at(-1) };
  });
  assert(
    transfer.calls - initialCalls === 1 &&
      transfer.head?.requested === 50 &&
      transfer.head.rows === 54,
    `First screen should transfer 54 records in one request; observed ${JSON.stringify(transfer)}`,
  );
  console.log(
    "Task inbox first screen: 54 records in one response, 2050 background records in the fixture",
  );
  const headings = await win.locator("main h2").allTextContents();
  assert(
    headings[0].includes("等待处理") &&
      headings[1].includes("运行中") &&
      headings[2].includes("失败") &&
      headings[3].includes("已中断") &&
      headings[4].includes("已完成"),
    "Attention-first groups",
  );
  assert(
    (await win.getByText(/synthetic partial outage/).count()) === 1,
    "Partial source error is visible",
  );
  assert(
    await win.getByRole("button", { name: "暂停：任务 failure", exact: true }).isDisabled(),
    "Stale card does not offer writes",
  );
  const source = win.getByLabel("来源", { exact: true });
  await source.focus();
  await win.keyboard.press("Enter");
  await win.getByRole("option", { name: "后台任务", exact: true }).click();
  assert(
    (await win.locator("article[data-task-key]").count()) === 1,
    "Source filter opens by keyboard and selects a background task",
  );
  await source.click();
  await win.getByRole("option", { name: "全部", exact: true }).click();
  await win.getByLabel("搜索任务标题", { exact: true }).fill("waiting");
  const cancel = win.getByRole("button", { name: "取消任务：任务 waiting", exact: true });
  await cancel.focus();
  await win.keyboard.press("Enter");
  const dialog = win.getByRole("dialog");
  await dialog.waitFor();
  assert(
    (await app.evaluate(() => globalThis.__taskInboxFixture.actions.length)) === 0,
    "Keyboard activation requires confirmation",
  );
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await cancel.and(win.locator(":focus")).waitFor();
  assert(
    await cancel.evaluate((node) => node === document.activeElement),
    "Confirmation cancellation restores keyboard focus",
  );
  await cancel.press("Enter");
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  const actions = await app.evaluate(() => globalThis.__taskInboxFixture.actions);
  assert(
    actions.length === 1 &&
      actions[0].taskKey === "session:waiting" &&
      actions[0].expectedRevision === "r1",
    "Confirmed action reaches preload with exact identity and revision",
  );
  await win.getByLabel("搜索任务标题", { exact: true }).fill("history");
  assert(
    (await win.locator("article[data-task-key]").count()) === 0,
    "Legacy foreground runs stay in history rather than background work",
  );
  await win.getByLabel("搜索任务标题", { exact: true }).fill("");
  await win.getByText("2050 项", { exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    const fixture = globalThis.__taskInboxFixture;
    fixture.version += 1;
    fixture.records[0] = {
      ...fixture.records[0],
      title: "事件更新后的任务",
      status: "done",
      updatedAt: Date.now(),
      sourceRevision: "r2",
    };
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send("taskInbox:changed", fixture.version);
  });
  await win.getByRole("heading", { name: "事件更新后的任务", exact: true, level: 3 }).waitFor();
  for (const width of [1280, 820, 390]) {
    await win.setViewportSize({ width, height: 760 });
    for (const lang of ["zh", "en"]) {
      await win.evaluate((value) => {
        localStorage.setItem("codeshell.uiLanguage", value);
        window.dispatchEvent(new window.Event("codeshell:language-changed"));
      }, lang);
      await navigateSettingsMenu(win, /^(后台工作|Background work)$/, { activity: true });
      await win.getByRole("heading", { name: /^(后台工作|Background work)/, level: 1 }).waitFor();
      const sizes = await win.evaluate(() => ({
        content: document.documentElement.scrollWidth,
        viewport: document.documentElement.clientWidth,
      }));
      assert(sizes.content <= sizes.viewport + 1, `Task center fits ${width}px (${lang})`);
      if (width === 390) {
        await win.locator('[data-sidebar-action="toggle"][aria-expanded="false"]').waitFor();
        assert(
          !(await win.getByRole("dialog", { name: /^(导航|Navigation)$/ }).isVisible()),
          `Task center navigation closes the narrow sidebar (${lang})`,
        );
      }
      const search = win.getByRole("searchbox", { name: /^(搜索任务标题|Search task titles)$/ });
      await search.fill("事件更新后的任务");
      assert(
        (await win.locator("article[data-task-key]").count()) === 1,
        `Task controls remain usable after menu navigation at ${width}px (${lang})`,
      );
      await search.fill("");
    }
  }
  await win.setViewportSize({ width: 1280, height: 820 });
  const running = win.locator('article[data-task-key="session:running"]');
  await running.getByRole("button", { name: /^Hide record/ }).click();
  await running.waitFor({ state: "hidden" });
  const visibility = win.getByRole("combobox", { name: "Visibility", exact: true });
  await visibility.click();
  await win.getByRole("option", { name: "Hidden", exact: true }).click();
  await running.getByRole("button", { name: /^Unhide record/ }).click();
  await running.waitFor({ state: "hidden" });
  await visibility.click();
  await win.getByRole("option", { name: "Visible tasks", exact: true }).click();
  await running.waitFor();
  assert(
    (await running.getByRole("button", { name: /permanently delete/i }).count()) === 0,
    "Running tasks are protected",
  );
  const ended = win.locator('article[data-task-key="session:waiting"]');
  await ended.getByRole("button", { name: /^Permanently delete task record/ }).click();
  await win
    .getByRole("dialog")
    .getByRole("button", { name: "Permanently delete", exact: true })
    .click();
  await ended.waitFor({ state: "hidden" });

  const cleanup = win.getByRole("button", { name: "Clear task records", exact: true });
  await cleanup.click();
  const form = win.getByRole("dialog", { name: "Clear task records", exact: true });
  const days = form.getByRole("spinbutton", { name: "Days" });
  await days.fill("0");
  assert(
    await form.getByRole("button", { name: "Review cleanup" }).isDisabled(),
    "A positive cutoff is required",
  );
  await days.fill("7");
  const earliest = Date.now() - 7 * 86400000;
  await form.getByRole("button", { name: "Review cleanup" }).click();
  const confirm = win.getByRole("dialog").filter({ hasText: "7 days" });
  await confirm.waitFor();
  await confirm.getByRole("button", { name: "Permanently delete", exact: true }).click();
  await win.getByText("Task records permanently deleted: 0.", { exact: true }).waitFor();
  const call = await app.evaluate(() => globalThis.__taskInboxFixture.intents.at(-1));
  assert(
    call.type === "clear" && call.before >= earliest && call.before <= Date.now() - 7 * 86400000,
    "The scoped cutoff reaches Main",
  );
  await cleanup.click();
  await form.getByRole("radio", { name: "All finished records", exact: true }).check();
  await form.getByRole("button", { name: "Review cleanup" }).click();
  await win
    .getByRole("dialog")
    .getByRole("button", { name: "Permanently delete", exact: true })
    .click();
  await win.waitForFunction(() => document.querySelectorAll("article[data-task-key]").length === 2);
  await running.waitFor();
  assert(
    JSON.stringify(await app.evaluate(() => globalThis.__taskInboxFixture.intents.at(-1))) ===
      JSON.stringify({ type: "clear" }),
    "All finished records uses an explicit bulk intent",
  );
  assert(errors.length === 0, `No renderer errors: ${errors.join("; ")}`);
  console.log(
    "PASS: task inbox 2050-background-record projection, five groups, source/search, stale/partial errors, keyboard confirmation, hide/unhide, protected rows, bulk cutoff and all-finished cleanup, live refresh and settings activity navigation in Chinese/English at 1280, 820 and 390px",
  );
} catch (error) {
  if (win)
    console.error(
      (
        await win
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-6000),
    );
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await isolated.cleanup();
  }
}
