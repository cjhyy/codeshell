import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertOfflinePluginBootstrapHeld,
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  openSettingsMenu,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";

const fixture = process.env.CR7_SETTINGS_FIXTURE;
assert(fixture && (await realpath(fixture)) === fixture);
assert.equal(process.env.HOME, fixture);
assert.equal(process.env.PATH, join(fixture, "bin"));
assert.equal(process.env.SHELL, join(fixture, "bin", "fixture-login"));
assert.equal(process.env.CODESHELL_E2E_MOCK_KEYCHAIN, "1");
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidence = resolve(process.argv[2] ?? join(appDir, "../../out/cr7-runtime-settings/gui"));
assert(evidence.startsWith(resolve(appDir, "../../out/cr7-runtime-settings") + "/"));
const isolated = await makeIsolatedElectronHome("runtime-settings-app-");
const folder = join(isolated.codeShellHome, "external-runtimes");
const wire = join(fixture, "runtime-wire.jsonl");
const bootstrap = fileURLToPath(new URL("./runtime-settings-electron-guard.cjs", import.meta.url));
const bin = process.env.PATH;
let app;

async function calls() {
  return (
    await readFile(wire, "utf8").catch((cause) => {
      if (cause.code !== "ENOENT") throw cause;
      return "";
    })
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
}

async function install(command, version) {
  const path = join(bin, command);
  await writeFile(
    path,
    `#!${process.execPath}
import { appendFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
const expected = ${JSON.stringify(path)};
const record = method => appendFileSync(${JSON.stringify(wire)}, JSON.stringify({ marker: "cr7-settings", path: expected, method }) + "\\n");
const refuse = reason => { record("fixture-refused:" + reason); process.exit(81); };
if (realpathSync(process.argv[1]) !== expected) refuse("executable");
const path = process.env.PATH?.split(":");
if (!path || path[0] !== ${JSON.stringify(bin)} ||
    path.slice(1).some(entry => entry !== ${JSON.stringify(join(isolated.userDataDir, "bin"))})) refuse("path");
if (!process.env.HOME?.startsWith(${JSON.stringify(isolated.home + "/")})) refuse("private-home");
if (process.env.HOME !== process.cwd() || !process.env.HOME.includes("/.runtime-check-")) refuse("probe-home");
if (Object.keys(process.env).some(key => /TOKEN|KEY|SECRET|PASSCODE/i.test(key))) refuse("credential-environment");
if (process.argv.length !== 3) process.exit(84);
if (process.argv[2] === "--version") { record("--version"); console.log("fixture " + ${JSON.stringify(version)}); process.exit(); }
if (process.argv[2] !== "app-server") process.exit(85);
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  record(method);
  if (method === "initialize") console.log(JSON.stringify({ id, result: { userAgent: "fixture-runtime/1.2.3" } }));
  else if (method === "model/list") console.log(JSON.stringify({ id, result: { data: [{ model: "fixture-model", displayName: "Fixture model" }], nextCursor: null } }));
  else if (method !== "initialized") process.exit(86);
}
`,
    { mode: 0o700, flag: "wx" },
  );
  assert.equal(await realpath(path), path);
  return path;
}

async function description(file, data) {
  await writeFile(join(folder, file), JSON.stringify(data), { mode: 0o600 });
}

async function guardRows() {
  const lines = await readFile(join(fixture, "guard.jsonl"), "utf8").catch(() => "");
  return lines.trim().split("\n").filter(Boolean).map(JSON.parse);
}

async function launch(restored = false) {
  const countReady = (rows) => rows.filter((row) => row.process === "utility" && row.ready).length;
  const previousUtility = countReady(await guardRows());
  app = await launchCodeShellElectron(
    {
      appDir,
      home: isolated.home,
      userDataDir: isolated.userDataDir,
      mainBootstrap: bootstrap,
    },
    {
      launch: async (options) =>
        (await import("playwright"))._electron.launch({
          ...options,
          args: [
            "--use-mock-keychain",
            "--password-store=basic",
            "--disable-background-networking",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
            ...options.args,
          ],
        }),
    },
  );
  const messages = [];
  app.process().stderr?.on("data", (value) => messages.push(String(value)));
  let win;
  try {
    win = await findCodeShellWindow(app);
  } catch (cause) {
    const pages = await Promise.all(
      app.windows().map(async (page) => ({
        url: page.url(),
        title: await page.title().catch(() => ""),
        roots: await page
          .locator("#root")
          .count()
          .catch(() => -1),
      })),
    );
    await writeFile(
      join(evidence, "renderer-start.json"),
      JSON.stringify({ pages, messages }, null, 2),
    );
    throw cause;
  }
  const ready = Date.now() + 8000;
  while (true) {
    if (countReady(await guardRows()) > previousUtility) break;
    if (Date.now() >= ready) throw Error("Guard did not initialize inside Desktop Host");
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  await chooseViewOnlyIfPrompted(win);
  const runtimes = win.getByRole("button", { name: /^(外部运行时|External runtimes)$/ });
  if (restored) {
    // Workbench restores the settings route from local storage on a cold launch.
    await runtimes.waitFor({ state: "visible" });
  } else {
    const menu = await openSettingsMenu(win);
    await menu.getByRole("menuitem", { name: /^(设置|Settings)$/ }).click();
  }
  await runtimes.click();
  await win.locator("#external-runtime-settings").waitFor();
  return win;
}

function action(row, labels) {
  return row.getByRole("button", { name: labels });
}

async function confirm(win, labels) {
  await win.getByRole("dialog").getByRole("button", { name: labels }).click();
}

const approve = /^(批准并启用|Approve and enable)$/;
const revoke = /^(撤销批准|Revoke approval)$/;
const test = /^(测试连接|Test connection)$/;
const pending = /待批准|Awaiting approval/;
const approved = /^(已批准|Approved)$/;
const acp = {
  id: "fixture-acp",
  protocol: "acp",
  displayName: "Fixture ACP",
  launch: { command: "fixture-acp" },
  minimumVersion: "1.0.0",
  options: ["resume"],
};
const codex = {
  id: "fixture-discovery",
  protocol: "codex-app-server",
  displayName: "Fixture discovery",
  launch: { command: "fixture-discovery", args: ["app-server"] },
  minimumVersion: "1.0.0",
  modelSource: "runtime",
  options: ["model"],
};
const screenshot = (win, name) =>
  win.screenshot({ path: join(evidence, name), animations: "disabled" });

try {
  await mkdir(folder, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await seedViewOnlyWorkbench(isolated);
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      featureFlags: { external_agent_runtime: true, external_host_tools: true },
    }),
  );
  await writeFile(
    join(fixture, "guarded-host.mjs"),
    `import ${JSON.stringify(pathToFileURL(bootstrap).href)};
await import(${JSON.stringify(pathToFileURL(join(appDir, "out/main/desktop-host.mjs")).href)});
`,
    { mode: 0o600 },
  );
  const discoveryPath = await install("fixture-discovery", "1.2.3");
  const olderPath = await install("fixture-old", "1.0.0");
  await install("fixture-acp", "1.1.1");
  await description("discovery.json", codex);
  await description("acp.json", acp);
  await description("old.json", {
    ...codex,
    id: "fixture-old",
    displayName: "Fixture older release",
    launch: { command: "fixture-old", args: ["app-server"] },
    minimumVersion: "2.0.0",
    modelSource: "static",
    models: [{ id: "old-model" }],
  });
  await writeFile(join(folder, "invalid.json"), "{", { mode: 0o600 });
  const win = await launch();
  const discovery = win.getByRole("article", { name: "discovery.json" });
  const blocked = win.getByRole("article", { name: "acp.json" });
  const old = win.getByRole("article", { name: "old.json" });
  await discovery.getByText(pending).waitFor();
  await win
    .getByRole("article", { name: "invalid.json" })
    .getByText(/无效描述|Invalid description/)
    .waitFor();
  assert.equal(await action(discovery, test).count(), 0);
  await discovery.getByText(/检查描述|Review description/).click();
  await discovery.getByText("SHA-256").waitFor();
  await screenshot(win, "01-before-approval.png");
  await win.getByRole("button", { name: /刷新运行时|Refresh runtimes/ }).click();
  await discovery.getByText(pending).waitFor();
  assert.equal((await calls()).length, 0);
  await action(blocked, approve).click();
  await description("acp.json", { ...acp, displayName: "Fixture ACP replaced" });
  await confirm(win, approve);
  await blocked.getByText("Fixture ACP replaced").waitFor();
  await blocked.getByText(pending).waitFor();
  assert.equal((await calls()).length, 0);
  for (const row of [discovery, blocked, old]) {
    await action(row, approve).click();
    await confirm(win, approve);
    await row.getByText(approved).waitFor();
  }
  assert.equal((await calls()).length, 0, "Approval is passive");
  await action(discovery, test).click();
  try {
    await discovery
      .getByText(/模型发现协议已响应|model discovery protocol responded/i)
      .waitFor({ timeout: 8000 });
  } catch (error) {
    await writeFile(
      join(evidence, "connection-debug.json"),
      JSON.stringify(
        {
          text: await discovery.innerText(),
          wire: await calls(),
        },
        null,
        2,
      ),
    );
    await screenshot(win, "failed-connection.png");
    throw error;
  }
  await action(blocked, test).click();
  await blocked
    .getByText(/缺少可信 ACP 隔离执行器|lacks a trusted ACP isolation executor/)
    .waitFor();
  await action(old, test).click();
  await old.getByText(/请升级|Upgrade to the required version/).waitFor();
  const events = await calls();
  assert.deepEqual(
    events.map(({ method }) => method),
    ["--version", "initialize", "initialized", "model/list", "--version"],
  );
  assert(
    events
      .slice(0, 4)
      .every(({ path, marker }) => path === discoveryPath && marker === "cr7-settings"),
  );
  assert.equal(events[4].path, olderPath);
  assert.equal(
    await win.evaluate(() =>
      globalThis.window.codeshell.externalRuntime.modelInfo(
        "external-runtime/codex-app-server/fixture-old/old-model",
      ),
    ),
    undefined,
  );
  await screenshot(win, "02-tested-and-blocked.png");
  await action(discovery, revoke).click();
  await confirm(win, revoke);
  await discovery.getByText(pending).waitFor();
  assert.equal(
    await win.evaluate(() =>
      globalThis.window.codeshell.externalRuntime.modelInfo(
        "external-runtime/codex-app-server/fixture-discovery/fixture-model",
      ),
    ),
    undefined,
  );
  await screenshot(win, "03-revoked.png");
  await app.close();
  app = undefined;
  const reopened = await launch(true);
  await reopened.getByRole("article", { name: "discovery.json" }).getByText(pending).waitFor();
  await reopened.getByRole("article", { name: "acp.json" }).getByText(approved).waitFor();
  assert.equal((await calls()).length, 5);
  await assertOfflinePluginBootstrapHeld(isolated.codeShellHome);
  await screenshot(reopened, "04-reopened.png");
  const shell = (await readFile(join(fixture, "fixture-process.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert(shell.length >= 2 && shell.every((row) => row.command === process.env.SHELL));
  const guard = await guardRows();
  assert(guard.some((row) => row.process === "browser" && row.ready));
  assert(guard.some((row) => row.process === "utility" && row.ready));
  assert.equal(guard.filter((row) => row.process === "utility" && row.exec).length, 3);
  await writeFile(
    join(evidence, "receipts.json"),
    JSON.stringify(
      { events, shell, dialogs: 5, zeroBeforeApproval: true, reopened: true },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "PASS Electron Settings: zero passive CLI, stale approval rejected, model discovery, blocked ACP, upgrade, revoke, cold reopen",
  );
} finally {
  await app?.close();
  const guard = await readFile(join(fixture, "guard.jsonl"), "utf8").catch(() => "");
  await writeFile(join(evidence, "guard.jsonl"), guard);
  await isolated.cleanup();
}
