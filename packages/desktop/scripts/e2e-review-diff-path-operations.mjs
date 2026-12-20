/* Actual production Main/Review service/preload/renderer against owned Git.
 * Observes actual review/diff replies before forwarding them to the workbench.
 * Run with run-isolated-node-smoke.mjs --evidence-dir <new outside directory>. */
/* global window */
import assert from "node:assert/strict";
import children from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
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
  seedWorkbenchSessions,
} from "./electron-harness.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { watchElectronTestProcess } from "./electron-test-watchdog.mjs";
import { createReviewOperationDiagnostics } from "./review-operation-diagnostics.mjs";

assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.CODE_SHELL_TEST_HOME, join(process.env.HOME, ".code-shell"));
assert.equal(process.argv.length, 4);
assert.equal(process.argv[2], "--evidence-dir");
const requestedEvidence = resolve(process.argv[3]);
const evidence = join(await realpath(dirname(requestedEvidence)), basename(requestedEvidence));
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = await realpath(resolve(appDir, "../.."));
const outside = relative(repo, evidence);
assert.ok(
  outside === ".." || outside.startsWith(`..${sep}`) || isAbsolute(outside),
  "Evidence must be outside the checkout",
);
const outerHome = await realpath(process.env.HOME);
const outsideHome = relative(outerHome, evidence);
assert.ok(
  outsideHome === ".." || outsideHome.startsWith(`..${sep}`) || isAbsolute(outsideHome),
  "Evidence must be outside the outer HOME",
);
await mkdir(evidence, { mode: 0o700 });
const diagnostics = createReviewOperationDiagnostics({ evidence, ownedRoots: [repo, evidence] });
diagnostics.phase("review-fixture-init");
const isolated = await makeIsolatedElectronHome("codeshell-review-diff-native-").catch((error) => {
  diagnostics.error(error);
  throw error;
});
const privateRelative = relative(outerHome, isolated.home);
assert.ok(
  privateRelative === ".." || privateRelative.startsWith(`..${sep}`) || isAbsolute(privateRelative),
  "Private native HOME must survive the outer runner on failure",
);
const projectPath = join(isolated.home, "owned-review-repo");
const sessionId = "owned-review-session",
  title = "Owned Review conversation";
const put = async (file, data) => {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, typeof data === "string" ? data : JSON.stringify(data, null, 2), {
    mode: 0o600,
  });
};
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const failures = [],
  operations = [],
  observerFailures = [],
  rendererErrors = [];
const report = {
  fixture: "real-review-diff-paths",
  status: "failed",
  evidence,
  privateHome: isolated.home,
  privateHomeRemoved: false,
  operations,
  failures,
  boundary:
    "Actual compiled Main, session-authorized Review Host service, preload, diff parser and file panel. Owned Git/files only; no model, worker, native crypto, OS open or account use. Not an OS socket sandbox.",
};
let app, win, monitor, captured, processClosed, fixture;
const git = (...args) =>
  children.execFileSync(
    "git",
    [
      "-c",
      `core.hooksPath=${join(projectPath, "absent-hooks")}`,
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: projectPath, encoding: "utf8", timeout: 5000 },
  );
