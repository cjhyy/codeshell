/*
 * Real Electron E2E for the independent Panel App security boundary.
 *
 * The unit suite mocks Electron so it can exercise every bridge branch quickly.
 * This suite boots the packaged renderer/main/preload stack, attaches a real
 * sandboxed <webview>, and proves that an installed app can only reach the
 * scoped Host API. An Agent Plugin fixture is installed separately so this test
 * also proves Panel App updates do not own plugin automation content.
 */
/* global document, window */
import { execFileSync } from "node:child_process";
import { mkdir, readdir, writeFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PanelRuntimeServices } from "@cjhyy/code-shell-server/panels";
import {
  chooseViewOnlyIfPrompted,
  seedViewOnlyWorkbench,
  seedWorkbenchSessions,
  waitForWorkbenchSelection,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  waitForAsyncFunction,
} from "./electron-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(__dirname, "..");
const isolated = await makeIsolatedElectronHome("codeshell-panel-app-e2e-");
const home = await realpath(isolated.home);
const pluginDir = join(home, ".code-shell", "plugins", "panel-e2e");
const panelAppDir = join(home, ".code-shell", "panel-apps", "panel-e2e");
const panelAssetsDir = join(panelAppDir, "app");
const panelSourceDir = join(home, "panel-source");
const panelSourceAssetsDir = join(panelSourceDir, "app");
const projectDir = join(home, "project-e2e");
const consoleFixture = `
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv[2] !== "--project" ||
    process.argv.length !== 4 || realpathSync(process.argv[3]) !== process.cwd() ||
    process.env.CODESHELL_E2E_MOCK_KEYCHAIN || process.env.NODE_OPTIONS)
  throw Error("unexpected terminal environment");
console.log("panel-pty-ready");
const terminal = createInterface({ input: process.stdin });
for await (const command of terminal) {
  if (command === ":quit") break;
  if (command === ":status") console.log("panel-pty-reply");
}
terminal.close();
`;
const installedAt = new Date().toISOString();

let app;
let win;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function installFixture(version, marker, installSnapshot = true) {
  const manifest = {
    schemaVersion: 2,
    id: "panel-e2e",
    version,
    title: { default: "E2E Panel App" },
    entry: "app/index.html",
    icon: "panel",
    placement: "right-dock",
    singleton: true,
    permissions: ["context.session", "context.workspace", "storage"],
    agent: {
      tools: [
        {
          name: "echo_marker",
          description: "Return the fixture marker and provided value.",
          inputSchema: {
            type: "object",
            properties: { value: {} },
          },
          readOnly: true,
        },
      ],
      skills: ["agent/skills/panel-e2e/SKILL.md"],
    },
  };
  const html =
    '<!doctype html><html><body><main id="marker"></main><script src="./app.js"></script></body></html>\n';
  const script = [
    `document.getElementById("marker").textContent = ${JSON.stringify(marker)};`,
    `window.codeshellPanel.registerTool("echo_marker", async (args) => ({ marker: ${JSON.stringify(
      marker,
    )}, value: args.value ?? null }));`,
    `window.wasmProbe = (async () => {
      const response = await fetch("./engine.wasm");
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
      let dynamicEvalDenied = false;
      try { new Function("return 1")(); } catch { dynamicEvalDenied = true; }
      return { answer: instance.exports.answer(), dynamicEvalDenied, mime: response.headers.get("content-type") };
    })();`,
    "",
  ].join("\n");

  await mkdir(join(panelSourceDir, ".codeshell-panel"), { recursive: true });
  await mkdir(panelSourceAssetsDir, { recursive: true });
  await mkdir(join(panelSourceDir, "agent", "skills", "panel-e2e"), { recursive: true });
  await writeFile(
    join(panelSourceDir, ".codeshell-panel", "panel.json"),
    `${JSON.stringify(manifest)}\n`,
  );
  await writeFile(join(panelSourceAssetsDir, "index.html"), html);
  await writeFile(join(panelSourceAssetsDir, "app.js"), script);
  await mkdir(join(panelSourceAssetsDir, "tools"), { recursive: true });
  await writeFile(join(panelSourceAssetsDir, "tools", "console.mjs"), consoleFixture);
  const wasmBytes = Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 10, 1, 6, 97, 110, 115, 119,
    101, 114, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11,
  ]);
  await writeFile(join(panelSourceAssetsDir, "engine.wasm"), wasmBytes);
  await writeFile(
    join(panelSourceDir, "agent", "skills", "panel-e2e", "SKILL.md"),
    "---\nname: panel-e2e\ndescription: E2E Panel App Skill.\n---\n",
  );

  if (installSnapshot) {
    await mkdir(join(panelAppDir, ".codeshell-panel"), { recursive: true });
    await mkdir(panelAssetsDir, { recursive: true });
    await mkdir(join(panelAppDir, "agent", "skills", "panel-e2e"), { recursive: true });
    await writeFile(
      join(panelAppDir, ".codeshell-panel", "panel.json"),
      `${JSON.stringify(manifest)}\n`,
    );
    await writeFile(
      join(panelAppDir, ".cs-panel-app-meta.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        id: "panel-e2e",
        version,
        source: panelSourceDir,
        installedAt,
      })}\n`,
    );
    await writeFile(join(panelAssetsDir, "index.html"), html);
    await writeFile(join(panelAssetsDir, "app.js"), script);
    await mkdir(join(panelAssetsDir, "tools"), { recursive: true });
    await writeFile(join(panelAssetsDir, "tools", "console.mjs"), consoleFixture);
    await writeFile(join(panelAssetsDir, "engine.wasm"), wasmBytes);
    await writeFile(
      join(panelAppDir, "agent", "skills", "panel-e2e", "SKILL.md"),
      "---\nname: panel-e2e\ndescription: E2E Panel App Skill.\n---\n",
    );
    await writeFile(
      join(home, ".code-shell", "panel-apps", "installed.json"),
      `${JSON.stringify({
        version: 1,
        apps: [
          {
            id: "panel-e2e",
            version,
            source: panelSourceDir,
            installedAt,
            lastUpdated: new Date().toISOString(),
          },
        ],
      })}\n`,
    );
  }

  // A separate Agent Plugin owns the automation template.
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, ".cs-meta.json"),
    `${JSON.stringify({
      name: "panel-e2e",
      format: "codex",
      version,
      source: "e2e",
      installedAt: new Date().toISOString(),
    })}\n`,
  );
  await writeFile(
    join(pluginDir, ".cs-plugin-manifest.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      name: "panel-e2e",
      version,
      automations: {
        version: 1,
        templates: [
          {
            id: "daily-review",
            title: { default: "E2E daily review" },
            schedule: "1d",
            prompt: `Review plugin marker ${marker} without changing files.`,
            permissionLevel: "read-only",
            workspace: "current",
          },
        ],
      },
    })}\n`,
  );
  const registryDir = join(home, ".code-shell", "plugins");
  await mkdir(registryDir, { recursive: true });
  await writeFile(
    join(registryDir, "installed_plugins.json"),
    `${JSON.stringify({
      version: 2,
      plugins: {
        "panel-e2e@local": [
          {
            scope: "user",
            installPath: pluginDir,
            version,
            installedAt,
            lastUpdated: new Date().toISOString(),
          },
        ],
      },
    })}\n`,
  );
}

