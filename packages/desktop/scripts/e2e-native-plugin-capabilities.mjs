/* global document */
// Production Electron and compiled TUI plugin commands share one temporary registry.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  captureRendererErrors,
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  openSettingsMenu,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
  waitForAsyncFunction,
} from "./electron-harness.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-dk16-");
const { home, codeShellHome, userDataDir } = isolated;
const projectPath = join(home, "DK16 fixture project");
const registryPath = join(codeShellHome, "plugins", "installed_plugins.json");
const panelId = "dk16-panel";
const panelTitle = "DK16 Fixture Panel";
const panelMarker = "DK16 sandboxed companion rendered";
const primary = "dk16-companion";
const missing = "dk16-missing";
const legacy = "dk16-existing";
const knownCore = ["events", "llm", "session.inject", "sessions.read", "tools.call"];
const knownHost = ["automations", "external", "notifications", "panels", `panel:${panelId}`];
const mainGuard = join(home, "offline.cjs");
const screenshots = process.argv[2];
let app;
let currentWindow;

const registry = () => readFile(registryPath, "utf8");
const writeJson = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });

function node(source, ...args) {
  return execFileSync(process.execPath, ["--input-type=module", "-e", source, ...args], {
    cwd: appDir,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODE_SHELL_HOME: codeShellHome },
    encoding: "utf8",
  }).trim();
}

function tui(command, name, extra = "") {
  return node(
    `import { runPluginCommand } from "../tui/dist/cli/commands/builtin/plugin-handler.js";
     console.log(await runPluginCommand(process.argv.slice(1).join(" ").trim()));`,
    command,
    `${name}@local`,
    extra,
  );
}

async function seed() {
  await seedOfflinePluginBootstrap(codeShellHome);
  await mkdir(join(projectPath, ".code-shell"), { recursive: true });
  await seedViewOnlyWorkbench(isolated, [projectPath]);
  await writeJson(join(codeShellHome, "settings.json"), { autoUpdates: false });
  await writeJson(join(codeShellHome, "desktop", "recents.json"), [
    { path: projectPath, name: "DK16 fixture project", lastOpenedAt: Date.now() },
  ]);
  await writeJson(join(projectPath, ".code-shell", "settings.json"), {
    panelAppBindings: [panelId],
  });
  for (const [name, fields] of [
    [
      primary,
      {
        coreCapabilities: [...knownCore, "fixture.future"],
        hostCapabilities: knownHost,
        companionPanel: panelId,
      },
    ],
    [missing, { companionPanel: "dk16-absent-panel" }],
    [legacy, { coreCapabilities: ["events"] }],
  ]) {
    const source = join(home, name);
    await mkdir(join(source, ".codeshell-plugin"), { recursive: true });
    await writeJson(join(source, ".codeshell-plugin", "plugin.json"), {
      schemaVersion: 2,
      apiVersion: 1,
      main: "./index.mjs",
      ...fields,
    });
    await writeFile(join(source, "index.mjs"), "export default { setup() {} };\n");
    node(
      `import { installPluginFromPath } from "@cjhyy/code-shell-core/internal";
       await installPluginFromPath(process.argv[1], process.argv[2], "1.0.0");`,
      source,
      name,
    );
  }
  // Emulate the older installed record before whole-tree digest fields existed.
  const installed = JSON.parse(await registry());
  delete installed.plugins[`${legacy}@local`][0].contentDigest;
  await writeJson(registryPath, installed);
  assert(tui("approve", primary).includes("native=approved"), "TUI fixture approval failed");
  assert(tui("native grant-events", primary).includes("Granted"), "TUI fixture grant failed");

  const panels = join(codeShellHome, "panel-apps");
  const panel = join(panels, panelId);
  const at = new Date().toISOString();
  await mkdir(join(panel, ".codeshell-panel"), { recursive: true });
  await mkdir(join(panel, "app"));
  await writeJson(join(panel, ".codeshell-panel", "panel.json"), {
    schemaVersion: 2,
    id: panelId,
    version: "1.0.0",
    title: { default: panelTitle },
    entry: "app/index.html",
    icon: "panel",
    placement: "right-dock",
    singleton: true,
    permissions: [],
  });
  await writeFile(join(panel, "app", "index.html"), `<!doctype html><main>${panelMarker}</main>\n`);
  await writeJson(join(panel, ".cs-panel-app-meta.json"), {
    schemaVersion: 1,
    id: panelId,
    version: "1.0.0",
    source: panel,
    installedAt: at,
  });
  await writeJson(join(panels, "installed.json"), {
    version: 1,
    apps: [{ id: panelId, version: "1.0.0", source: panel, installedAt: at, lastUpdated: at }],
  });
  await writeFile(
    mainGuard,
    `
const deny = () => { throw new Error("DK16 fixture forbids network requests"); };
globalThis.fetch = async () => deny();
for (const transport of [require("node:http"), require("node:https")]) {
  transport.request = deny;
  transport.get = deny;
}
require("node:module").syncBuiltinESMExports();
if (process.type === "browser") require("electron").app.commandLine.appendSwitch("disable-background-networking");
`,
    { mode: 0o600 },
  );
}