const files = {
  "sample.txt": "++ after\ncontext\n",
  "normal.txt": "new-normal\n",
  "中文.txt": "new-Chinese-owned\n",
  "new.txt": "owned rename body\n",
};
const modeFile = "mode file.txt";
const modeContents = "owned mode-only preview\nunchanged bytes\n";
const binaryFile = "二进制.bin";
const binaryBefore = Buffer.from([0, 1, 2, 3]);
const binaryAfter = Buffer.from([0, 1, 2, 4]);
async function openPanel(kind) {
  const toggle = win.locator('[data-panel-action="toggle"]');
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const slot = win.locator(`[data-panel-id="${kind}"]`);
  if (await slot.count())
    await win.locator(`[id="${await slot.getAttribute("aria-labelledby")}"]`).click();
  else {
    await win.locator('[data-panel-action="new-tab"]').click();
    await win.locator(`[data-panel-menu-kind="${kind}"]`).click();
  }
  const panel = win.locator(`[data-panel-id="${kind}"][data-panel-active="true"]`);
  await panel.waitFor();
  return panel;
}
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
try {
  diagnostics.phase("review-git-setup");
  await mkdir(projectPath, { mode: 0o700 });
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Owned Review fixture");
  git("config", "user.email", "review@example.invalid");
  git("config", "core.quotePath", "true");
  for (const [name, content] of Object.entries({
    "sample.txt": "-- before\ncontext\n",
    "normal.txt": "old-normal\n",
    "中文.txt": "old-Chinese-owned\n",
    "old.txt": "owned rename body\n",
  }))
    await put(join(projectPath, name), content);
  await put(join(projectPath, modeFile), modeContents);
  await writeFile(join(projectPath, binaryFile), binaryBefore, { mode: 0o600 });
  git("add", ".");
  git("commit", "--quiet", "-m", "Owned Review baseline");
  await rename(join(projectPath, "old.txt"), join(projectPath, "new.txt"));
  for (const [name, content] of Object.entries(files)) await put(join(projectPath, name), content);
  await writeFile(join(projectPath, binaryFile), binaryAfter);
  git("add", "--all");
  // Index mode works on Windows too; the working-tree file bytes remain unchanged.
  git("update-index", "--chmod=+x", "--", modeFile);
  await put(
    join(evidence, "owned-git.diff"),
    git("diff", "--cached", "--no-ext-diff", "--find-renames"),
  );
  const modePatch = git("diff", "--cached", "--no-ext-diff", "--", modeFile);
  const binaryPatch = git("diff", "--cached", "--no-ext-diff", "--", binaryFile);
  assert.equal(
    modePatch,
    `diff --git a/${modeFile} b/${modeFile}\nold mode 100644\nnew mode 100755\n`,
  );
  assert.ok(binaryPatch.startsWith("diff --git "));
  assert.match(binaryPatch, /\nBinary files .* differ\n$/);
  for (const patch of [modePatch, binaryPatch]) assert.doesNotMatch(patch, /^(?:--- |\+\+\+ |@@)/m);
  report.headerOnlyGit = {
    mode: { path: modeFile, patch: modePatch },
    binary: { path: binaryFile, patch: binaryPatch },
  };
  await put(join(isolated.codeShellHome, "settings.json"), { autoUpdates: false });
  // Both scopes are view-only for this read-only Review fixture, including the first
  // no-project workbench shown while the recent repository is being registered.
  await put(join(isolated.codeShellHome, "desktop/trust.json"), {
    [join(isolated.codeShellHome, "no-repo")]: "untrusted",
    [projectPath]: "untrusted",
  });
  await put(join(isolated.codeShellHome, "desktop/recents.json"), [
    { path: projectPath, name: "Owned Review repository", lastOpenedAt: Date.now() },
  ]);
  diagnostics.phase("review-guard-setup");
  const guard = join(isolated.home, "review-guard.mjs");
  await put(
    guard,
    `
import children from "node:child_process";
import http from "node:http"; import https from "node:https";
import {appendFileSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
await import(${JSON.stringify(new URL("./runtime-cost-gui-guard.mjs", import.meta.url).href)});
const attempts = ${JSON.stringify(join(isolated.home, "denied-attempts.jsonl"))};
const deny = kind => { appendFileSync(attempts, JSON.stringify({pid:process.pid,kind}) + "\\n", {mode:0o600}); throw Error("Owned Review fixture denied " + kind); };
globalThis.fetch = () => deny("network");
for(const transport of [http,https]) for(const name of ["get","request"]) transport[name] = () => deny("network");
const spawn = children.spawn;
children.spawn = function(command,args,options) { if(args?.some(arg=>String(arg).includes("agent-server-stdio"))) return deny("worker"); return spawn.call(this,command,args,options); };
syncBuiltinESMExports();
if (process.type === "utility") {
  const { observeReviewPort } = await import(${JSON.stringify(new URL("./review-host-observer.mjs", import.meta.url).href)});
  observeReviewPort(process.parentPort, {
    method: "review/diff",
    observe: ({sessionId,request}, {result,error}) => {
      appendFileSync(${JSON.stringify(join(isolated.home, "actual-review-calls.jsonl"))}, JSON.stringify({sessionId,request,result,error}) + "\\n", {mode:0o600});
    },
    checkAgent: (request) => { if (request.method === "agent/run") deny("core-turn"); },
  });
}
if (process.type === "browser") {
const {app,ipcMain,net,safeStorage,shell} = await import("electron");
net.request = net.fetch = () => deny("network");
for(const name of ["isEncryptionAvailable","getSelectedStorageBackend","encryptString","decryptString"]) if(typeof safeStorage[name]==="function") safeStorage[name] = () => deny("crypto");
for(const name of ["openPath","openExternal","showItemInFolder"]) shell[name] = () => deny("OS-open");
app.on("web-contents-created",(_event,contents)=>contents.session.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},()=>deny("network")));
const on=ipcMain.on.bind(ipcMain);
ipcMain.on=(channel,listener)=>on(channel,channel!=="agent:msg"?listener:(event,line)=>{let request;try{request=JSON.parse(line);}catch{return listener(event,line);}if(request?.method==="agent/run")return deny("core-turn");return listener(event,line);});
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
  report.build = {
    sourceHead: children
      .execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })
      .trim(),
    sourceDirty:
      children
        .execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
          cwd: repo,
          encoding: "utf8",
        })
        .trim() !== "",
    fixtureSHA256: hash(await readFile(fileURLToPath(import.meta.url))),
    parserSHA256: hash(await readFile(join(appDir, "src/renderer/diff/parseUnifiedDiff.ts"))),
    mainSHA256: hash(await readFile(join(appDir, "out/main/index.mjs"))),
    preloadSHA256: hash(await readFile(join(appDir, "out/preload/index.cjs"))),
    rendererHTMLSHA256: hash(await readFile(join(appDir, "out/renderer/index.html"))),
  };
  diagnostics.provenance({
    ...report.build,
    platform: process.platform,
    arch: process.arch,
    privateHome: isolated.home,
  });
  const executable = await realpath(createRequire(import.meta.url)("electron"));
  const originalSpawn = children.spawn;
  children.spawn = function (command, args, options) {
    const child = originalSpawn.call(this, command, args, options);
    if (command === executable && options?.env?.HOME === isolated.home) {
      assert.equal(captured, undefined);
      captured = child;
      diagnostics.observeChild(child);
      processClosed = new Promise((done) =>
        child.once("close", (code, signal) => done({ code, signal })),
      );
      child.once("error", (error) => {
        diagnostics.error(error, child);
        observerFailures.push("Owned Electron spawn error");
      });
      monitor = watchElectronTestProcess(child, {
        timeoutMs: 120000,
        reportFailure: (message) => {
          diagnostics.error(new Error(message), child);
          observerFailures.push(message);
        },
        signalProcess: (pid, signal) => {
          diagnostics.signal(pid, signal);
          process.kill(pid, signal);
        },
      });
    }
    return child;
  };
  syncBuiltinESMExports();
  try {
    diagnostics.phase("review-launch");
    app = await launchCodeShellElectron(
      { appDir, ...isolated, mainEntry: fixture.mainEntry, env: fixture.env },
      {
        diagnostics,
        reportFailure: (message) => observerFailures.push(message),
        watch: (child) => {
          assert.equal(child, captured, "Harness must reuse this exact early Main custody");
          return monitor;
        },
      },
    );
  } finally {
    children.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  assert.equal(captured, app.process());
  diagnostics.phase("review-find-renderer");
  win = await findCodeShellWindow(app);
  win.setDefaultTimeout(10000);
  rendererErrors.push(captureRendererErrors(win));
  await win.setViewportSize({ width: 1440, height: 960 });
  await win.getByText("Owned Review repository", { exact: true }).first().click();
  diagnostics.phase("review-session-seed");
  const project = await win.evaluate(
    async (path) =>
      (await window.codeshell.projectRegistry.list()).find((project) =>
        project.roots.some((root) => root.path === path),
      ),
    projectPath,
  );
  assert.ok(project?.id);
  await put(join(isolated.codeShellHome, "sessions", sessionId, "state.json"), {
    sessionId,
    title,
    cwd: projectPath,
    project: { projectId: project.id, mainRootId: project.primaryRootId },
    origin: "desktop",
    kind: "work",
    parentSessionId: null,
    status: "completed",
    startedAt: Date.now(),
  });
  await put(
    join(isolated.codeShellHome, "sessions", sessionId, "transcript.jsonl"),
    JSON.stringify({
      id: "owned-message",
      timestamp: Date.now(),
      turnNumber: 1,
      type: "message",
      data: { role: "user", content: title },
    }) + "\n",
  );
  await seedWorkbenchSessions(win, {
    [project.id]: {
      sessions: [
        {
          id: sessionId,
          engineSessionId: sessionId,
          title,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      activeSessionId: null,
    },
  });
  await win.reload();
  await expandSidebar(win);
  await win.getByRole("button", { name: title, exact: true }).click();
  report.confinement = await fixture.assertWorker(app, { requireWorker: false });
  assert.equal(report.confinement.workerCreated, false);
  diagnostics.phase("review-ui-operations");
  let review = await openPanel("review");
  const scopeTrigger = review.getByRole("button", {
    name: /^(选择审查范围|Choose review scope)$/,
    includeHidden: true,
  });
  await scopeTrigger.click();
  const scopeMenuId = await scopeTrigger.getAttribute("aria-controls");
  assert.ok(scopeMenuId, "Opened Review scope menu must expose its content identity");
  const scopeMenu = win.locator(`[id=${JSON.stringify(scopeMenuId)}]`);
  await scopeMenu.getByRole("menuitem", { name: /^(已暂存|Staged)$/ }).click();
  await scopeMenu.waitFor({ state: "hidden" });
  // The menu closes before the staged Git response replaces the working-tree panel.
  await review.getByText("new-normal", { exact: true }).waitFor();
  const fileSection = (name) =>
    review.locator("[data-diff-file]").filter({
      has: win.locator(`[data-review-path][title=${JSON.stringify(name)}]`),
    });
  report.cards = [];
  for (const name of [...Object.keys(files), modeFile, binaryFile]) {
    const section = fileSection(name);
    const toggle = section.getByRole("button", { expanded: false });
    await section.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
    if (await toggle.count()) await toggle.click();
    const heading = section.getByRole("button", { expanded: true });
    const noText = section.locator("[data-diff-no-text]");
    const rows = section.locator("[data-line][data-line-type]");
    if ([modeFile, binaryFile, "new.txt"].includes(name)) await noText.waitFor();
    else await rows.first().waitFor();
    report.cards.push({
      title: await section.locator("[data-review-path]").getAttribute("title"),
      header: await heading.innerText(),
      added: await heading.getByText(/^\+\d+$/).textContent(),
      removed: await heading.getByText(/^−\d+$/).textContent(),
      noText: await noText.isVisible(),
      rows: await rows.evaluateAll((lines) =>
        lines.map((line) => ({
          type: line.dataset.lineType,
          line: line.dataset.line,
          alternate: line.dataset.altLine,
          text: line.textContent,
        })),
      ),
    });
  }
  for (const [name, expected] of Object.entries(files)) {
    const card = report.cards.find((card) => card.title === name);
    const correct =
      !!card &&
      (name === "new.txt"
        ? /重命名|Renamed/.test(card.header) && card.noText
        : card.added === "+1" &&
          card.removed === "−1" &&
          card.rows.some(
            (row) =>
              row.type === "change-addition" &&
              row.line === "1" &&
              row.text === expected.trimEnd().split("\n")[0],
          ));
    operations.push({
      action: `Review staged ${name} preserves path and actual Git changes`,
      correct,
      card: card ?? null,
    });
    diagnostics.caseCompleted(operations.at(-1).action, operations.length);
    if (!correct) failures.push({ message: `Review did not preserve ${name}` });
  }
  const sample = report.cards.find((card) => card.title === "sample.txt");
  if (
    sample &&
    !sample.rows.some(
      (row) => row.type === "change-deletion" && row.line === "1" && row.text === "-- before",
    )
  )
    failures.push({ message: "Header-like deleted content disappeared from Review" });
  if (
    sample &&
    !sample.rows.some(
      (row) =>
        row.type === "context" &&
        row.line === "2" &&
        row.alternate === "2" &&
        row.text === "context",
    )
  )
    failures.push({ message: "Header-like content shifted context line numbers" });
  await win.screenshot({ path: join(evidence, "review-staged.png") });
  await win.evaluate(() => {
    window.__ownedReviewOpen = [];
    window.addEventListener("codeshell:open-file", (event) =>
      window.__ownedReviewOpen.push(event.detail),
    );
  });
  for (const name of ["normal.txt", "sample.txt", "中文.txt", "new.txt"]) {
    review = await openPanel("review");
    await fileSection(name)
      .getByRole("button", { name: /^(打开文件|Open file)$/ })
      .click();
    const panel = win.locator('[data-panel-id="files"][data-panel-active="true"]');
    await panel.waitFor();
    const previewLines = [];
    for (const line of files[name].trimEnd().split("\n")) {
      // The production text preview renders each line as a separate row.
      const renderedLine = panel.getByText(line, { exact: true });
      await renderedLine.waitFor();
      previewLines.push(await renderedLine.textContent());
    }
    assert.deepEqual(previewLines, files[name].trimEnd().split("\n"));
    const opened = await win.evaluate(() => window.__ownedReviewOpen.at(-1));
    assert.equal(opened.path, join(projectPath, name));
    assert.equal(await readFile(join(projectPath, name), "utf8"), files[name]);
    operations.push({
      action: `Review open ${name} reaches actual file preview`,
      opened,
      previewLines,
      actualBytesSHA256: hash(await readFile(join(projectPath, name))),
    });
    diagnostics.caseCompleted(operations.at(-1).action, operations.length);
  }
  for (const name of [modeFile, binaryFile]) {
    const card = report.cards.find((card) => card.title === name);
    const correct =
      !!card &&
      card.header.includes(name) &&
      card.added === "+0" &&
      card.removed === "−0" &&
      card.noText &&
      !card.rows.length;
    operations.push({
      action: `Review staged header-only ${name} preserves complete title and path`,
      correct,
      card: card ?? null,
    });
    diagnostics.caseCompleted(operations.at(-1).action, operations.length);
    if (!correct) failures.push({ message: `Header-only Review did not preserve ${name}` });
  }
  review = await openPanel("review");
  await fileSection(modeFile)
    .getByRole("button", { name: /^(打开文件|Open file)$/ })
    .click();
  const modePanel = win.locator('[data-panel-id="files"][data-panel-active="true"]');
  await modePanel.waitFor();
  const modePreviewLines = [];
  for (const line of modeContents.trimEnd().split("\n")) {
    const renderedLine = modePanel.getByText(line, { exact: true });
    await renderedLine.waitFor();
    modePreviewLines.push(await renderedLine.textContent());
  }
  assert.deepEqual(modePreviewLines, modeContents.trimEnd().split("\n"));
  const modeOpened = await win.evaluate(() => window.__ownedReviewOpen.at(-1));
  assert.equal(modeOpened.path, join(projectPath, modeFile));
  const modeBytes = await readFile(join(projectPath, modeFile));
  assert.deepEqual(modeBytes, Buffer.from(modeContents));
  operations.push({
    action: `Review open header-only ${modeFile} reaches actual unchanged file preview`,
    opened: modeOpened,
    previewLines: modePreviewLines,
    actualBytesSHA256: hash(modeBytes),
  });
  diagnostics.caseCompleted(operations.at(-1).action, operations.length);
  report.reviewCalls = (await readFile(join(isolated.home, "actual-review-calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.ok(
    report.reviewCalls.some(
      (call) =>
        call.sessionId === sessionId &&
        call.request.kind === "working" &&
        call.request.mode === "staged" &&
        call.result.errors.length === 0 &&
        call.result.repositories.some(
          (repository) =>
            repository.repoRoot === projectPath && repository.diff.includes("rename from old.txt"),
        ),
    ),
  );
  assert.ok(
    report.reviewCalls.some(
      (call) =>
        call.sessionId === sessionId &&
        call.request.kind === "working" &&
        call.request.mode === "staged" &&
        call.result.errors.length === 0 &&
        call.result.repositories.some(
          (repository) =>
            repository.repoRoot === projectPath &&
            repository.diff.includes(modePatch) &&
            repository.diff.includes(binaryPatch),
        ),
    ),
    "Actual Host Review diff must retain both owned header-only Git patches",
  );
  assert.equal(operations.length, 11);
} catch (error) {
  diagnostics.error(error, captured);
  failures.push({ message: error.message, stack: error.stack });
  if (win) {
    report.sessionAtFailure = await bounded(
      win.evaluate(async (id) => {
        const projects = await window.codeshell.projectRegistry.list();
        const pages = await Promise.all(
          projects.map((p) => window.codeshell.sessionV3.listProject(p.id, 64)),
        );
        return {
          sessionIds: pages.flatMap((page) => page?.sessions.map((row) => row.sessionId) ?? []),
          status: await window.codeshell.getReviewStatus(id),
        };
      }, sessionId),
      1500,
      "Session diagnostics timed out",
    ).catch((e) => ({ error: e.message }));
  }
  await win?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
} finally {
  if (failures.length) diagnostics.error(new Error(failures[0].message), captured);
  const cleanup = diagnostics.cleanup(failures.length ? "cycle-error" : "cycle-complete", captured);
  try {
    if (app && monitor) {
      diagnostics.phase("review-graceful-close");
      diagnostics.request(cleanup, "application.close", captured);
      await bounded(app.close(), 8000, "Owned Review close timed out");
      diagnostics.closeReturned(captured);
    }
  } catch (error) {
    diagnostics.error(error, captured);
    failures.push({ stage: "close", message: error.message });
  }
  try {
    diagnostics.phase("review-custody");
    assert.ok(monitor, "Owned Main custody missing");
    diagnostics.request(cleanup, "monitor.terminate", captured);
    report.settlement = await monitor.terminate();
    diagnostics.settled(cleanup, captured);
    assert.equal(report.settlement.status, "cleaned");
    diagnostics.phase("review-main-close");
    report.mainExit = await bounded(processClosed, 3000, "Owned Main exit unavailable");
    assert.deepEqual(report.mainExit, { code: 0, signal: null });
    diagnostics.phase("review-transport");
    report.windowsTransport = assertSourceElectronTransportSettled(captured);
  } catch (error) {
    diagnostics.error(error, captured);
    failures.push({ stage: "custody", message: error.message });
    captured?.unref();
    captured?.stdout?.unref?.();
    captured?.stderr?.unref?.();
  }
  report.rendererErrors = rendererErrors.flat().map((error) => error.message);
  if (report.rendererErrors.length) failures.push({ message: "Renderer errors observed" });
  if (observerFailures.length)
    failures.push({ message: "Custody observer errors", observerFailures });
  diagnostics.phase("review-final-ledgers");
  for (const name of [
    "denied-attempts.jsonl",
    "spawned-workers.jsonl",
    "cost-gui-guard.jsonl",
    "network-guard.jsonl",
  ]) {
    const content = await readFile(join(isolated.home, name), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    await put(join(evidence, name), content);
    if (["denied-attempts.jsonl", "spawned-workers.jsonl"].includes(name) && content.trim())
      failures.push({ message: `Forbidden runtime side effect: ${name}` });
  }
  diagnostics.phase("review-home-cleanup");
  if (diagnostics.hasRecordingFailure())
    failures.push({ message: "Review diagnostic recording failed/truncated" });
  if (!failures.length && report.settlement?.status === "cleaned" && report.mainExit?.code === 0) {
    await isolated.cleanup();
    report.privateHomeRemoved = true;
    report.status = "passed";
  }
  diagnostics.homeRemoved(report.privateHomeRemoved);
  diagnostics.phase("review-final-report");
  if (diagnostics.hasRecordingFailure()) {
    report.status = "failed";
    if (!failures.some((row) => row.message === "Review diagnostic recording failed/truncated"))
      failures.push({ message: "Review diagnostic recording failed/truncated" });
  }
  await put(join(evidence, "receipt.json"), report).catch((error) => {
    diagnostics.error(error, captured);
    throw error;
  });
  diagnostics.finalReportWritten(report.status);
  if (diagnostics.hasRecordingFailure() && report.status === "passed") {
    report.status = "failed";
    failures.push({ message: "Review diagnostic recording failed/truncated" });
    await put(join(evidence, "receipt.json"), report);
    diagnostics.finalReportWritten(report.status);
  }
}
console.log(
  JSON.stringify({ status: report.status, evidence, operations: operations.length, failures }),
);
assert.equal(
  report.status,
  "passed",
  "Review diff regression failed; evidence and private HOME retained",
);