async function descriptor(win, appId = "panel-e2e") {
  const apps = await win.evaluate((cwd) => window.codeshell.listPanelApps(cwd, "en"), projectDir);
  const panel = apps.find((candidate) => candidate.appId === appId);
  assert(panel, `expected installed Panel App '${appId}', got ${apps.length} app(s)`);
  return panel;
}

// A second, non-singleton package checks that auto-open acts once per project,
// even when the app normally permits several independent views.
async function installSecondPanel(win) {
  const path = join(home, "second-source");
  await mkdir(join(path, ".codeshell-panel"), { recursive: true });
  await mkdir(join(path, "app"), { recursive: true });
  await writeFile(
    join(path, ".codeshell-panel", "panel.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "second-panel",
      title: { default: "Second workspace" },
      version: "1.0.0",
      entry: "app/index.html",
      singleton: false,
      placement: "right-dock",
      icon: "panel",
      permissions: ["context.session", "context.workspace"],
    }),
  );
  await writeFile(join(path, "app", "index.html"), "<!doctype html><main>Second workspace</main>");
  const result = await win.evaluate(
    async ({ path, cwd }) => {
      const source = { kind: "dir", path };
      const preview = await window.codeshell.previewLocalPanelApp(source, cwd);
      if (!preview.ok) return preview;
      return window.codeshell.installLocalPanelApp({
        cwd,
        source,
        reviewToken: preview.preview.reviewToken,
      });
    },
    { path, cwd: projectDir },
  );
  assert(result.ok, "second desktop package could not be installed: " + result.error);
}

async function attachPanel(win, panel, prepared) {
  await win.evaluate(({ src, partition }) => {
    document.getElementById("panel-app-e2e")?.remove();
    const view = document.createElement("webview");
    view.id = "panel-app-e2e";
    view.setAttribute("partition", partition);
    view.setAttribute("src", src);
    view.style.width = "640px";
    view.style.height = "480px";
    document.body.appendChild(view);
  }, prepared);
  const view = win.locator("#panel-app-e2e");
  await view.waitFor({ state: "attached" });
  await win.waitForFunction(() => {
    const candidate = document.getElementById("panel-app-e2e");
    return typeof candidate?.getWebContentsId === "function" && candidate.getWebContentsId() > 0;
  });
  const guestId = await view.evaluate((candidate) => candidate.getWebContentsId());
  await win.evaluate(
    ({ guestId: id, appDescriptorId, cwd }) =>
      window.codeshell.bindPanelApp({
        guestId: id,
        appDescriptorId,
        tabId: `tab:${appDescriptorId}`,
        bucket: "panel-app-e2e",
        sessionId: "session-e2e",
        projectPath: cwd,
        cwd,
        visible: true,
        busy: false,
        theme: "dark",
        locale: "en",
      }),
    { guestId, appDescriptorId: panel.id, cwd: projectDir },
  );
  return view;
}

async function execute(view, source) {
  return view.evaluate((candidate, script) => candidate.executeJavaScript(script), source);
}