async function start() {
  app = await launchCodeShellElectron({
    appDir,
    home,
    userDataDir,
    mainBootstrap: mainGuard,
    env: { CODESHELL_E2E_MOCK_KEYCHAIN: "1", NODE_OPTIONS: `--require ${mainGuard}` },
  });
  const win = await findCodeShellWindow(app);
  currentWindow = win;
  const errors = captureRendererErrors(win);
  await chooseViewOnlyIfPrompted(win);
  await win.getByText("DK16 fixture project", { exact: true }).click();
  await chooseViewOnlyIfPrompted(win);
  return { win, errors };
}

const extensions = (win) => win.getByRole("button", { name: /^(扩展|Extensions)$/ });
const back = (win) => win.getByRole("button", { name: /^(‹ )?(返回|Back)$/ });
const packageTab = (win) => win.getByRole("button", { name: /^(插件包|Packages)$/ });
const openPackage = (win, name) =>
  win.getByRole("button", { name: new RegExp(`^${name}\\b`) }).click();
const status = (win, capability, pattern) =>
  win.getByText(capability, { exact: true }).locator("..").getByText(pattern).waitFor();
const yes = /^(已授权|Granted)$/;
const no = /^(未授权|Not granted)$/;
const grant = (capability) => `^(授予|Grant) ${capability.replaceAll(".", "\\.")}$`;
const withdraw = (capability) => `^(撤回|Withdraw) ${capability.replaceAll(".", "\\.")}$`;

async function decision(win, capability, allow, accept) {
  await win
    .getByRole("button", { name: new RegExp((allow ? grant : withdraw)(capability)) })
    .click();
  const dialog = win.getByRole("dialog");
  await dialog.getByText(new RegExp(capability.replaceAll(".", "\\."))).waitFor();
  await dialog
    .getByRole("button", {
      name: !accept ? /^(取消|Cancel)$/ : allow ? /^(授予|Grant)$/ : /^(撤回|Withdraw)$/,
    })
    .click();
  await dialog.waitFor({ state: "hidden" });
}

async function screenshot(win, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await win.screenshot({ path: join(screenshots, name) });
}

