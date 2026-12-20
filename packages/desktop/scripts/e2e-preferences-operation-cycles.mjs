/* Actual compiled Electron windows and preference controls; no worker/account use.
 * nativeTheme affects only this owned process, not the operator's OS appearance.
 * Run with run-isolated-node-smoke.mjs and --evidence-dir <new outside directory>. */
/* global document, localStorage, window */
import assert from "node:assert/strict";
import children from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertSourceElectronTransportSettled,
  captureRendererErrors,
  expandSidebar,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedWorkbenchSessions,
  seedViewOnlyWorkbench,
  waitForAsyncFunction,
  waitForWorkbenchSelection,
} from "./electron-harness.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { getElectronKeychainPreflightDiagnostic } from "./electron-keychain-preflight.mjs";
import { watchElectronTestProcess } from "./electron-test-watchdog.mjs";
import {
  preferenceGoalDeleteGuardSource,
  reconcilePreferenceGoalLedger,
} from "./preference-goal-delete-acceptance.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated native smoke runner");
assert.equal(process.env.CODE_SHELL_TEST_HOME, join(process.env.HOME, ".code-shell"));
assert.equal(process.argv.length, 4, "Expected --evidence-dir <new-directory>");
assert.equal(process.argv[2], "--evidence-dir");
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repository = await realpath(resolve(appDir, "../.."));
const requested = resolve(process.argv[3]);
const evidence = join(await realpath(dirname(requested)), basename(requested));
const checkoutRelative = relative(repository, evidence);
assert.ok(
  isAbsolute(checkoutRelative) ||
    checkoutRelative === ".." ||
    checkoutRelative.startsWith(`..${sep}`),
  "Evidence must be outside the checkout",
);
const outside = relative(await realpath(process.env.HOME), evidence);
assert.ok(
  isAbsolute(outside) || outside === ".." || outside.startsWith(`..${sep}`),
  "Evidence must be outside the outer HOME",
);
await mkdir(evidence, { mode: 0o700 });
const isolated = await makeIsolatedElectronHome("codeshell-preferences-native-");
const privateRelative = relative(await realpath(process.env.HOME), isolated.home);
assert.ok(
  isAbsolute(privateRelative) || privateRelative === ".." || privateRelative.startsWith(`..${sep}`),
  "The private native HOME must survive the outer runner on failure",
);
const project = join(isolated.home, "owned-project");
await mkdir(project, { mode: 0o700 });
children.execFileSync("git", ["init", "--quiet", project], { timeout: 5_000 });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const write = async (file, value) => {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value, null, 2), {
    mode: 0o600,
  });
};
const operations = [],
  processes = [],
  failures = [],
  rendererErrors = [],
  observerFailures = [];
