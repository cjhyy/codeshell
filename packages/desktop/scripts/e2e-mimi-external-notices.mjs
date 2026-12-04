/* Real Workbench → Host → scripted Claude CLI → MCP → owner-gated Desktop reads. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isolated = await makeIsolatedElectronHome("codeshell-external-mimi-notices-");
let app;
try {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const model = "claude-code/sonnet";
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      pet: { chatModelKey: model },
      featureFlags: { external_agent_runtime: true, external_host_tools: true },
    }),
    { mode: 0o600 },
  );
  const cli = await installExternalCliFixture(join(isolated.home, "cli"));
  const tools = [
    { name: "Notices", arguments: { limit: 1 }, key: "notices" },
    { name: "DelegatedTasks", arguments: { limit: 1 }, key: "tasks" },
    { name: "Triggers", arguments: {}, key: "triggers" },
    { name: "NotificationSettings", arguments: { action: "read" }, key: "settings" },
  ];
  await cli.script([{ tools, text: "fixture notice reads complete" }]);
  app = await launchCodeShellElectron({
    appDir,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    env: {
      CODESHELL_E2E_MOCK_KEYCHAIN: "1",
      PATH: cli.bin + ":" + process.env.PATH,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
    },
  });
  const win = await findCodeShellWindow(app);
  const result = await win.evaluate(
    async (model) =>
      globalThis.codeshell.pet.dispatch({
        type: "chat",
        model,
        message: "查看我的通知、派工、触发条件和通知设置。",
        clientMessageId: "fixture-notice-reads",
      }),
    model,
  );
  assert(result.ok, JSON.stringify(result));
  const [record] = await cli.invocations();
  assert(record, "The fixture CLI did not receive the Mimi turn");
  for (const [i, { name, key }] of tools.entries()) {
    const call = record.tools[i];
    assert.equal(call?.name, name);
    const reply = JSON.parse(call.body).result;
    assert(!reply.isError, JSON.stringify(reply));
    const body = reply.content[0].text;
    const start = body.indexOf("{");
    assert(
      start >= 0 && Object.hasOwn(JSON.parse(body.slice(start)), key),
      name + " returned " + body.slice(0, 320),
    );
  }
  console.log("PASS: four owner notice reads through Electron, Host and the external CLI");
} finally {
  await app?.close();
  await isolated.cleanup();
}
