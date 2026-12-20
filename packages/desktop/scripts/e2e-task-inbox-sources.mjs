/* Real production IPC and authoritative stores in an isolated Electron home.
 * No IPC replacement, provider credentials, model turns or automation run-now.
 * CODESHELL_TASK_INBOX_APP_DIR can select a separately built integration checkout.
 * CODESHELL_TASK_INBOX_SOURCES_SCREENSHOT_DIR preserves the real-data page view. */
/* global document, localStorage, window */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { createPetLongTask, transitionPetLongTask } from "@cjhyy/code-shell-pet";
import {
  captureRendererErrors,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";

const appDir = resolve(
  process.env.CODESHELL_TASK_INBOX_APP_DIR ?? dirname(fileURLToPath(import.meta.url)),
  process.env.CODESHELL_TASK_INBOX_APP_DIR ? "." : "..",
);
const isolated = await makeIsolatedElectronHome("codeshell-task-inbox-sources-");
isolated.home = await realpath(isolated.home);
isolated.codeShellHome = join(isolated.home, ".code-shell");
isolated.userDataDir = join(isolated.home, "electron-user-data");
const project = join(isolated.codeShellHome, "no-repo");
const registryBootstrap = join(isolated.home, "task-inbox-registry-bootstrap.cjs");
const ids = {
  done: "task-inbox-native-done",
  orphan: "task-inbox-native-orphan",
  delegated: "task-inbox-mimi-session",
  interrupted: "task-inbox-mimi-interrupted",
  external: "task-inbox-external",
  shell: "task-inbox-shell-owner",
  run: "task-inbox-legacy-run",
  child: "task-inbox-persisted-child",
};
const titles = {
  done: "原生任务已完成",
  orphan: "重启后中断的任务",
  delegated: "Mimi 完成的任务",
  interrupted: "Mimi 等待核实的任务",
  external: "外部 Runtime 历史",
  shell: "后台进程所属对话",
  run: "历史 Run 只读记录",
  child: "持久化子 Agent 结果",
};
let app;
let win;
let processLog = "";
const rendererErrorLists = [];
const ownedProcessGroups = new Set();
const childResult = "子 Agent 持久化结果可以从真实任务中心重新打开。";
const shellCommand =
  process.platform === "win32"
    ? 'powershell -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 60"'
    : "while :; do sleep 1; done";

async function json(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}
async function seedAuthority() {
  await mkdir(project, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  // Playwright's evaluate VM cannot dynamically import ESM. Load the exact
  // production module through a CJS test loader, without replacing any
  // handler or reader. The normal application entry stays unchanged and
  // app.evaluate exercises the real shared singleton.
  await writeFile(
    registryBootstrap,
    [
      'const {readFileSync,realpathSync}=require("node:fs");',
      'const {join,resolve}=require("node:path");',
      'const {pathToFileURL}=require("node:url");',
      `const coreDir=realpathSync(${JSON.stringify(join(appDir, "node_modules", "@cjhyy", "code-shell-core"))});`,
      'const entry=JSON.parse(readFileSync(join(coreDir,"package.json"),"utf8")).exports["./internal"].import;',
      "module.exports=import(pathToFileURL(resolve(coreDir,entry)).href).then(core=>({shells:core.backgroundShellManager}));",
    ].join("\n"),
    { mode: 0o600 },
  );
  const now = Date.now() - 5_000;
  const sessions = join(isolated.codeShellHome, "sessions");
  const manager = new SessionManager(sessions);
  const directory = new SessionV2Directory(
    join(isolated.codeShellHome, "session-v2"),
    sessions,
    project,
  );
  const projectId = unassignedSessionProject;
  const agentId = "inbox-worker";
  const turnId = "inbox-parent-turn";
  try {
    for (const key of [
      "done",
      "orphan",
      "delegated",
      "interrupted",
      "external",
      "shell",
      "child",
    ]) {
      const id = ids[key];
      const child = key === "child";
      const { state, transcript } = manager.create(
        project,
        "fixture-model",
        "fixture",
        id,
        child ? ids.done : null,
        child ? "subagent" : "desktop",
      );
      if (child || key === "done") {
        // v3 resolves the verified subAgent item and reads its process from the parent turn.
        const runId = child ? "inbox-child-turn" : turnId;
        const text = child ? "请给出已完成的子任务结果。" : "请委派子任务。";
        transcript.appendMessage("user", text);
        manager.startSessionRun(state, runId);
        const journal = new SessionOutputJournal(sessions, id, runId);
        journal.append({ runId, type: "session_started", sessionId: id, promptTokens: 0 });
        journal.append({
          runId,
          type: "session_user_message",
          sessionId: id,
          clientMessageId: runId,
          text,
        });
        if (!child)
          journal.append({ runId, type: "agent_start", agentId, description: titles.child });
        journal.append({
          runId,
          type: "text_delta",
          ...(!child && { agentId }),
          text: childResult,
        });
        if (!child) journal.append({ runId, type: "agent_end", agentId });
        journal.append({ runId, type: "turn_complete", reason: "completed" });
        if (child) transcript.appendMessage("assistant", childResult);
        transcript.appendTurnBoundary();
        transcript.sync();
      }
      manager.updateSessionState(id, {
        title: titles[key],
        status: ["orphan", "external", "interrupted"].includes(key) ? "active" : "completed",
      });
      if (!child)
        assert.ok(directory.register({ sessionId: id, projectId, createdAt: state.startedAt }), id);
    }
    assert.equal(
      directory.linkChildSession(
        {
          hostId: directory.hostId,
          projectId,
          sessionId: ids.done,
          turnId,
          itemId: agentId,
          childSessionId: ids.child,
        },
        { rootIds: [projectId], cwd: project },
      ),
      "linked",
    );
  } finally {
    directory.close();
  }
  // Overflow the completed group with older, real persisted child sessions.
  // The workbench should receive their count without receiving their whole history.
  for (let n = 0; n < 72; n++) {
    const id = "inbox-page-history-" + n;
    const dir = join(isolated.codeShellHome, "sessions", id);
    await json(join(dir, "state.json"), {
      sessionId: id,
      parentSessionId: ids.done,
      origin: "subagent",
      cwd: project,
      title: "Earlier background result " + n,
      startedAt: now - 86_400_000 - n,
      status: "completed",
      messages: [],
    });
    await writeFile(join(dir, "transcript.jsonl"), "");
  }
  await json(join(isolated.codeShellHome, "sessions", ids.external, "external-runtime.json"), {
    version: 1,
    kind: "codex",
    cwd: project,
    runtimeSessionId: "fixture-provider-session",
    updatedAt: now,
  });
  let completed = createPetLongTask({
    id: "task-inbox-mimi-done",
    originClientMessageId: "fixture-completed-message",
    objective: titles.delegated,
    workspacePath: project,
    sessionId: ids.delegated,
    at: now,
  });
  completed = transitionPetLongTask(completed, { kind: "started", at: now + 1 });
  completed = transitionPetLongTask(completed, {
    kind: "completed",
    at: now + 2,
    summary: "已有明确完成结果",
  });
  completed = transitionPetLongTask(completed, { kind: "closure-recorded", at: now + 3 });
  completed = transitionPetLongTask(completed, { kind: "work-memory-recorded", at: now + 4 });
  const interrupted = transitionPetLongTask(
    createPetLongTask({
      id: "task-inbox-mimi-paused",
      originClientMessageId: "fixture-interrupted-message",
      objective: titles.interrupted,
      workspacePath: project,
      sessionId: ids.interrupted,
      at: now,
    }),
    { kind: "interrupted", at: now + 1, reason: "请核实持久化结果" },
  );
  await json(join(isolated.userDataDir, "pet", "long-tasks.json"), {
    version: 1,
    revision: 1,
    observedAt: now + 4,
    tasks: [completed, interrupted],
  });
  await json(join(isolated.codeShellHome, "runs", ids.run, "run.json"), {
    runId: ids.run,
    objective: titles.run,
    cwd: project,
    status: "completed",
    createdAt: now,
    updatedAt: now + 1,
    startedAt: now,
    finishedAt: now + 1,
    sessionId: null,
    summary: "历史结果",
    error: null,
  });
}
async function launch() {
  app = await launchCodeShellElectron({ appDir, ...isolated });
  app.process().stdout?.on("data", (chunk) => {
    processLog += chunk;
  });
  app.process().stderr?.on("data", (chunk) => {
    processLog += chunk;
  });
  win = await findCodeShellWindow(app);
  rendererErrorLists.push(captureRendererErrors(win));
  await win.waitForFunction(() => !!window.codeshell?.taskInbox);
  await win.locator('#codeshell-sidebar-navigation button[aria-haspopup="menu"]').waitFor();
  await win.evaluate(() => {
    localStorage.setItem("codeshell.uiLanguage", "zh");
    window.dispatchEvent(new window.Event("codeshell:language-changed"));
  });
}
async function list() {
  return win.evaluate(() => window.codeshell.taskInbox.list({ limit: 200 }));
}
async function storedTaskStatus(taskKey) {
  const storage = join(isolated.codeShellHome, ".codeshell-state");
  const roots = await readdir(storage);
  assert.equal(roots.length, 1);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(storage, roots[0], "current", "state.sqlite"), {
    readOnly: true,
  });
  try {
    return db.prepare("SELECT status FROM tasks WHERE task_key=?").get(taskKey)?.status;
  } finally {
    db.close();
  }
}
async function until(read, message, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(message);
}
async function row(predicate) {
  return until(
    async () => (await list()).records.find(predicate),
    "Expected authoritative task did not appear",
  );
}
async function act(record, action, extra = {}) {
  return win.evaluate((input) => window.codeshell.taskInbox.act(input), {
    taskKey: record.taskKey,
    action,
    expectedRevision: record.sourceRevision,
    ...extra,
  });
}
async function coreRegistry(operation, input) {
  return app.evaluate(
    async (_electron, { operation, input, registryBootstrap }) => {
      const registryRequire = process
        .getBuiltinModule("node:module")
        .createRequire(registryBootstrap);
      const { shells } = await registryRequire(registryBootstrap);
      if (operation === "spawn") return shells.spawnBackground(input);
      if (operation === "get") {
        const shell = shells.get(input);
        if (!shell) return null;
        let alive = true;
        try {
          process.kill(shell.pgid, 0);
        } catch {
          alive = false;
        }
        return { status: shell.status, alive, pgid: shell.pgid };
      }
      if (operation === "kill-all") return shells.killAll();
      throw new Error("Unknown registry operation");
    },
    { operation, input, registryBootstrap },
  );
}
async function openTaskCenter({ commandPalette = false } = {}) {
  if (!commandPalette) {
    await navigateSettingsMenu(win, "后台工作", { activity: true });
    await win.getByRole("heading", { name: "后台工作", level: 1 }).waitFor();
    return;
  }
  await win.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  const palette = win.getByRole("dialog", { name: "命令面板", exact: true });
  await palette.waitFor({ state: "visible" });
  await palette.getByRole("combobox").fill("后台工作");
  await palette.getByRole("option", { name: "后台工作", exact: true }).click();
  await palette.waitFor({ state: "hidden" });
  await win.getByRole("heading", { name: "后台工作", level: 1 }).waitFor();
}
async function reopenChild() {
  await openTaskCenter();
  await win.getByRole("searchbox", { name: "搜索任务标题", exact: true }).fill(titles.child);
  await win.getByRole("button", { name: `打开来源：${titles.child}`, exact: true }).click();
  await win.getByText(childResult, { exact: true }).waitFor();
  await win.locator('[data-subagent-action="back-to-list"]').click();
  await win.locator('[data-subagent-action="back-to-parent"]').click();
  await win.getByRole("heading", { name: "后台工作", level: 1 }).waitFor();
}
async function terminateOwnedProcessGroup(pgid) {
  assert.ok(ownedProcessGroups.has(pgid), "Only test-owned process groups may be terminated");
  if (process.platform === "win32") {
    await promisify(execFile)("taskkill", ["/PID", String(pgid), "/T", "/F"]).catch(
      () => undefined,
    );
  } else {
    const alive = () => {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (alive()) process.kill(-pgid, "SIGTERM");
    await until(() => !alive(), "Owned shell did not terminate", 3_000).catch(() => {
      if (alive()) process.kill(-pgid, "SIGKILL");
    });
  }
  ownedProcessGroups.delete(pgid);
}

try {
  await seedAuthority();
  await launch();
  await openTaskCenter({ commandPalette: true });
  const initial = await until(async () => {
    const value = await list();
    return value.records.some((record) => record.sourceId === "task-inbox-mimi-done") &&
      value.records.some((record) => record.sourceId === ids.run)
      ? value
      : undefined;
  }, "Durable task sources were not reconciled");
  const firstPage = await until(async () => {
    const page = await win.evaluate(() => window.codeshell.taskInbox.list({ groupHead: 50 }));
    return page.groupCounts?.done >= 72 ? page : undefined;
  }, "Expected at least 72 durable completed background records");
  const groupSizes = Object.values(firstPage.groupCounts);
  assert.equal(
    firstPage.records.length,
    groupSizes.reduce((sum, n) => sum + Math.min(50, n), 0),
  );
  assert(firstPage.records.length < groupSizes.reduce((a, b) => a + b, 0));
  console.log("Task inbox Host first page:", {
    rows: firstPage.records.length,
    groupCounts: firstPage.groupCounts,
  });
  // The IPC fallback returns the same records. Complete both reads while Main
  // is blocked to demonstrate that this workbench is using its negotiated port.
  const nativeWindow = await app.browserWindow(win);
  const measured = await nativeWindow.evaluate(async ({ webContents }) => {
    await webContents.executeJavaScript(`window.__taskHostProbe = new Promise((resolve,reject) =>
      setTimeout(async () => {
        try {
          const begin=Date.now();
          const {records}=await window.codeshell.taskInbox.list({limit:1});
          const row=await window.codeshell.taskInbox.get(records[0].taskKey);
          resolve({begin,end:Date.now(),sameRecord:row?.taskKey===records[0].taskKey});
        } catch(error) { reject(error); }
      },250)); void 0`);
    const begin = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600);
    const end = Date.now();
    return { begin, end, probe: await webContents.executeJavaScript("window.__taskHostProbe") };
  });
  await nativeWindow.dispose();
  assert(
    measured.probe.sameRecord &&
      measured.probe.begin >= measured.begin &&
      measured.probe.end < measured.end,
    "Both list and get must answer on the Host port while Main is busy",
  );
  assert.deepEqual(initial.errors, [], "Every authoritative source reconciles successfully");
  assert.equal(
    initial.records.find((record) => record.source === "session" && record.sourceId === ids.done)
      ?.status,
    "done",
  );
  assert.equal(
    initial.records.find((record) => record.source === "session" && record.sourceId === ids.orphan)
      ?.status,
    "interrupted",
  );
  assert.equal(
    initial.records.find(
      (record) => record.source === "external-runtime" && record.sourceId === ids.external,
    )?.status,
    "interrupted",
  );
  assert.equal(
    initial.records.find((record) => record.source === "subagent" && record.sessionId === ids.child)
      ?.status,
    "done",
  );
  assert.equal(
    initial.records.filter((record) => record.sessionId === ids.delegated).length,
    1,
    "Mimi and its linked Session have one primary card",
  );
  const legacy = initial.records.find(
    (record) => record.source === "legacy-run" && record.sourceId === ids.run,
  );
  assert.deepEqual(legacy.capabilities, ["open"]);
  assert.equal((await act(legacy, "cancel")).status, "unavailable");
  const originalRun = await readFile(
    join(isolated.codeShellHome, "runs", ids.run, "run.json"),
    "utf8",
  );
  console.log(
    "PASS: production IPC reconciles native, Mimi, external and legacy persisted authority",
  );
  await reopenChild();
  console.log("PASS: durable child card opens its actual read-only transcript");

  const mimi = await row((record) => record.sourceId === "task-inbox-mimi-paused");
  const pausedMimi = await act(mimi, "pause");
  assert.equal(pausedMimi.status, "ok");
  assert.equal(pausedMimi.record.status, "paused");
  const ledger = JSON.parse(
    await readFile(join(isolated.userDataDir, "pet", "long-tasks.json"), "utf8"),
  );
  assert.equal(ledger.tasks.find((task) => task.id === mimi.sourceId)?.status, "paused");
  await win.evaluate((id) => {
    window.__mimiTaskReads = [];
    window.__mimiTaskReadTimer = setInterval(async () => {
      const from = Date.now();
      try {
        const { tasks } = await window.codeshell.pet.getLongTasks();
        if (tasks.find((task) => task.id === id)?.status === "paused")
          window.__mimiTaskReads.push({ from, to: Date.now() });
      } catch {
        /* Host may reconnect between probes. */
      }
    }, 80);
  }, mimi.sourceId);
  const hold = await app.evaluate(() => {
    const from = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800);
    return { from, to: Date.now() };
  });
  const reads = await win.evaluate(() => {
    clearInterval(window.__mimiTaskReadTimer);
    return window.__mimiTaskReads;
  });
  assert(
    reads.some((read) => read.from > hold.from && read.to < hold.to),
    "The Host must serve the committed paused task while Main is blocked",
  );
  console.log(
    "PASS: Mimi task control commits in the Host and its workbench read completes during a Main hold",
  );

  const job = await win.evaluate(() =>
    window.codeshell.createAutomation({
      name: "任务中心生产接口验收",
      schedule: "0 0 1 1 *",
      prompt: "This annual fixture must never run during the test.",
      projectId: null,
      permissionLevel: "read-only",
    }),
  );
  // get() reads the Main mirror without requesting a reconciliation. The Host
  // must invalidate the source, schedule a read, and publish the completed row.
  const schedule = await until(
    () => win.evaluate((id) => window.codeshell.taskInbox.get("automation:" + id), job.id),
    "The Host did not push the new scheduled task into the task center",
  );
  console.log("PASS: the storage-thread scheduler published the new task without a list refresh");
  assert.equal(schedule.status, "queued");
  assert.equal(schedule.sessionId, undefined);
  await win.evaluate((id) => window.codeshell.pauseAutomation(id), job.id);
  assert.equal(
    (await act(schedule, "pause")).status,
    "stale",
    "Old revision cannot dispatch a schedule mutation",
  );
  const pausedSchedule = await row(
    (record) => record.sourceId === job.id && record.status === "paused",
  );
  assert.equal((await act(pausedSchedule, "resume")).status, "ok");
  const cron = JSON.parse(await readFile(join(isolated.codeShellHome, "cron.json"), "utf8"));
  assert.equal(cron.jobs.find((entry) => entry.id === job.id)?.enabled, true);
  assert.equal(cron.jobs.find((entry) => entry.id === job.id)?.runCount, 0);
  let invalidRejected = false;
  try {
    await act(schedule, "pause", { sessionId: ids.done });
  } catch {
    invalidRejected = true;
  }
  assert.equal(invalidRejected, true, "Renderer cannot supply a replacement authority target");
  console.log(
    "PASS: production Mimi and Cron controls persist authority; stale and extra-field commands are rejected",
  );

  const spawned = await coreRegistry("spawn", {
    sessionId: ids.shell,
    cwd: project,
    command: shellCommand,
  });
  assert.equal(spawned.ok, true, spawned.error);
  const cancelledPgid = (await coreRegistry("get", spawned.shellId)).pgid;
  ownedProcessGroups.add(cancelledPgid);
  const shell = await row(
    (record) =>
      record.source === "background-shell" &&
      record.sourceId.startsWith(`${spawned.shellId}:`) &&
      record.status === "running",
  );
  assert.ok(shell.capabilities.includes("cancel"));
  assert.equal((await act(shell, "cancel", { expectedRevision: "old-revision" })).status, "stale");
  assert.ok(["starting", "running"].includes((await coreRegistry("get", spawned.shellId)).status));
  assert.equal((await act(shell, "cancel")).status, "ok");
  await until(async () => {
    const state = await coreRegistry("get", spawned.shellId);
    return state?.status === "killed" && !state.alive;
  }, "Task inbox cancel did not terminate the real background shell");
  await terminateOwnedProcessGroup(cancelledPgid);
  const cancelledShell = await row(
    (record) => record.taskKey === shell.taskKey && record.status === "cancelled",
  );
  assert.deepEqual(cancelledShell.capabilities, ["open"]);
  assert.equal(
    await readFile(join(isolated.codeShellHome, "runs", ids.run, "run.json"), "utf8"),
    originalRun,
    "Legacy authority is unchanged by unavailable commands",
  );
  console.log(
    "PASS: production taskInbox cancellation terminates a real main-process background shell",
  );

  const projectionPath = join(isolated.userDataDir, "task-inbox", "v1.json");
  assert.equal(
    await storedTaskStatus(shell.taskKey),
    "cancelled",
    "Shell cancellation was committed before exit",
  );
  const screenshotDir = process.env.CODESHELL_TASK_INBOX_SOURCES_SCREENSHOT_DIR;
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await win.screenshot({
      path: join(screenshotDir, "task-inbox-real-sources.png"),
      animations: "disabled",
      scale: "css",
    });
  }
  await app.close();
  app = undefined;
  const stored = JSON.parse(await readFile(projectionPath, "utf8"));
  assert.equal(stored.schemaVersion, 1);
  assert.ok(
    stored.records.some(
      (record) => record.taskKey === shell.taskKey && record.status === "cancelled",
    ),
  );
  if (process.platform !== "win32") assert.equal((await stat(projectionPath)).mode & 0o777, 0o600);
  await launch();
  const restored = await list();
  assert.equal(
    restored.records.find((record) => record.taskKey === shell.taskKey)?.status,
    "cancelled",
  );
  assert.equal(
    restored.records.find((record) => record.sourceId === "task-inbox-mimi-done")?.status,
    "done",
  );
  assert.equal(
    restored.records.find((record) => record.sourceId === mimi.sourceId)?.status,
    "paused",
  );
  assert.equal(
    restored.records.find((record) => record.source === "session" && record.sourceId === ids.done)
      ?.status,
    "done",
  );
  assert.equal(restored.records.find((record) => record.sourceId === job.id)?.status, "queued");
  console.log(
    "PASS: owner-only projection persists with 0600 and restart never regresses terminal tasks",
  );
  await reopenChild();

  const abandoned = await coreRegistry("spawn", {
    sessionId: ids.shell,
    cwd: project,
    command: shellCommand,
  });
  assert.equal(abandoned.ok, true, abandoned.error);
  const abandonedPgid = (await coreRegistry("get", abandoned.shellId)).pgid;
  ownedProcessGroups.add(abandonedPgid);
  const abandonedRow = await row(
    (record) =>
      record.source === "background-shell" &&
      record.sourceId.startsWith(`${abandoned.shellId}:`) &&
      record.status === "running",
  );
  assert.equal(
    await storedTaskStatus(abandonedRow.taskKey),
    "running",
    "The authoritative WAL contains the running source before the crash",
  );
  const ownedElectron = app.process();
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error("Owned Electron did not exit")), 10_000);
    ownedElectron.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    if (!ownedElectron.kill("SIGKILL")) {
      clearTimeout(timer);
      reject(new Error("Could not crash the owned Electron process"));
    }
  });
  app = undefined;
  // The detached shell can outlive Electron. Clean only the group obtained
  // from our own actual registry entry, even if the recovery assertion fails.
  await terminateOwnedProcessGroup(abandonedPgid);
  await launch();
  const recovered = await row(
    (record) => record.taskKey === abandonedRow.taskKey && record.status !== "running",
  );
  assert.equal(recovered.status, "interrupted");
  assert.deepEqual(recovered.capabilities, ["open"]);
  const afterCrash = await list();
  assert.equal(
    afterCrash.records.find((record) => record.taskKey === shell.taskKey)?.status,
    "cancelled",
  );
  assert.equal(
    afterCrash.records.find((record) => record.sourceId === "task-inbox-mimi-done")?.status,
    "done",
  );
  console.log("PASS: SIGKILL recovery interrupts absent executors and preserves terminal results");
  await win.setViewportSize({ width: 1440, height: 900 });
  await openTaskCenter();
  await win.getByRole("searchbox", { name: "搜索任务标题", exact: true }).fill(titles.child);
  const child = afterCrash.records.find(
    (record) => record.source === "subagent" && record.sessionId === ids.child,
  );
  assert.ok(child);
  const childTranscript = join(isolated.codeShellHome, "sessions", ids.child, "transcript.jsonl");
  const originalTranscript = await readFile(childTranscript, "utf8");
  const childCard = win.getByRole("article", { name: child.title, exact: true });
  await childCard.getByRole("button", { name: /^隐藏记录/ }).click();
  await childCard.waitFor({ state: "hidden" });
  const visibility = win.getByRole("combobox", { name: "显示范围", exact: true });
  await visibility.click();
  await win.getByRole("option", { name: "已隐藏", exact: true }).click();
  await childCard.getByRole("button", { name: /^取消隐藏/ }).click();
  await childCard.waitFor({ state: "hidden" });
  await visibility.click();
  await win.getByRole("option", { name: "可见任务", exact: true }).click();
  await childCard.getByRole("button", { name: /^永久删除任务记录/ }).click();
  await win.getByRole("dialog").getByRole("button", { name: "永久删除", exact: true }).click();
  await childCard.waitFor({ state: "hidden" });
  await app.close();
  app = undefined;
  await launch();
  const all = await win.evaluate(() =>
    window.codeshell.taskInbox.list({ visibility: "all", limit: 200 }),
  );
  assert.ok(
    all.records.some((record) => record.taskKey === shell.taskKey),
    "Retained projection loaded after restart",
  );
  assert.ok(
    !all.records.some((record) => record.taskKey === child.taskKey),
    "Deleted task stays absent after restart",
  );
  assert.equal(
    await readFile(childTranscript, "utf8"),
    originalTranscript,
    "Deleting a task record preserves the exact original transcript",
  );
  console.log(
    "PASS: task hide/unhide and permanent deletion survive refresh and retain the session transcript",
  );
  const rendererErrors = rendererErrorLists.flat();
  assert.equal(rendererErrors.length, 0, rendererErrors.map((error) => error.message).join("\n"));
} catch (error) {
  if (win && !win.isClosed()) {
    const rendererState = await win
      .evaluate(() => ({
        readyState: document.readyState,
        view: localStorage.getItem("codeshell.view"),
        focused: document.activeElement?.outerHTML.slice(0, 1_000),
        surfaces: Array.from(document.querySelectorAll('h1,h2,[role="dialog"],[role="alert"]')).map(
          (element) => ({
            tag: element.tagName,
            role: element.getAttribute("role"),
            hiddenByModal: !!element.closest('[aria-hidden="true"]'),
            text: element.textContent?.slice(0, 3_000),
          }),
        ),
        body: document.body.innerText.slice(0, 10_000),
      }))
      .catch((cause) => ({ diagnosticError: String(cause) }));
    console.error("Task inbox renderer state:", JSON.stringify(rendererState, null, 2));
  }
  console.error(processLog.slice(-16000));
  console.error("Task inbox source E2E home:", isolated.home);
  throw error;
} finally {
  if (app) {
    await coreRegistry("kill-all").catch(() => undefined);
    await app.close().catch(() => undefined);
  }
  for (const pgid of ownedProcessGroups) await terminateOwnedProcessGroup(pgid);
  await isolated.cleanup();
}