const goalConfig = {
  sessionIds: ["owned-preference-goal-a", "owned-preference-goal-b"],
  goalId: "owned-paused-goal-a",
  revision: 7,
  ledger: join(isolated.home, "goal-delete-rpc.jsonl"),
};
const receipt = {
  fixture: "native-preferences-operation-cycles",
  status: "failed",
  platform: process.platform,
  arch: process.arch,
  privateHome: isolated.home,
  privateHomeRemoved: false,
  operations,
  processes,
  goalDeleteAcceptance: { status: "pending", required: true, operations: 0 },
  boundary:
    "Production Electron/Main/preload/renderer; nativeTheme overrides only owned process Chromium media, not the user's OS appearance; no native crypto or account acceptance",
};
let app, win, active, fixture;
let stage = "prepare";
async function bounded(promise, timeout, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const mainState = () => app.evaluate(() => ({ ...globalThis.__preferenceOperations }));
async function assertGuard() {
  const state = await mainState();
  assert.equal(state.networkAttempts, 0);
  assert.equal(state.forbiddenWorkers, 0);
  assert.equal(state.coreTurnAttempts, 0);
  assert.equal(state.cryptoAttempts, 0);
  return state;
}
async function observe(page) {
  rendererErrors.push(captureRendererErrors(page));
  page.setDefaultTimeout(10_000);
  await page.waitForFunction(() => typeof window.codeshell?.newWindow === "function");
  await page.evaluate(() => {
    window.__preferenceEvents = { storage: [], media: [] };
    window.addEventListener("storage", (event) => {
      if (["codeshell.uiLanguage", "codeshell.theme"].includes(event.key))
        window.__preferenceEvents.storage.push({ key: event.key, newValue: event.newValue });
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (event) => {
      window.__preferenceEvents.media.push(event.matches);
    });
  });
}
const current = (page = win) =>
  page.evaluate(() => ({
    language: localStorage.getItem("codeshell.uiLanguage"),
    mode: localStorage.getItem("codeshell.theme"),
    dark: document.documentElement.classList.contains("dark"),
    mediaDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    url: window.location.href,
    origin: window.location.origin,
    events: window.__preferenceEvents,
  }));
async function frames(page = win) {
  await page.evaluate(
    () =>
      new Promise((done) => window.requestAnimationFrame(() => window.requestAnimationFrame(done))),
  );
}
async function general(page = win) {
  const navigation = page.getByRole("navigation", { name: /^(设置导航|Settings navigation)$/ });
  const sidebar = page.locator('[data-sidebar-action="toggle"]:visible');
  await navigation.or(sidebar).first().waitFor({ state: "visible" });
  if (!(await navigation.isVisible())) await navigateSettingsMenu(page, /^(设置|Settings)$/);
  await navigation.getByRole("button", { name: /^(常规|General)$/ }).click();
  await page.getByRole("heading", { name: /^(语言|Language)$/ }).waitFor();
}
async function viewOnly(page = win) {
  const decisions = await page.evaluate(
    (paths) => Promise.all(paths.map((path) => window.codeshell.getTrust(path))),
    [join(isolated.codeShellHome, "no-repo"), project],
  );
  assert.deepEqual(decisions, ["untrusted", "untrusted"]);
}
async function appearance(page = win) {
  await page
    .getByRole("navigation", { name: /^(设置导航|Settings navigation)$/ })
    .getByRole("button", { name: /^(外观|Appearance)$/ })
    .click();
  await page.locator("[data-theme-mode]").first().waitFor();
}
async function english(page = win) {
  await page.getByRole("heading", { name: "Language", exact: true }).waitFor();
  assert.equal(
    (await page.getByRole("button", { name: /^English/ }).getAttribute("class"))
      .split(/\s+/)
      .includes("ring-1"),
    true,
  );
  assert.equal((await current(page)).language, "en");
}
async function nativeMode(mode) {
  const before = (await current()).events.media.length;
  const native = await app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
    return { source: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors };
  }, mode);
  assert.equal(native.source, mode);
  assert.equal(native.dark, mode === "dark");
  await win.waitForFunction(
    (dark) =>
      window.matchMedia("(prefers-color-scheme: dark)").matches === dark &&
      window.__preferenceEvents.media.at(-1) === dark,
    mode === "dark",
  );
  await frames();
  const after = await current();
  assert.equal(after.events.media.length, before + 1, "Expected one actual Chromium media event");
  return { native, renderer: after };
}
async function operation(action, run) {
  stage = action;
  const result = await run();
  await assertGuard();
  operations.push({ action, result });
  await write(join(evidence, "operations.json"), operations);
}
async function deletePausedGoal() {
  stage = "paused Goal: owned session seed";
  await win.getByRole("button", { name: "Back to app", exact: true }).click();
  const projectPath = await realpath(project);
  const ownedProject = await win.evaluate(
    async (path) =>
      (await window.codeshell.projectRegistry.list()).find((entry) =>
        entry.roots.some((root) => root.path === path),
      ),
    projectPath,
  );
  assert.ok(ownedProject?.id && ownedProject.primaryRootId);
  const seeded = goalConfig.sessionIds.map((id, index) => ({
    sessionId: id,
    title: `Owned paused Goal ${index === 0 ? "A" : "B"}`,
    cwd: projectPath,
    project: { projectId: ownedProject.id, mainRootId: ownedProject.primaryRootId },
    origin: "desktop",
    kind: "work",
    parentSessionId: null,
    status: "completed",
    startedAt: 1,
    model: "owned-unused-native-model",
    provider: "owned-unused-provider",
    stateRevision: 0,
    goalLifecycle: {
      version: 1,
      phase: "paused",
      goalId: index === 0 ? goalConfig.goalId : "owned-paused-goal-b",
      revision: goalConfig.revision,
      config: {
        objective: `Owned durable paused objective ${index === 0 ? "A 中文" : "B"}`,
        maxTurns: 3,
      },
      updatedAtMs: 1,
    },
  }));
  const sessionFile = (id, file) => join(isolated.codeShellHome, "sessions", id, file);
  for (const state of seeded) {
    await write(sessionFile(state.sessionId, "state.json"), state);
    await write(
      sessionFile(state.sessionId, "transcript.jsonl"),
      JSON.stringify({
        id: state.sessionId + "-message",
        timestamp: 1,
        turnNumber: 1,
        type: "message",
        data: { role: "user", content: state.title },
      }) + "\n",
    );
  }
  const [a, b] = seeded;
  const before = {
    a: await readFile(sessionFile(a.sessionId, "state.json")),
    aTranscript: await readFile(sessionFile(a.sessionId, "transcript.jsonl")),
    b: await readFile(sessionFile(b.sessionId, "state.json")),
    bTranscript: await readFile(sessionFile(b.sessionId, "transcript.jsonl")),
  };
  await app.evaluate(() => {
    globalThis.__preferenceOperations.goalDelete.armed = true;
  });
  await seedWorkbenchSessions(win, {
    [ownedProject.id]: {
      sessions: seeded.map((state) => ({
        id: state.sessionId,
        engineSessionId: state.sessionId,
        title: state.title,
        createdAt: 1,
        updatedAt: 1,
      })),
      activeSessionId: null,
    },
  });
  await viewOnly();
  await win.evaluate((cwd) => window.codeshell.setTrust(cwd, "trusted"), projectPath);
  await win.reload();
  await observe(win);
  await expandSidebar(win);
  const projectButton = win.locator("aside").getByRole("button", {
    name: "Owned preference project",
    exact: true,
  });
  if ((await projectButton.getAttribute("aria-expanded")) === "false") await projectButton.click();
  await win.getByRole("button", { name: a.title, exact: true }).click();
  await waitForWorkbenchSelection(win, ownedProject.id, a.sessionId);
  const composer = () => win.locator('textarea[aria-autocomplete="list"]:visible');
  await composer().waitFor();
  const prefix = "OWNED_PAUSED_GOAL_UNSENT 中文";
  await composer().fill(prefix);
  const beforeDeleteDraft = await composer().inputValue();
  assert.equal(beforeDeleteDraft, prefix);
  const controls = async () => ({
    model: await win.locator("button[data-active-model]:visible").getAttribute("data-active-model"),
    permission: await win
      .getByRole("button", { name: /^Conversation permission:/ })
      .getAttribute("aria-label"),
  });
  const beforeControls = await controls();
  const status = win.getByRole("button", {
    name: "View session status and task details",
    exact: true,
  });
  // Opening the real hover popover avoids clicking its hover-open toggle closed.
  await status.hover();
  const popover = win.locator('[data-status-popover="true"]:visible');
  await popover.getByText(a.goalLifecycle.config.objective, { exact: true }).waitFor();
  await popover.getByText("Paused", { exact: true }).waitFor();
  stage = "paused Goal: real Delete click and original fallback";
  await popover.getByRole("button", { name: "Delete", exact: true }).click();
  await waitForAsyncFunction(
    app,
    () =>
      globalThis.__preferenceOperations.goalDelete.rows.some(
        (row) => row.kind === "response" && row.response.result?.deleted === true,
      ),
    undefined,
    { timeout: 5_000, polling: 50 },
  );
  await popover.waitFor({ state: "hidden" });
  const afterDeleteDraft = await composer().inputValue();
  const afterDeleteControls = await controls();
  assert.equal(afterDeleteDraft, beforeDeleteDraft);
  assert.deepEqual(afterDeleteControls, beforeControls);
  const afterBytes = await readFile(sessionFile(a.sessionId, "state.json"));
  const after = JSON.parse(afterBytes);
  assert.equal(after.goalLifecycle.phase, "terminal");
  assert.equal(after.goalLifecycle.terminal.reason, "user_cleared");
  assert.equal(after.goalLifecycle.goalId, a.goalLifecycle.goalId);
  assert.equal(after.goalLifecycle.revision, a.goalLifecycle.revision);
  assert.deepEqual(after.goalLifecycle.config, a.goalLifecycle.config);
  assert.equal(after.stateRevision, a.stateRevision + 1);
  const businessFields = [
    "sessionId",
    "title",
    "cwd",
    "project",
    "origin",
    "kind",
    "parentSessionId",
    "status",
    "startedAt",
    "model",
    "provider",
  ];
  for (const field of businessFields) assert.deepEqual(after[field], a[field]);
  assert.deepEqual(
    await readFile(sessionFile(a.sessionId, "transcript.jsonl")),
    before.aTranscript,
  );
  assert.deepEqual(await readFile(sessionFile(b.sessionId, "state.json")), before.b);
  assert.deepEqual(
    await readFile(sessionFile(b.sessionId, "transcript.jsonl")),
    before.bTranscript,
  );
  stage = "paused Goal: actual reload and durable null";
  await win.reload();
  await observe(win);
  await waitForWorkbenchSelection(win, ownedProject.id, a.sessionId);
  await composer().waitFor();
  const restored = await win.evaluate((id) => window.codeshell.goalGet(id), a.sessionId);
  assert.deepEqual(restored, { ok: true, goal: null, paused: false });
  await status.hover();
  await win
    .getByText(a.goalLifecycle.config.objective, { exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(await win.locator('[data-status-popover="true"]:visible').count(), 0);
  assert.equal(await win.getByText(a.goalLifecycle.config.objective, { exact: true }).count(), 0);
  const reloadedControls = await controls();
  const reloadedComposerValue = await composer().inputValue();
  assert.deepEqual(await readFile(sessionFile(a.sessionId, "state.json")), afterBytes);
  assert.deepEqual(await readFile(sessionFile(b.sessionId, "state.json")), before.b);
  assert.deepEqual(
    await readFile(sessionFile(b.sessionId, "transcript.jsonl")),
    before.bTranscript,
  );
  assert.deepEqual(
    await readFile(sessionFile(a.sessionId, "transcript.jsonl")),
    before.aTranscript,
  );
  await assertGuard();
  await win.evaluate((cwd) => window.codeshell.setTrust(cwd, "untrusted"), projectPath);
  await viewOnly();
  receipt.goalDeleteAcceptance = {
    status: "ui-and-disk-verified",
    required: true,
    operations: 1,
    actualMainPid: active.child.pid,
    sessionId: a.sessionId,
    goalId: goalConfig.goalId,
    expectedRevision: goalConfig.revision,
    terminal: after.goalLifecycle,
    stateRevision: { before: a.stateRevision, after: after.stateRevision },
    businessFields,
    beforeStateSHA256: hash(before.a),
    afterStateSHA256: hash(await readFile(sessionFile(a.sessionId, "state.json"))),
    unaffectedBStateSHA256: hash(before.b),
    unaffectedBTranscriptSHA256: hash(before.bTranscript),
    unaffectedATranscriptSHA256: hash(before.aTranscript),
    controls: { before: beforeControls, afterDelete: afterDeleteControls },
    draft: { before: beforeDeleteDraft, afterDelete: afterDeleteDraft },
    reloadGoal: restored,
    reloadedControls,
    reloadedComposerValue,
    boundary:
      "Real Delete click, preload, original no-child Goal fallback and SessionManager CAS; synthetic paused owned A/B only. Nonempty draft equality is before/after deletion in one renderer; reload proves durable Goal absence, not cross-reload draft persistence. No active run, Engine or model.",
  };
}
async function launch() {
  stage = `cold Main ${processes.length + 1}: launch`;
  const processProof = { cycle: processes.length + 1, logs: { stdout: "", stderr: "" } };
  processes.push(processProof);
  active = { proof: processProof };
  const executable = await realpath(createRequire(import.meta.url)("electron"));
  const originalSpawn = children.spawn;
  children.spawn = function (command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (command === executable && options?.env?.HOME === isolated.home) {
      assert.equal(active.child, undefined, "Exactly one owned Main may be captured per launch");
      active.child = child;
      active.closed = new Promise((done) =>
        child.once("close", (code, signal) => done({ code, signal })),
      );
      child.once("error", () => observerFailures.push("Owned Electron spawn error"));
      for (const stream of ["stdout", "stderr"])
        child[stream]?.on("data", (chunk) => {
          processProof.logs[stream] = (processProof.logs[stream] + chunk).slice(-1024 * 1024);
        });
      active.monitor = watchElectronTestProcess(child, {
        timeoutMs: 180_000,
        reportFailure: (message) => observerFailures.push(message),
      });
    }
    return child;
  };
  syncBuiltinESMExports();
  try {
    app = await launchCodeShellElectron(
      { appDir, ...isolated, mainEntry: fixture.mainEntry, env: fixture.env },
      {
        reportFailure: (message) => observerFailures.push(message),
        watch: (child) => {
          assert.equal(child, active.child, "Harness must reuse this exact early Main custody");
          return active.monitor;
        },
        // Playwright otherwise forces light and hides nativeTheme media updates.
        launch: async (options) =>
          (await import("playwright"))._electron.launch({
            ...options,
            colorScheme: null,
          }),
      },
    );
  } finally {
    children.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  assert.equal(active.child, app.process(), "Early watcher must bind this Main");
  processProof.pid = active.child.pid;
  stage = `cold Main ${processProof.cycle}: renderer ready`;
  await findCodeShellWindow(app);
  win = app.windows().find((page) => {
    const url = new URL(page.url());
    return url.pathname.endsWith("/renderer/index.html") && !url.searchParams.has("popout");
  });
  assert.ok(win, "Actual workbench renderer must exist");
  assert.equal(
    new URL(win.url()).pathname,
    new URL(pathToFileURL(join(appDir, "out/renderer/index.html"))).pathname,
  );
  await observe(win);
  stage = `cold Main ${processProof.cycle}: runtime metadata`;
  processProof.runtime = await app.evaluate(({ app, nativeTheme }) => ({
    appPath: app.getAppPath(),
    userData: app.getPath("userData"),
    platform: process.platform,
    arch: process.arch,
    nativeSource: nativeTheme.themeSource,
  }));
  assert.equal(processProof.runtime.appPath, appDir);
  assert.equal(processProof.runtime.userData, isolated.userDataDir);
  assert.equal(processProof.runtime.nativeSource, "light");
  stage = `cold Main ${processProof.cycle}: confinement`;
  processProof.confinement = await fixture.assertWorker(app, { requireWorker: false });
  assert.equal(processProof.confinement.workerCreated, false);
  await win.evaluate(() =>
    window.codeshell.onDesktopHostStatus((state) => {
      window.__fixtureHostStatus = state;
    }),
  );
  await win.waitForFunction(() => window.__fixtureHostStatus === "ready");
  await assertGuard();
  await win.setViewportSize({ width: 1440, height: 960 });
  stage = `cold Main ${processProof.cycle}: owned project read-only navigation`;
  await viewOnly();
  const back = win.getByRole("button", { name: /^(返回应用|Back to app)$/ });
  // Both restarts restore the Appearance page that was open at the previous quit.
  if (processProof.cycle > 1) await back.click();
  await expandSidebar(win);
  await win
    .locator("aside")
    .getByRole("button", { name: "Owned preference project", exact: true })
    .click();
  await viewOnly();
  stage = `cold Main ${processProof.cycle}: General settings`;
  await general();
}
async function close() {
  const resource = active;
  const application = app;
  active = app = win = undefined;
  if (!resource) return;
  try {
    if (application) {
      resource.proof.finalState = await bounded(
        application.evaluate(() => ({ ...globalThis.__preferenceOperations })),
        5_000,
        "Main state unavailable before close",
      );
      await bounded(application.close(), 8_000, "Owned Electron graceful close timed out");
    }
  } catch (error) {
    failures.push({ stage: "close", message: error.message });
  } finally {
    if (resource.monitor) {
      resource.proof.settlement = await resource.monitor.terminate();
      if (resource.proof.settlement.status !== "cleaned")
        failures.push({ stage: "cleanup", message: "Owned Main exit is unproven" });
      else {
        try {
          assert.equal(resource.proof.settlement.remainingCount, 0);
          assert.deepEqual(resource.proof.settlement.remaining, []);
          assert.equal(resource.proof.settlement.queryFailed, false);
          resource.proof.exit = await bounded(
            resource.closed,
            3_000,
            "Main close event unavailable",
          );
          assert.deepEqual(resource.proof.exit, { code: 0, signal: null });
          resource.proof.windowsTransport = assertSourceElectronTransportSettled(resource.child);
        } catch (error) {
          failures.push({ stage: "close", message: error.message });
        }
      }
    } else
      failures.push({ stage: "cleanup", message: "Owned Main identity was never established" });
    if (resource.proof.settlement?.status !== "cleaned") {
      resource.child?.unref();
      resource.child?.stdout?.unref?.();
      resource.child?.stderr?.unref?.();
    }
  }
}
try {
  const bundle = (await readdir(join(appDir, "out/renderer/assets"))).find((file) =>
    /^SettingsPage-.*\.js$/.test(file),
  );
  assert.ok(bundle, "Own compiled SettingsPage is required");
  const rendererHTML = await readFile(join(appDir, "out/renderer/index.html"), "utf8");
  const entryScripts = [
    ...rendererHTML.matchAll(/<script\b[^>]*\bsrc="\.\/assets\/([\w-]+\.js)"/g),
  ];
  assert.equal(entryScripts.length, 1, "Expected a single local renderer entry script");
  const rendererEntry = entryScripts[0][1];
  receipt.build = {
    sourceHead: children
      .execFileSync("git", ["rev-parse", "HEAD"], { cwd: appDir, encoding: "utf8", timeout: 5_000 })
      .trim(),
    fixtureSHA256: hash(await readFile(fileURLToPath(import.meta.url))),
    goalDeleteHelperSHA256: hash(
      await readFile(new URL("./preference-goal-delete-acceptance.mjs", import.meta.url)),
    ),
    mainSHA256: hash(await readFile(join(appDir, "out/main/index.mjs"))),
    preloadSHA256: hash(await readFile(join(appDir, "out/preload/index.cjs"))),
    rendererHTMLSHA256: hash(rendererHTML),
    rendererEntrySHA256: hash(await readFile(join(appDir, "out/renderer/assets", rendererEntry))),
    settingsBundleSHA256: hash(await readFile(join(appDir, "out/renderer/assets", bundle))),
  };
  await seedViewOnlyWorkbench(isolated, [project]);
  await write(join(isolated.codeShellHome, "settings.json"), { autoUpdates: false });
  await write(join(isolated.codeShellHome, "desktop/recents.json"), [
    { path: project, name: "Owned preference project", lastOpenedAt: Date.now() },
  ]);
  const guard = join(isolated.home, "preference-guard.mjs");
  await write(
    guard,
    `
import children from "node:child_process";
import http from "node:http";
import https from "node:https";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
await import(${JSON.stringify(new URL("./runtime-cost-gui-guard.mjs", import.meta.url).href)});
const state = globalThis.__preferenceOperations = { networkAttempts:0, forbiddenWorkers:0, coreTurnAttempts:0, cryptoAttempts:0, newWindows:0, nativeThemeEvents:[], rendererLoads:[] };
const attempt = kind => appendFileSync(${JSON.stringify(join(isolated.home, "denied-attempts.jsonl"))}, JSON.stringify({pid:process.pid, kind}) + "\\n", {mode:0o600});
const deny = () => { state.networkAttempts++; attempt("network"); throw new Error("Preference fixture denies network"); };
globalThis.fetch = deny;
for (const transport of [http, https]) { transport.request = deny; transport.get = deny; }
const spawn = children.spawn;
children.spawn = function (command, args, options) {
  if (args?.some(argument => String(argument).includes("agent-server-stdio"))) {
    state.forbiddenWorkers++; attempt("worker"); throw new Error("Preference fixture forbids Engine workers");
  }
  return spawn.call(this, command, args, options);
};
syncBuiltinESMExports();
if (process.type === "browser") {
const { app, BrowserWindow, ipcMain, MessageChannelMain, nativeTheme, net, safeStorage } = await import("electron");
const loadFile = BrowserWindow.prototype.loadFile;
BrowserWindow.prototype.loadFile = function (file, ...args) {
  state.rendererLoads.push({windowId:this.id, file});
  return loadFile.call(this, file, ...args);
};
for (const name of ["isEncryptionAvailable", "getSelectedStorageBackend", "encryptString", "decryptString"])
  if (typeof safeStorage[name] === "function") safeStorage[name] = () => { state.cryptoAttempts++; attempt("crypto"); throw new Error("Preference fixture forbids native crypto"); };
net.request = deny; net.fetch = deny;
app.on("web-contents-created", (_event, contents) => contents.session.webRequest.onBeforeRequest({ urls:["http://*/*", "https://*/*"] }, (_details, done) => { state.networkAttempts++; attempt("network"); done({cancel:true}); }));
nativeTheme.themeSource = "light";
nativeTheme.on("updated", () => state.nativeThemeEvents.push({ source:nativeTheme.themeSource, dark:nativeTheme.shouldUseDarkColors }));
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => handle(channel, channel !== "window:new" ? listener : async (...args) => { state.newWindows++; return listener(...args); });
const on = ipcMain.on.bind(ipcMain);
ipcMain.on = (channel, listener) => on(channel, channel !== "agent:msg" ? listener : (event, line) => {
  let request;
  try { request = JSON.parse(line); } catch { return listener(event, line); }
  if (request?.method === "agent/run") { state.coreTurnAttempts++; attempt("core-turn"); throw new Error("Preference fixture forbids Core turns"); }
  return listener(event, line);
});
${preferenceGoalDeleteGuardSource(goalConfig)}
}
`,
  );
  fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: "http://127.0.0.1:9",
    guardModule: pathToFileURL(guard).href,
  });
  fixture.env.CODESHELL_COST_GUI_GUARD_LOG = join(isolated.home, "cost-gui-guard.jsonl");
  await launch();
  assert.deepEqual(
    {
      language: (await current()).language,
      mode: (await current()).mode,
      dark: (await current()).dark,
    },
    { language: null, mode: null, dark: false },
  );
  await operation(
    "General English selection synchronizes the existing production second window",
    async () => {
      const opened = app.waitForEvent("window", { timeout: 15_000 });
      opened.catch(() => {});
      await win.getByRole("button", { name: /^(返回应用|Back to app)$/ }).click();
      await win.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const palette = win.getByRole("dialog", { name: /^(命令面板|Command palette)$/ });
      await palette.getByRole("option", { name: /新窗口|New window/ }).click();
      const other = await opened;
      await other.waitForURL(win.url());
      assert.equal(other.url(), win.url());
      await observe(other);
      await viewOnly(other);
      await general(other);
      await general();
      const nativeWindows = await app.evaluate(
        ({ BrowserWindow, session }, url) =>
          BrowserWindow.getAllWindows()
            .filter((item) => item.webContents.getURL() === url)
            .map((item) => {
              const preferences = item.webContents.getLastWebPreferences();
              return {
                id: item.id,
                defaultSession: item.webContents.session === session.defaultSession,
                contextIsolation: preferences.contextIsolation,
                nodeIntegration: preferences.nodeIntegration,
                sandbox: preferences.sandbox,
              };
            }),
        win.url(),
      );
      assert.equal(nativeWindows.length, 2);
      for (const windowProof of nativeWindows) {
        assert.equal(windowProof.defaultSession, true);
        assert.equal(windowProof.contextIsolation, true);
        assert.equal(windowProof.nodeIntegration, false);
        assert.equal(windowProof.sandbox, true);
      }
      const bridges = await Promise.all(
        [win, other].map((page) =>
          page.evaluate(async () => ({
            platform: window.codeshell.platform,
            noRepoCwd: await window.codeshell.noRepoCwd(),
            nodeRequire: typeof window.require,
          })),
        ),
      );
      for (const bridge of bridges) {
        assert.equal(bridge.platform, process.platform);
        assert.equal(bridge.noRepoCwd, join(isolated.codeShellHome, "no-repo"));
        assert.equal(bridge.nodeRequire, "undefined");
      }
      const loads = (await mainState()).rendererLoads;
      assert.ok(
        nativeWindows.every((item) =>
          loads.some(
            (load) =>
              load.windowId === item.id && load.file === join(appDir, "out/renderer/index.html"),
          ),
        ),
      );
      await win.getByRole("button", { name: /^English/ }).click();
      await other.waitForFunction(() =>
        window.__preferenceEvents.storage.some(
          (event) => event.key === "codeshell.uiLanguage" && event.newValue === "en",
        ),
      );
      await english(other);
      await english();
      const state = await current(other);
      assert.equal(
        state.events.storage.filter((event) => event.key === "codeshell.uiLanguage").length,
        1,
      );
      assert.equal(
        (await mainState()).newWindows,
        1,
        "One production New window command must issue one IPC",
      );
      await other.screenshot({ path: join(evidence, "language-second-window.png") });
      return {
        windowCreationIPC: 1,
        nativeStorageEvents: 1,
        selectedEnglish: true,
        nativeWindows,
        productionPreloadBridges: bridges,
        rendererURL: state.url,
        origin: state.origin,
      };
    },
  );
  await operation(
    "Default System to manual Dark survives actual Chromium media changes",
    async () => {
      await appearance();
      await win.locator('[data-theme-mode="system"][aria-pressed="true"]').waitFor();
      await win.locator('[data-theme-mode="dark"]').click();
      await nativeMode("dark");
      const light = await nativeMode("light");
      assert.equal(light.renderer.mode, "dark");
      assert.equal(light.renderer.dark, true);
      assert.equal(
        await win.locator('[data-theme-mode="dark"]').getAttribute("aria-pressed"),
        "true",
      );
      return {
        storedMode: "dark",
        resolvedDark: true,
        actualMediaDark: false,
        mediaEvents: light.renderer.events.media,
      };
    },
  );
  await close();
  assert.deepEqual(failures, []);
  await launch();
  await operation(
    "Cold native process restores English and manual Dark from owned disk",
    async () => {
      await english();
      await appearance();
      await win.locator('[data-theme-mode="dark"][aria-pressed="true"]').waitFor();
      const state = await current();
      assert.equal(state.mode, "dark");
      assert.equal(state.dark, true);
      assert.equal(state.mediaDark, false);
      return { coldNativeProcess: 2, language: state.language, mode: state.mode, dark: state.dark };
    },
  );
  await operation(
    "Manual cold startup to System follows actual nativeTheme dark and light",
    async () => {
      await win.locator('[data-theme-mode="system"]').click();
      const dark = await nativeMode("dark");
      assert.equal(dark.renderer.dark, true);
      const light = await nativeMode("light");
      assert.equal(light.renderer.dark, false);
      assert.equal(light.renderer.mode, "system");
      return {
        storedMode: "system",
        actualMediaEvents: light.renderer.events.media,
        followsBoth: true,
      };
    },
  );
  await operation("Actual renderer reload retains English and System selection", async () => {
    await win.reload();
    await observe(win);
    await general();
    await english();
    await appearance();
    await win.locator('[data-theme-mode="system"][aria-pressed="true"]').waitFor();
    assert.equal((await current()).dark, false);
    return { reloaded: true, language: "en", mode: "system" };
  });
  await close();
  assert.deepEqual(failures, []);
  await launch();
  await operation(
    "Third cold native process restores English and System from owned disk",
    async () => {
      await english();
      await appearance();
      await win.locator('[data-theme-mode="system"][aria-pressed="true"]').waitFor();
      const state = await current();
      assert.equal(state.mode, "system");
      assert.equal(state.dark, false);
      await win.screenshot({ path: join(evidence, "cold-system-restored.png") });
      return { coldNativeProcess: 3, language: state.language, mode: state.mode, dark: state.dark };
    },
  );
  assert.equal(operations.length, 6);
  await deletePausedGoal();
} catch (error) {
  const diagnostic = getElectronKeychainPreflightDiagnostic(error);
  failures.push({
    stage,
    name: error.name,
    message: diagnostic ? "Keychain metadata preflight refused launch" : error.message,
    keychainDiagnostic: diagnostic,
  });
  if (win)
    receipt.failureRendererState = await bounded(
      current(),
      3_000,
      "Renderer state unavailable",
    ).catch(() => null);
  if (win)
    await win.screenshot({ path: join(evidence, "failure.png"), timeout: 3_000 }).catch(() => {});
} finally {
  await close();
  receipt.rendererErrors = rendererErrors.flat().map((error) => error.message);
  if (receipt.rendererErrors.length)
    failures.push({ stage: "renderer", message: "Renderer error before shutdown completed" });
  if (observerFailures.length) failures.push({ stage: "observer", messages: observerFailures });
  for (const processProof of processes) {
    if (
      processProof.finalState?.goalDelete?.pending !== 0 ||
      processProof.finalState?.goalDelete?.failures?.length !== 0
    )
      failures.push({ stage: "goal-delete-final", message: "Goal RPC observation did not settle" });
    for (const stream of ["stdout", "stderr"])
      await write(
        join(evidence, `main-${processProof.cycle}.${stream}.log`),
        processProof.logs[stream],
      );
    delete processProof.logs;
    for (const key of ["networkAttempts", "forbiddenWorkers", "coreTurnAttempts", "cryptoAttempts"])
      if (processProof.finalState?.[key] !== 0)
        failures.push({ stage: "confinement", message: `Final ${key} must be zero` });
  }
  for (const name of ["network-guard.jsonl", "cost-gui-guard.jsonl", "spawned-workers.jsonl"]) {
    const contents = await readFile(join(isolated.home, name), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    await write(join(evidence, name), contents);
  }
  const attempts = await readFile(join(isolated.home, "denied-attempts.jsonl"), "utf8").catch(
    (error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  await write(join(evidence, "denied-attempts.jsonl"), attempts);
  receipt.deniedAttempts = attempts.trim().split("\n").filter(Boolean).map(JSON.parse);
  if (receipt.deniedAttempts.length)
    failures.push({
      stage: "confinement",
      message: "Denied runtime attempt observed before Main exit",
    });
  try {
    const snapshot = processes.at(-1)?.finalState?.goalDelete;
    assert.deepEqual(failures, []);
    assert.equal(receipt.goalDeleteAcceptance.status, "ui-and-disk-verified");
    assert.deepEqual(snapshot.failures, []);
    assert.equal(snapshot.pending, 0);
    const raw = await readFile(goalConfig.ledger, "utf8");
    assert.ok(Buffer.byteLength(raw) <= 128 * 1024);
    const rows = raw.trim().split("\n").filter(Boolean).map(JSON.parse);
    receipt.goalDeleteAcceptance.rpc = reconcilePreferenceGoalLedger(
      goalConfig,
      snapshot.rows,
      rows,
    );
    receipt.goalDeleteAcceptance.ledgerSHA256 = hash(raw);
    assert.ok(
      String(receipt.goalDeleteAcceptance.rpc.deletion.request.id).startsWith("workbench:"),
      "The observed Goal deletion must use the negotiated workbench port",
    );
    receipt.goalDeleteAcceptance.status = "passed";
  } catch (error) {
    receipt.goalDeleteAcceptance.status = "failed";
    failures.push({ stage: "goal-delete-final", message: error.message });
  }
  receipt.failures = failures;
  if (
    !failures.length &&
    receipt.goalDeleteAcceptance.status === "passed" &&
    operations.length === 6 &&
    processes.length === 3 &&
    processes.every(
      (entry) =>
        entry.settlement?.status === "cleaned" &&
        entry.exit?.code === 0 &&
        entry.exit?.signal === null,
    )
  ) {
    try {
      await isolated.cleanup();
      receipt.privateHomeRemoved = true;
      receipt.status = "passed";
    } catch {
      failures.push({ stage: "cleanup", message: "Private HOME removal failed" });
    }
  }
  await write(join(evidence, "receipt.json"), receipt);
}
console.log(
  JSON.stringify({
    status: receipt.status,
    evidence,
    scenarios: operations.length,
    goalDelete: receipt.goalDeleteAcceptance.status,
    privateHomeRemoved: receipt.privateHomeRemoved,
  }),
);
assert.equal(
  receipt.status,
  "passed",
  "Native preference operations failed; evidence/private HOME retained",
);