try {
  await seed();
  const first = await start();
  const { win } = first;
  await extensions(win).click();
  await openPackage(win, primary);
  await status(win, "events", yes);
  for (const capability of [...knownCore.filter((name) => name !== "events"), ...knownHost])
    await status(win, capability, no);
  await status(win, "fixture.future", /^(当前版本不支持|Unsupported in this version)$/);
  assert(
    (await win.getByRole("button", { name: new RegExp(grant("fixture.future")) }).count()) === 0,
    "Unsupported capability had an action",
  );

  const beforeCancel = await registry();
  await decision(win, "events", false, false);
  await decision(win, "llm", true, false);
  await status(win, "events", yes);
  await status(win, "llm", no);
  assert((await registry()) === beforeCancel, "Cancel changed the registry");

  await decision(win, "tools.call", true, true);
  await status(win, "tools.call", yes);
  await decision(win, `panel:${panelId}`, true, true);
  await status(win, `panel:${panelId}`, yes);
  await decision(win, "tools.call", false, true);
  await status(win, "tools.call", no);
  assert(
    tui("native review", primary).includes("tools.call [not-granted]"),
    "TUI missed desktop withdrawal",
  );
  assert(
    tui("native review", primary).includes(`panel:${panelId} [granted]`),
    "TUI missed desktop grant",
  );
  assert(tui("native revoke-events", primary).includes("Revoked"), "TUI withdrawal failed");

  await win.getByRole("button", { name: /^(刷新|Refresh)$/ }).click();
  await status(win, "events", no);
  await status(win, `panel:${panelId}`, yes);
  await screenshot(win, "dk16-capabilities.png");
  await back(win).click();
  await openPackage(win, missing);
  await win.getByText(/dk16-absent-panel/).waitFor();
  await win.getByText(/^(未安装|Not installed)$/).waitFor();
  assert(
    (await win.getByRole("button", { name: /^(打开配套面板|Open companion panel)$/ }).count()) ===
      0,
    "Missing panel had an Open action",
  );
  await win.getByRole("button", { name: /^(前往安装面板|Go to panel installation)$/ }).click();
  await win.getByRole("button", { name: /^(从 GitHub|From GitHub)$/ }).waitFor();
  assert(
    (await win.getByRole("searchbox", { name: /搜索|Search/ }).inputValue()) ===
      "dk16-absent-panel",
    "Installation link did not carry the declared panel ID",
  );
  await win.getByRole("button", { name: /^(清除搜索|Clear search)$/ }).click();
  await packageTab(win).click();
  await openPackage(win, legacy);
  await status(win, "events", no);
  assert(
    (await win.getByText(/^(配套面板|Companion panel)$/).count()) === 0,
    "Plugin without a companion rendered a companion row",
  );
  assert(
    (await win.getByRole("button", { name: new RegExp(grant("events")) }).count()) === 0,
    "Legacy unapproved record offered a grant before plugin approval",
  );
  await win.getByRole("button", { name: /^(授权此插件|Approve this plugin)$/ }).click();
  await win
    .getByRole("dialog")
    .getByRole("button", { name: /^(授权此插件|Approve this plugin)$/ })
    .click();
  await decision(win, "events", true, true);
  await status(win, "events", yes);
  assert(
    tui("native review", legacy).includes("events [granted]"),
    "Legacy record did not persist its new grant",
  );
  console.log(
    "Desktop click results: declared and unsupported capabilities, both cancellations, scoped grants/withdrawals, TUI refresh, missing panel and legacy record",
  );

  assert(first.errors.length === 0, "Renderer errors in the first Desktop run");
  await app.close();
  app = undefined;
  const second = await start();
  const settings = await openSettingsMenu(second.win);
  await settings.getByRole("menuitem", { name: /^(设置|Settings)$/ }).click();
  await second.win
    .getByRole("navigation", { name: /设置导航|Settings navigation/ })
    .getByRole("button", { name: /^(扩展|Extensions)$/ })
    .click();
  await openPackage(second.win, primary);
  await status(second.win, "events", no);
  await status(second.win, `panel:${panelId}`, yes);
  assert(
    tui("native revoke-panel", primary, panelId).includes("Revoked"),
    "TUI panel grant withdrawal failed",
  );
  await second.win.getByRole("button", { name: /^(刷新|Refresh)$/ }).click();
  await status(second.win, `panel:${panelId}`, no);
  await second.win.getByText(/^(当前项目可用|Available in this project)$/).waitFor();
  await second.win.getByRole("button", { name: /^(打开配套面板|Open companion panel)$/ }).click();
  await second.win.getByRole("tab", { name: panelTitle, selected: true }).waitFor();
  await waitForAsyncFunction(
    second.win,
    async (marker) => {
      const guest = document.querySelector("webview");
      if (typeof guest?.executeJavaScript !== "function") return false;
      return (
        (await guest.executeJavaScript("document.querySelector('main')?.textContent")) === marker
      );
    },
    panelMarker,
  );
  await screenshot(second.win, "dk16-companion.png");
  assert(second.errors.length === 0, "Renderer errors in the second Desktop run");

  const installed = JSON.parse(await registry());
  assert(
    Object.keys(installed.plugins).sort().join() ===
      [primary, missing, legacy]
        .map((name) => `${name}@local`)
        .sort()
        .join(),
    "An unexpected plugin was installed",
  );
  const markets = JSON.parse(
    await readFile(join(codeShellHome, "plugins", "known_marketplaces.json"), "utf8"),
  );
  assert(
    Object.values(markets).every((entry) => entry.source?.repo === "synthetic/offline"),
    "An external marketplace was registered",
  );
  console.log(
    "Desktop click results: cold reopen through Settings and companion opened in the normal dock with its sandboxed guest",
  );
} catch (error) {
  if (currentWindow) await screenshot(currentWindow, "dk16-failure.png").catch(() => {});
  throw error;
} finally {
  await app?.close();
  await isolated.cleanup();
}