try {
  await installFixture("1.0.0", "panel-v1");
  await mkdir(join(projectDir, ".code-shell"), { recursive: true });
  await writeFile(
    join(projectDir, ".code-shell", "settings.json"),
    `${JSON.stringify({ panelAppBindings: ["panel-e2e"] })}\n`,
  );
  const desktopStateDirectory = join(home, ".code-shell", "desktop");
  await mkdir(desktopStateDirectory, { recursive: true });
  await seedViewOnlyWorkbench(isolated, [projectDir]);
  await writeFile(
    join(desktopStateDirectory, "recents.json"),
    `${JSON.stringify(
      [{ path: projectDir, name: "project-e2e", lastOpenedAt: Date.now() }],
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  const launch = () =>
    launchCodeShellElectron({
      // Electron's instance lock follows userData, while core's plugin catalog
      // follows HOME. Isolate both so a developer's running CodeShell instance
      // and installed plugins cannot affect this test.
      appDir,
      home,
      userDataDir: isolated.userDataDir,
      env: {
        CODE_SHELL_DISABLE_UPDATE_CHECK: "1",
      },
    });
  app = await launch();
  win = await findCodeShellWindow(app);
  win.on("pageerror", (error) => console.error("renderer pageerror:", error.message));

  await chooseViewOnlyIfPrompted(win, 5_000);
  // The project's own file enables the panel; that counts once the user trusts the project.
  const enabledPanels = () =>
    win.evaluate((cwd) => window.codeshell.listPanelApps(cwd, "en"), projectDir);
  assert((await enabledPanels()).length === 0, "An untrusted project enabled its own panel");
  await win.evaluate(
    (cwd) =>
      new Promise((refreshed, failed) => {
        const stop = window.codeshell.onPanelAppsChanged(() => {
          stop();
          refreshed();
        });
        window.codeshell.setTrust(cwd, "trusted").catch(failed);
      }),
    projectDir,
  );
  assert((await enabledPanels()).length === 1, "Trusting the project did not enable its panel");
  await win.getByText("project-e2e", { exact: true }).click();
  await chooseViewOnlyIfPrompted(win, 5_000);
  const extensionsEntry = win.getByRole("button", { name: /^(扩展|Extensions)$/ });
  await extensionsEntry.waitFor({ state: "visible" });
  await extensionsEntry.click();
  const panelAppsTab = win.getByRole("button", { name: "Panel Apps" });
  await panelAppsTab.waitFor({ state: "visible" });
  await panelAppsTab.click();
  await win
    .getByRole("button", { name: /^(从 GitHub|From GitHub)$/ })
    .waitFor({ state: "visible" });

  const first = await descriptor(win);
  const startup = win.getByRole("switch", { name: /启动时自动打开|Open .* on startup/ });
  await startup.waitFor({ state: "visible" });
  assert(!(await startup.isChecked()), "newly installed panels must default to manual opening");
  await startup.click();
  assert(await startup.isChecked(), "startup preference did not persist");
  await startup.click();
  assert(!(await startup.isChecked()), "startup preference did not turn off");
  const consoleButton = win.getByRole("button", {
    name: /复制常驻 CLI 命令|Copy interactive CLI command/,
  });
  await consoleButton.click();
  await win.getByText(/无法获取命令|Command unavailable/).waitFor({ state: "visible" });
  assert(
    await win.evaluate(
      async (cwd) =>
        window.codeshell.panelConsolePreference(cwd).then(
          () => false,
          () => true,
        ),
      projectDir,
    ),
    "a view-only window read terminal preferences",
  );
  assert(first.agent?.tools[0]?.name === "echo_marker", "Panel App Agent tools were not listed");
  assert(
    first.agent?.skills[0] === "agent/skills/panel-e2e/SKILL.md",
    "Panel App Skill contribution was not listed",
  );
  const firstDetail = await win.evaluate(() => window.codeshell.getPluginDetail("panel-e2e@local"));
  const firstTemplate = firstDetail?.content.automationTemplates[0];
  assert(firstTemplate?.id === "daily-review", "automation template was not inventoried");
  assert(
    /^[a-f0-9]{64}$/.test(firstTemplate.revision),
    "automation template revision was not exposed",
  );
  const createdAutomation = await win.evaluate(
    ({ revision, cwd }) =>
      window.codeshell.createAutomationFromPluginTemplate(
        "panel-e2e@local",
        "daily-review",
        revision,
        cwd,
      ),
    { revision: firstTemplate.revision, cwd: projectDir },
  );
  assert(
    createdAutomation.prompt === "Review plugin marker panel-v1 without changing files.",
    "automation did not copy the reviewed canonical prompt",
  );
  assert(
    createdAutomation.templateSource?.revision === firstTemplate.revision,
    "automation provenance did not retain the reviewed revision",
  );
  const firstPrepared = await win.evaluate(
    ({ id, cwd }) => window.codeshell.preparePanelApp(id, cwd),
    { id: first.id, cwd: projectDir },
  );
  assert(firstPrepared.revision === first.revision, "prepare/list revision mismatch");
  const firstView = await attachPanel(win, first, firstPrepared);

  await waitForAsyncFunction(win, async () => {
    const candidate = document.getElementById("panel-app-e2e");
    if (typeof candidate?.executeJavaScript !== "function") return false;
    return (
      (await candidate.executeJavaScript("document.getElementById('marker')?.textContent")) ===
      "panel-v1"
    );
  });
  const sandbox = await execute(
    firstView,
    `({
      marker: document.getElementById("marker")?.textContent,
      hasBridge: typeof window.codeshellPanel === "object",
      hasProcess: typeof window.process !== "undefined",
      hasRequire: typeof window.require !== "undefined",
      popup: window.open("https://example.com") !== null
    })`,
  );
  assert(sandbox.marker === "panel-v1", "Panel App asset did not load");
  const wasm = await execute(firstView, "window.wasmProbe");
  assert(wasm?.answer === 42, "reviewed package Wasm did not compile in the sandboxed guest");
  assert(wasm?.mime === "application/wasm", "package Wasm MIME was not preserved");
  assert(wasm?.dynamicEvalDenied === true, "Wasm support unexpectedly enabled JavaScript eval");
  assert(sandbox.hasBridge, "scoped preload bridge was not exposed");
  assert(!sandbox.hasProcess && !sandbox.hasRequire, "Node globals escaped into the panel");
  assert(!sandbox.popup, "plugin popup was not denied");
  if (process.platform === "linux") {
    // No media.capture grant: the guest must be rejected before source selection.
    await app.evaluate(({ desktopCapturer }) => {
      globalThis.panelCapturePickerRequests = 0;
      desktopCapturer.getSources = async () => {
        globalThis.panelCapturePickerRequests++;
        return [];
      };
    });
    const result = await firstView.evaluate((guest) => {
      guest.focus();
      return guest.executeJavaScript(
        `navigator.mediaDevices.getDisplayMedia({video: true})
          .then(stream => { stream.getTracks().forEach(track => track.stop()); return "captured"; },
            error => error.name)`,
        true,
      );
    });
    assert(result === "NotAllowedError", `Unreviewed Panel display capture returned ${result}`);
    assert(
      (await app.evaluate(() => globalThis.panelCapturePickerRequests)) === 0,
      "Unreviewed Panel reached the source picker",
    );
  }

  const context = await execute(firstView, "window.codeshellPanel.getContext()");
  assert(context.capabilities?.packageAssets?.hasConsole === true, "missing console hint");
  assert(
    context.capabilities?.packageAssets?.wasm === true,
    "package Wasm capability was not advertised",
  );
  assert(context.sessionId === "session-e2e", "session permission was not scoped correctly");
  assert(context.cwd === projectDir, "workspace permission was not scoped correctly");
  assert(context.trusted === true, "workspace trust must be decided by main");
  assert(context.theme === "dark" && context.locale === "en", "host context was not bound");
  assert(context.apiVersion === 14, "Panel App bridge API v14 was not exposed");
  assert(
    Array.isArray(context.availableMethods) && context.availableMethods.includes("storage.get"),
    "authorized methods were not advertised",
  );
  const resultEnvelope = await execute(
    firstView,
    'window.codeshellPanel.callResult("unsupported.operation", {})',
  );
  assert(
    resultEnvelope.ok === false && resultEnvelope.error.code === "NOT_SUPPORTED",
    "structured error did not survive Electron isolation",
  );
  const agentToolResult = await win.evaluate(
    ({ appDescriptorId }) =>
      window.codeshell.invokePanelAppAgentTool({
        appDescriptorId,
        bucket: "panel-app-e2e",
        toolName: "echo_marker",
        arguments: { value: 42 },
      }),
    { appDescriptorId: first.id },
  );
  assert(
    agentToolResult.marker === "panel-v1" && agentToolResult.value === 42,
    "Panel App Agent tool did not execute through the sandbox bridge",
  );
  await execute(
    firstView,
    'window.codeshellPanel.call("storage.set", { key: "answer", value: 42 })',
  );
  assert(
    (await execute(firstView, 'window.codeshellPanel.call("storage.get", { key: "answer" })')) ===
      42,
    "scoped storage round-trip failed",
  );
  assert(
    context.availableMethods.includes("storage.getSnapshot") &&
      context.availableMethods.includes("storage.compareAndSet"),
    "versioned storage was not advertised",
  );
  const webStorage = new PanelRuntimeServices({ dataDir: isolated.userDataDir });
  const webScope = {
    appId: "panel-e2e",
    cwd: projectDir,
    projectPath: projectDir,
    permissions: ["storage"],
    isAuthorized: async () => true,
  };
  const desktopStorage = (method, params) =>
    execute(
      firstView,
      `window.codeshellPanel.call(${JSON.stringify(method)}, ${JSON.stringify(params)})`,
    );
  const before = await desktopStorage("storage.getSnapshot", { key: "shared-draft" });
  assert(before.revision === null, "new document unexpectedly existed");
  const webSaved = await webStorage.call(webScope, "storage.compareAndSet", {
    key: "shared-draft",
    expectedRevision: null,
    value: "saved from remote Host",
  });
  const conflict = await desktopStorage("storage.compareAndSet", {
    key: "shared-draft",
    expectedRevision: before.revision,
    value: "stale desktop edit",
  });
  assert(
    !conflict.updated && conflict.snapshot.revision === webSaved.snapshot.revision,
    "Desktop failed to detect the remote Host edit",
  );
  const large = "x".repeat(180 * 1024);
  const next = await desktopStorage("storage.compareAndSet", {
    key: "shared-draft",
    expectedRevision: conflict.snapshot.revision,
    value: large,
  });
  assert(
    next.updated && next.snapshot.value.length === large.length,
    "versioned storage protocol limits rejected an in-quota document",
  );
  assert(
    (await webStorage.call(webScope, "storage.getSnapshot", { key: "shared-draft" })).revision ===
      next.snapshot.revision,
    "Desktop and Web disagree about the saved revision",
  );
  for (let index = 0; index < 4; index++) {
    const params = { key: `race-${index}`, expectedRevision: null };
    const results = await Promise.all([
      desktopStorage("storage.compareAndSet", { ...params, value: "desktop" }),
      webStorage.call(webScope, "storage.compareAndSet", { ...params, value: "web" }),
    ]);
    assert(
      results.filter((result) => result.updated).length === 1,
      "Desktop/Web cross-process storage race lost an update",
    );
  }

  const networkBlocked = await execute(
    firstView,
    'fetch("https://example.com").then(() => false, () => true)',
  );
  assert(networkBlocked, "CSP did not block external network access");

  await installFixture("1.0.1", "panel-v2", false);
  await win.getByRole("button", { name: /^(从源码更新|Update from source)$/ }).click();
  const reviewDialog = win.getByRole("dialog");
  await reviewDialog.getByText(/v1\.0\.0 → v1\.0\.1/).waitFor({ state: "visible" });
  await reviewDialog
    .getByText(/(?:目标项目|Target project).*project-e2e/)
    .waitFor({ state: "visible" });
  await reviewDialog.getByRole("button", { name: /^(确认并更新|Review and update)$/ }).click();
  await reviewDialog.waitFor({ state: "hidden" });
  await waitForAsyncFunction(
    win,
    async (cwd) => {
      const selected = (await window.codeshell.getPanelAppBindings(cwd)).find(
        (item) => item.appId === "panel-e2e",
      );
      return selected?.version === "1.0.1" && selected?.bound && !!selected?.packageDigest;
    },
    projectDir,
  );
  const staleReviewRejected = await win.evaluate(
    async ({ revision, cwd }) => {
      try {
        await window.codeshell.createAutomationFromPluginTemplate(
          "panel-e2e@local",
          "daily-review",
          revision,
          cwd,
        );
        return false;
      } catch (error) {
        return String(error).includes("changed after review");
      }
    },
    { revision: firstTemplate.revision, cwd: projectDir },
  );
  assert(staleReviewRejected, "stale automation review was accepted after plugin update");
  const persistedAutomation = await win.evaluate(
    (id) => window.codeshell.getAutomation(id),
    createdAutomation.id,
  );
  assert(
    persistedAutomation?.prompt === "Review plugin marker panel-v1 without changing files.",
    "plugin update mutated an already-created standalone automation",
  );
  const second = await descriptor(win);
  const secondPrepared = await win.evaluate(
    ({ id, cwd }) => window.codeshell.preparePanelApp(id, cwd),
    { id: second.id, cwd: projectDir },
  );
  assert(second.revision !== first.revision, "Panel App update did not change its revision");
  assert(second.hostId !== first.hostId, "Panel App update reused the stale authority");
  assert(
    secondPrepared.partition !== firstPrepared.partition,
    "Panel App update reused stale storage",
  );
  const secondView = await attachPanel(win, second, secondPrepared);
  await waitForAsyncFunction(win, async () => {
    const candidate = document.getElementById("panel-app-e2e");
    if (typeof candidate?.executeJavaScript !== "function") return false;
    return (
      (await candidate.executeJavaScript("document.getElementById('marker')?.textContent")) ===
      "panel-v2"
    );
  });
  assert(
    (await execute(secondView, "document.getElementById('marker')?.textContent")) === "panel-v2",
    "updated Panel App served stale assets",
  );

  // Enable from the real Extensions card. A cold start must restore the tab for
  // the selected conversation without creating another session or running a tool.
  const project = await win.evaluate(
    async (cwd) =>
      (await window.codeshell.projectRegistry.list()).find((row) =>
        row.roots.some((root) => root.path === cwd),
      ),
    projectDir,
  );
  assert(project, "fixture project is missing from the local directory");
  await win.evaluate((cwd) => window.codeshell.setTrust(cwd, "trusted"), projectDir);
  // Configure the CLI from Extensions before creating the test conversation.
  const beforeChat = async () =>
    win.evaluate(
      async (key) => (await window.codeshell.sessionV3.listProject(key, 64)).sessions.length,
      project.id,
    );
  const priorCount = await beforeChat();
  const settingsName = /^(终端启动页|Terminal startup)$/;
  const showTerminal = win.getByRole("button", { name: settingsName });
  await showTerminal.click();
  const extensionTerminal = win.getByRole("region", { name: settingsName });
  for (const [option, expected] of [
    [/E2E Panel App/, "panel-e2e"],
    [/普通聊天|Chat \(default\)/, null],
  ]) {
    await extensionTerminal.getByRole("combobox").click();
    await win.getByRole("option", { name: option }).click();
    await extensionTerminal.getByRole("button", { name: /^(保存|Save)$/ }).click();
    await extensionTerminal.getByText(/已保存，下次|Saved for the next/).waitFor();
    const actual = await win.evaluate(
      (cwd) => window.codeshell.panelConsolePreference(cwd),
      projectDir,
    );
    assert(
      (actual.selection?.appId ?? null) === expected,
      "Extensions saved the wrong startup console",
    );
  }
  await showTerminal.click();
  assert(
    (await beforeChat()) === priorCount,
    "configuring a startup console created a conversation",
  );
  const sessionId = "panel-startup-e2e";
  await seedWorkbenchSessions(win, {
    [project.id]: {
      sessions: [{ id: sessionId, title: "Panel startup conversation" }],
      activeSessionId: sessionId,
    },
  });
  await startup.click();
  assert(await startup.isChecked(), "the installed revision could not opt in to startup");
  await app.close();
  app = await launch();
  win = await findCodeShellWindow(app);
  await waitForWorkbenchSelection(win, project.id, sessionId);
  // The previous route (Extensions) remains active until the user returns to chat.
  await win.getByRole("button", { name: "Panel startup conversation", exact: true }).click();
  const restored = win.locator('#root webview[src^="cspanel:"]');
  await restored.waitFor({ state: "visible" });
  await waitForAsyncFunction(
    win,
    async (expected) => {
      const view = document.querySelector('#root webview[src^="cspanel:"]');
      if (!view?.getWebContentsId?.()) return false;
      try {
        const context = await view.executeJavaScript("window.codeshellPanel.getContext()");
        return context?.sessionId === expected && context.trusted === true;
      } catch {
        return false;
      }
    },
    sessionId,
  );
  assert((await restored.count()) === 1, "startup duplicated the panel");
  assert(
    (await execute(restored, "document.getElementById('marker')?.textContent")) === "panel-v2",
    "startup did not use the selected package revision",
  );
  const sessions = await win.evaluate(
    (key) => window.codeshell.sessionV3.listProject(key, 64),
    project.id,
  );
  assert(sessions.sessions.length === 1, "startup created another conversation");
  // Close the tab explicitly so session tab persistence cannot account for the
  // next restore. With the chat route selected, restart without a single click.
  await win.getByRole("button", { name: /^(关闭标签|Close tab): E2E Panel App$/ }).click();
  await restored.waitFor({ state: "detached" });
  await app.close();
  app = await launch();
  win = await findCodeShellWindow(app);
  await waitForWorkbenchSelection(win, project.id, sessionId);
  const direct = win.locator('#root webview[src^="cspanel:"]');
  await direct.waitFor({ state: "visible" });
  await waitForAsyncFunction(win, async () => {
    const view = document.querySelector('#root webview[src^="cspanel:"]');
    if (!view?.getWebContentsId?.()) return false;
    return (
      (await view.executeJavaScript("document.getElementById('marker')?.textContent")) ===
      "panel-v2"
    );
  });
  assert((await direct.count()) === 1, "direct startup duplicated the panel");
  const launcher = win.locator("[data-panel-launcher]");
  const openStartupSettings = async (query) => {
    await win.locator('[data-panel-action="new-tab"]').focus();
    await win.keyboard.press("Control+k");
    const commands = win.getByRole("dialog", { name: /命令面板|Command palette/i });
    const input = commands.getByRole("combobox");
    await input.fill(query);
    await commands
      .getByRole("option", { name: /面板启动设置|Panel startup settings/i, selected: true })
      .waitFor({ timeout: 5000 });
    await input.press("Enter");
    await commands.waitFor({ state: "hidden" });
    await launcher.locator('[data-panel-launcher-group="startup"]').waitFor({ timeout: 5000 });
    await win.waitForFunction(
      () =>
        document.activeElement?.matches('[data-panel-launcher] input[type="search"]') &&
        document.activeElement.value === "",
      undefined,
      { timeout: 5000 },
    );
    assert((await launcher.count()) === 1, "duplicate startup launcher");
    assert((await win.locator(".xterm").count()) === 0, "settings started a terminal");
  };
  await openStartupSettings("Panel startup");
  const terminal = launcher.getByRole("combobox");
  await terminal.click();
  await win.getByRole("option", { name: /E2E Panel App/ }).click();
  await launcher.getByRole("searchbox").fill("hide-all-matches");
  await openStartupSettings("Panel startup");
  await terminal.getByText(/E2E Panel App/).waitFor();
  console.log(
    "PASS repeated startup palette command reuses the launcher and preserves a pending choice",
  );
  const readPreference = () =>
    win.evaluate((cwd) => window.codeshell.panelConsolePreference(cwd), projectDir);
  assert(!(await readPreference()).selection, "selecting an item saved without confirmation");
  await launcher.getByRole("button", { name: /^(保存|Save)$/ }).click();
  await launcher.getByText(/已保存，下次|Saved for the next/).waitFor();
  const saved = await readPreference();
  assert(
    saved.selection?.appId === "panel-e2e" && saved.selection.current,
    "terminal choice was not saved",
  );
  // Optional cross-client smoke when the standalone CLI build is available.
  if (process.env.CODESHELL_PANEL_E2E_CLI === "1") {
    const startup = (option) =>
      execFileSync(
        process.execPath,
        [resolve(appDir, "../../dist/cli.js"), "panel", "startup", option],
        {
          cwd: projectDir,
          encoding: "utf8",
          timeout: 30000,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: process.env.PATH,
            CODE_SHELL_HOME: isolated.codeShellHome,
            CODE_SHELL_DISABLE_UPDATE_CHECK: "1",
          },
        },
      );
    const status = JSON.parse(startup("--json"));
    assert(
      status.state === "ready" && status.appId === "panel-e2e",
      "CLI missed the Desktop selection",
    );
    await terminal.click();
    await win.getByRole("option", { name: /每次启动时选择|Ask at every launch/ }).click();
    assert(JSON.parse(startup("--json")).state === "ready", "draft saved the menu");
    await launcher.getByRole("button", { name: /^(保存|Save)$/ }).click();
    await launcher.getByText(/已保存，下次|Saved for the next/).waitFor();
    assert(JSON.parse(startup("--json")).state === "menu", "CLI missed the menu");
    assert((await readPreference()).selection === null, "menu retained a package selection");
    startup("--off");
    await launcher.getByRole("button", { name: /刷新终端启动页|Refresh terminal startup/ }).click();
    await terminal.getByText(/普通聊天|Chat \(default\)/).waitFor();
    assert(!(await readPreference()).selection, "CLI reset did not reach Desktop");
    const directory = join(isolated.codeShellHome, "panel-console-startup");
    const preferences = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    assert(preferences.length === 1, "expected one startup setting in the disposable fixture");
    await writeFile(join(directory, preferences[0]), '{"PRIVATE_MARKER":');
    await launcher.getByRole("button", { name: /刷新终端启动页|Refresh terminal startup/ }).click();
    const reset = launcher.getByRole("button", { name: /恢复普通聊天|Restore normal chat/ });
    await reset.waitFor({ timeout: 5000 });
    assert(JSON.parse(startup("--json")).state === "invalid", "read repaired the setting");
    const invalid = await readPreference();
    assert(
      invalid.needsReset &&
        !invalid.selection &&
        !JSON.stringify(invalid).includes("PRIVATE_MARKER"),
      "invalid preference crossed the bridge",
    );
    await reset.click();
    await terminal.getByText(/普通聊天|Chat \(default\)/).waitFor();
    assert(JSON.parse(startup("--json")).state === "off", "Desktop reset did not reach CLI");
    console.log("PASS damaged terminal preference: no launch, manual reset, CLI sees chat");
  }
  // The launcher survives a round trip through the command palette. Return
  // to the compact list so the next toggle is tested there.
  await launcher.locator("[data-panel-startup-settings]").click();
  await terminal.waitFor({ state: "detached" });
  // Search by ID even when the displayed title is localized. The existing
  // guest must regain focus instead of creating a second webview or Session.
  await launcher.locator("input").first().focus();
  await win.keyboard.press("Control+k");
  const palette = win.getByRole("dialog", { name: /命令面板|Command palette/i });
  const search = palette.getByRole("combobox");
  await search.fill("panel-e2e");
  await palette.getByRole("option", { name: /E2E Panel App/ }).waitFor();
  await search.press("Enter");
  await palette.waitFor({ state: "hidden" });
  await direct.waitFor({ state: "visible" });
  assert((await direct.count()) === 1, "palette duplicated the guest");
  assert(
    (await win.evaluate((key) => window.codeshell.sessionV3.listProject(key, 64), project.id))
      .sessions.length === 1,
    "palette created another conversation",
  );
  await installSecondPanel(win);
  await win.locator('[data-panel-action="new-tab"]').click();
  const secondSwitch = launcher.getByRole("switch", { name: /Second workspace/ });
  await secondSwitch.waitFor();
  assert(!(await secondSwitch.isChecked()), "installing a second app inherited the first choice");
  await secondSwitch.click();
  assert(await secondSwitch.isChecked(), "the second startup choice was not retained");
  const priority = launcher.getByRole("button", {
    name: /启动时优先显示「Second workspace」|Show Second workspace first on startup/,
  });
  await priority.click();
  await launcher.locator("[data-panel-startup-settings]").click();
  const viewOnlyRow = launcher.getByRole("article", { name: "Second workspace" });
  await viewOnlyRow.waitFor();
  const checkViewOnly = async () => {
    assert((await viewOnlyRow.getByRole("switch").count()) === 1);
    assert(
      !/CLI|–/.test(await viewOnlyRow.textContent()),
      "GUI-only package showed a console control",
    );
  };
  await checkViewOnly();
  assert(
    (await launcher.getByRole("article", { name: "E2E Panel App" }).getByRole("switch").count()) ===
      2,
  );
  await viewOnlyRow.locator("[data-startup-title]").click();
  await checkViewOnly();
  console.log(
    "PASS mixed installation shows CLI controls only for the package with a console entry",
  );
  assert(
    (await priority.getAttribute("aria-pressed")) === "true",
    "startup priority disagreed between the launcher and settings",
  );
  assert((await direct.count()) === 1, "changing startup opened an extra guest");
  const openNow = launcher.locator("[data-open-startup-views]");
  assert(/2/.test(await openNow.innerText()), "expected two selected views");
  await openNow.click();
  await win.getByRole("tab", { name: /Second workspace/, selected: true }).waitFor();
  await direct.nth(1).waitFor({ state: "attached" });
  assert((await direct.count()) === 2, "opening selected views duplicated a guest");
  assert((await win.locator(".xterm").count()) === 0, "opening views launched a terminal");
  assert(
    (await win.evaluate((key) => window.codeshell.sessionV3.listProject(key, 64), project.id))
      .sessions.length === 1,
    "opening views created a conversation",
  );
  await win.getByRole("button", { name: /^(关闭标签|Close tab): Second workspace$/ }).click();
  await direct.nth(1).waitFor({ state: "detached" });
  console.log(
    "PASS immediate view launch reuses an open guest and selects the starred GUI-only panel",
  );
  await win.getByRole("button", { name: /^(关闭标签|Close tab): (新标签页|New tab)$/ }).click();
  await win.getByRole("button", { name: /^(关闭标签|Close tab): E2E Panel App$/ }).click();
  await direct.waitFor({ state: "detached" });
  await app.close();
  app = await launch();
  win = await findCodeShellWindow(app);
  await waitForWorkbenchSelection(win, project.id, sessionId);
  await waitForAsyncFunction(
    win,
    async (session) => {
      const views = [...document.querySelectorAll('#root webview[src^="cspanel:"]')];
      if (views.length !== 2) return false;
      try {
        const contexts = await Promise.all(
          views.map((view) => view.executeJavaScript("window.codeshellPanel.getContext()")),
        );
        return (
          contexts.every((ctx) => ctx.sessionId === session && ctx.trusted) &&
          contexts.every(
            (ctx) => ctx.capabilities?.packageAssets?.hasConsole === (ctx.appId === "panel-e2e"),
          ) &&
          contexts
            .map((ctx) => ctx.appId)
            .sort()
            .join() === "panel-e2e,second-panel"
        );
      } catch {
        return false;
      }
    },
    sessionId,
  );
  const preferredTab = win.getByRole("tab", { name: /Second workspace/ });
  assert(
    (await preferredTab.getAttribute("aria-selected")) === "true",
    "preferred panel did not open first",
  );
  await win.locator('[data-panel-action="new-tab"]').click();
  const switches = win.locator("[data-panel-launcher]").getByRole("switch");
  await switches.first().waitFor();
  assert(
    (await switches.count()) === 2 &&
      (await switches.nth(0).isChecked()) &&
      (await switches.nth(1).isChecked()),
    "the two startup switches disagreed after relaunch",
  );
  await switches.nth(1).click();
  assert(
    (await switches.first().isChecked()) && !(await switches.nth(1).isChecked()),
    "disabling one app changed another",
  );
  assert(
    (await win.locator('#root webview[src^="cspanel:"]').count()) === 2,
    "editing preferences closed or duplicated an open view",
  );
  if (process.env.CODESHELL_PANEL_E2E_CLI === "1") {
    const before = await win.evaluate(
      (cwd) => window.codeshell.panelConsolePreference(cwd),
      projectDir,
    );
    const shortcut = win.locator("[data-panel-launcher-consoles]");
    const dock = win.locator('[data-panel-active="true"][data-panel-id="terminal"]');
    const picker = win.getByRole("menu");
    const openPickerFromPalette = async () => {
      await win.locator('[data-panel-action="new-tab"]').focus();
      await win.keyboard.press("Control+k");
      const commands = win.getByRole("dialog", { name: /命令面板|Command palette/i });
      const input = commands.getByRole("combobox");
      await input.fill("Panel CLI");
      await commands
        .getByRole("option", { name: /打开面板 CLI 菜单|Open panel CLI menu/i })
        .waitFor({ timeout: 5000 });
      await input.press("Enter");
      await commands.waitFor({ state: "hidden" });
      await picker.getByText(projectDir, { exact: true }).waitFor({ timeout: 5000 });
      await win.keyboard.press("Home");
      await win.waitForFunction(
        () => document.activeElement?.getAttribute("role") === "menuitem",
        undefined,
        { timeout: 5000 },
      );
    };
    await openPickerFromPalette();
    await win.keyboard.press("/");
    const panelSearch = win.getByRole("searchbox", { name: /筛选面板 CLI|Filter panel CLI/ });
    await panelSearch.waitFor({ timeout: 5000 });
    assert(await panelSearch.evaluate((el) => el === document.activeElement), "filter focus");
    await panelSearch.fill("unmatched example");
    await picker.getByRole("status").waitFor({ timeout: 5000 });
    await panelSearch.press("Escape");
    assert((await panelSearch.inputValue()) === "", "Escape did not reset the menu");
    await panelSearch.fill("e2e panel");
    await panelSearch.press("Enter");
    assert(
      await picker
        .getByRole("menuitem", { name: /E2E Panel App/ })
        .evaluate((el) => el === document.activeElement),
      "first Enter should focus the result without running it",
    );
    await win.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert((await dock.getByRole("tab").count()) === 1, "command palette launched a panel");
    await win.locator('[data-panel-action="new-tab"]').click();
    await shortcut.press("Enter");
    await picker.getByText(projectDir, { exact: true }).waitFor({ timeout: 5000 });
    assert((await panelSearch.inputValue()) === "", "reopening inherited the previous filter");
    await win.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert((await dock.getByRole("tab").count()) === 1, "cancelling launched a panel CLI");
    await preferredTab.click();
    await openPickerFromPalette();
    assert(
      await picker
        .getByRole("menuitem", { name: /E2E Panel App/ })
        .evaluate((el) => el === document.activeElement),
      "keyboard focus did not reach the installed panel",
    );
    await win.keyboard.press("Enter");
    const consoleView = dock.locator(".xterm-rows").last();
    await consoleView
      .getByText("panel-pty-ready", { exact: false })
      .first()
      .waitFor({ timeout: 15000 });
    assert((await dock.locator(".xterm").count()) === 2, "console replaced the original shell");
    const jumpToConsole = async (query) => {
      await dock.getByRole("tab").first().click();
      await preferredTab.click();
      await win.locator('[data-panel-action="new-tab"]').focus();
      await win.keyboard.press("Control+k");
      const picker = win.getByRole("dialog", { name: /命令面板|Command palette/i });
      const input = picker.getByRole("combobox");
      await input.fill(query);
      await picker.getByRole("option", { name: /E2E Panel App/ }).waitFor({ timeout: 5000 });
      await input.press("Enter");
      await picker.waitFor({ state: "hidden" });
      await dock.waitFor({ timeout: 5000 });
      assert((await dock.locator(".xterm").count()) === 2, "palette duplicated the console");
    };
    // Preserve both the session's PTY and an unfinished command across the jump.
    await win.keyboard.type(":sta");
    await jumpToConsole("CLI E2E Panel App #2");
    await win.waitForFunction(
      () =>
        document.activeElement?.classList.contains("xterm-helper-textarea") &&
        !document.activeElement.closest("[hidden]"),
      undefined,
      { timeout: 5000 },
    );
    await win.keyboard.type("tus");
    await win.keyboard.press("Enter");
    await consoleView
      .getByText("panel-pty-reply", { exact: false })
      .first()
      .waitFor({ timeout: 5000 });
    await win.keyboard.type(":quit");
    await win.keyboard.press("Enter");
    await consoleView
      .getByText(/进程已退出|Process exited/)
      .first()
      .waitFor({ timeout: 5000 });
    await jumpToConsole("CLI #2");
    await dock.getByRole("button", { name: /重新打开 ·|Reopen ·/ }).click();
    await consoleView
      .getByText("panel-pty-ready", { exact: false })
      .nth(1)
      .waitFor({ timeout: 15000 });
    assert((await dock.locator(".xterm").count()) === 2, "reopen duplicated a terminal");
    await win.keyboard.type(":sta");
    await dock.getByRole("tab").first().click();
    await win.locator('[data-panel-action="new-tab"]').click();
    const returnCard = win.locator("[data-launcher-terminal]");
    await returnCard.filter({ hasText: /E2E Panel App/ }).waitFor({ timeout: 5000 });
    const findTab = win.locator("[data-panel-launcher]").getByRole("searchbox");
    await findTab.fill("CLI E2E #2");
    await findTab.press("Enter");
    await win.waitForFunction(
      () =>
        document.activeElement?.classList.contains("xterm-helper-textarea") &&
        !document.activeElement.closest("[hidden]"),
      undefined,
      { timeout: 5000 },
    );
    assert((await dock.locator(".xterm").count()) === 2, "launcher duplicated a terminal");
    // Enter from the startup card while this panel is already the active
    // sub-tab. The first menu option should return to its unfinished input.
    await win.locator('[data-panel-action="new-tab"]').click();
    const startupCenter = win.locator("[data-panel-launcher]");
    await startupCenter.locator("[data-panel-startup-settings]").click();
    const startupSearch = startupCenter.getByRole("searchbox");
    await startupSearch.fill("panel-e2e");
    await startupCenter.locator("[data-startup-console-menu]").click();
    await panelSearch.waitFor({ timeout: 5000 });
    assert((await panelSearch.inputValue()) === "panel-e2e", "card did not filter to the panel");
    assert((await picker.getByRole("menuitem").count()) === 2, "expected return and new options");
    await panelSearch.press("Enter");
    await win.keyboard.press("Enter");
    await win.waitForFunction(
      () =>
        document.activeElement?.classList.contains("xterm-helper-textarea") &&
        !document.activeElement.closest("[hidden]"),
      undefined,
      { timeout: 5000 },
    );
    assert((await dock.locator(".xterm").count()) === 2, "startup card duplicated a terminal");
    await win.keyboard.type("tus");
    await win.keyboard.press("Enter");
    await consoleView
      .getByText("panel-pty-reply", { exact: false })
      .nth(1)
      .waitFor({ timeout: 5000 });
    await win.keyboard.type(":quit");
    await win.keyboard.press("Enter");
    await dock.getByRole("button", { name: /重新打开 ·|Reopen ·/ }).waitFor({ timeout: 5000 });
    await win.locator('[data-panel-action="new-tab"]').click();
    assert((await startupSearch.inputValue()) === "panel-e2e", "startup search was lost");
    await win.getByRole("button", { name: /^(关闭标签|Close tab): (新标签页|New tab)$/ }).click();
    console.log("PASS startup details return to the active CLI with its draft and settings intact");
    const after = await win.evaluate(
      (cwd) => window.codeshell.panelConsolePreference(cwd),
      projectDir,
    );
    assert(
      before.revision === after.revision,
      "one-time terminal launch changed the startup preference",
    );
    assert(
      (await win.evaluate((id) => window.codeshell.sessionV3.listProject(id, 64), project.id))
        .sessions.length === 1,
      "terminal created a conversation",
    );
    console.log(
      "PASS local Panel terminal: reviewed package, palette and launcher return, focused input, reply, exit and reopen",
    );
    const setDesktopLaunch = async (on) => {
      await win.locator('[data-panel-action="new-tab"]').click();
      const center = win.locator("[data-panel-launcher]");
      await center.locator("[data-panel-startup-settings]").click();
      const card = center.getByRole("article", { name: "E2E Panel App" });
      const toggle = card.getByRole("switch", {
        name: /桌面启动时运行|Run .* CLI at desktop startup/,
      });
      await toggle.waitFor();
      await win.waitForFunction(
        () =>
          document.querySelector("[data-panel-launcher] [role=switch][aria-describedby]:enabled"),
        undefined,
        { timeout: 15000 },
      );
      assert((await toggle.isChecked()) !== on, "desktop CLI startup initially disagreed");
      const panelView = card.getByRole("switch", { name: /启动时自动打开|Open .* on startup/ });
      const secondView = center
        .getByRole("article", { name: "Second workspace" })
        .getByRole("switch");
      if (on) {
        if (await panelView.isChecked()) await panelView.click();
        if (!(await secondView.isChecked())) await secondView.click();
      }
      await toggle.click();
      await card
        .getByText(on ? /下次启动桌面端|next desktop launch/ : /已关闭自启动|Auto-start is off/)
        .waitFor({ timeout: 15000 });
      const setting = await win.evaluate(
        (cwd) => window.codeshell.panelDesktopConsolePreference(cwd, "panel-e2e"),
        projectDir,
      );
      assert(Boolean(setting.selection?.current) === on, "desktop setting was not persisted");
      assert(!(await panelView.isChecked()), "CLI choice enabled the same panel's GUI");
      assert(await secondView.isChecked(), "CLI choice changed the GUI-only app's preference");
      const pref = await win.evaluate(
        (cwd) => window.codeshell.panelConsolePreference(cwd),
        projectDir,
      );
      assert(pref.revision === before.revision, "desktop auto-start changed foreground startup");
      await win.getByRole("button", { name: /^(关闭标签|Close tab): (新标签页|New tab)$/ }).click();
    };
    const nextDesktop = async () => {
      await app.close();
      app = await launch();
      win = await findCodeShellWindow(app);
      await waitForWorkbenchSelection(win, project.id, sessionId);
      return win.locator('[data-panel-id="terminal"]');
    };
    await setDesktopLaunch(true);
    assert(
      await dock.getByRole("button", { name: /重新打开 ·|Reopen ·/ }).isVisible(),
      "saving launched a process immediately",
    );
    const otherId = "panel-other-e2e";
    const otherTitle = "Second local conversation";
    // Remove both guests from the saved layout. Only the GUI-only panel can
    // come back as a view. The other app must still start its approved CLI.
    const panelTabs = () => win.getByRole("tablist", { name: /^(面板标签|Panel tabs)$/ });
    assert(
      (await win.getByRole("button", { name: /^(关闭标签|Close tab): E2E Panel App$/ }).count()) ===
        1,
      "the GUI close button should not also match a terminal with the same title",
    );
    await dock
      .getByRole("button", {
        name: /^(关闭 CLI 标签|Close CLI tab) 2 · panel-e2e · E2E Panel App$/,
      })
      .waitFor({ timeout: 5000 });
    for (const title of ["E2E Panel App", "Second workspace"]) {
      await panelTabs()
        .getByRole("button", { name: new RegExp("^(关闭标签|Close tab): " + title + "$") })
        .click();
    }
    await win.locator('#root webview[src^="cspanel:"]').first().waitFor({ state: "detached" });
    await seedWorkbenchSessions(win, {
      [project.id]: { sessions: [{ id: otherId, title: otherTitle }] },
    });
    const automatic = await nextDesktop();
    await automatic
      .locator(".xterm-rows")
      .getByText("panel-pty-ready", { exact: false })
      .first()
      .waitFor({ state: "attached", timeout: 20000 });
    assert(
      (await automatic.locator(".xterm").count()) === 2,
      "startup duplicated the restored console",
    );
    assert(
      (await automatic
        .locator(".xterm-rows")
        .getByText("panel-pty-ready", { exact: false })
        .count()) === 1,
      "duplicate startup prompt",
    );
    await panelTabs()
      .getByRole("tab", { name: /Second workspace/ })
      .waitFor({ timeout: 15000 });
    const restoredViews = win.locator('#root webview[src^="cspanel:"]');
    await restoredViews.first().waitFor({ state: "attached", timeout: 15000 });
    assert((await restoredViews.count()) === 1, "a CLI-only choice opened a second GUI guest");
    assert(
      (await panelTabs()
        .getByRole("tab", { name: /E2E Panel App/ })
        .count()) === 0,
      "an automatic CLI also added a GUI tab",
    );
    console.log("PASS mixed startup restores just the GUI-only tab and the other panel's CLI");
    const switchTerminal = async (query, option) => {
      await win.getByRole("button", { name: otherTitle, exact: true }).focus();
      await win.keyboard.press("Control+k");
      const dialog = win.getByRole("dialog", { name: /命令面板|Command palette/i });
      const input = dialog.getByRole("combobox");
      await input.fill(query);
      await dialog.getByRole("option", { name: option }).waitFor({ timeout: 5000 });
      await input.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await win.waitForFunction(
        () =>
          document.activeElement?.classList.contains("xterm-helper-textarea") &&
          document.activeElement.closest('[data-panel-active="true"]'),
        undefined,
        { timeout: 5000 },
      );
    };
    await switchTerminal("CLI #2", /E2E Panel App/);
    await win.keyboard.type(":sta");
    await win.getByRole("button", { name: otherTitle, exact: true }).click();
    await waitForWorkbenchSelection(win, project.id, otherId);
    await switchTerminal("CLI @panel-e2e · #2", /Panel startup conversation/);
    await waitForWorkbenchSelection(win, project.id, sessionId);
    await win.keyboard.type("tus");
    await win.keyboard.press("Enter");
    await automatic
      .locator(".xterm-rows")
      .getByText("panel-pty-reply", { exact: false })
      .first()
      .waitFor({ timeout: 5000 });
    assert(
      (await automatic.locator(".xterm").count()) === 2,
      "cross-chat jump duplicated a terminal",
    );
    console.log("PASS project palette returns to the owning chat and preserves unfinished input");
    await setDesktopLaunch(false);
    assert(
      (await automatic
        .locator(".xterm-rows")
        .getByText("panel-pty-ready", { exact: false })
        .count()) === 1,
      "turning off changed the active terminal",
    );
    const disabled = await nextDesktop();
    await disabled
      .getByRole("button", { name: /重新打开 ·|Reopen ·/, includeHidden: true })
      .waitFor({ state: "attached", timeout: 15000 });
    assert(
      (await disabled
        .locator(".xterm-rows")
        .getByText("panel-pty-ready", { exact: false })
        .count()) === 0,
      "restored layout replayed a disabled console",
    );
    assert(
      (await win.evaluate((id) => window.codeshell.sessionV3.listProject(id, 64), project.id))
        .sessions.length === 2,
      "desktop startup created a conversation",
    );
    console.log(
      "PASS desktop auto-start: reuses the installed terminal once, stays off after opt-out",
    );
  }
  console.log("Panel App Electron E2E: passed");
} catch (error) {
  console.error(
    "Panel test page:",
    await win
      ?.locator("#root")
      .innerText()
      .catch(() => "unavailable"),
  );
  throw error;
} finally {
  await app?.close().catch(() => undefined);
  await isolated.cleanup();
}
