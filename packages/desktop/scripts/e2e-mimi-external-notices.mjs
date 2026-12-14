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
const legacySessionId = "2c5aef10-d1f1-41b9-8d38-53c6a2e1b97b";
const archivedSessionId = "2c5aef10-d1f1-41b9-8d38-53c6a2e1b97c";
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
  for (const sessionId of [legacySessionId, archivedSessionId]) {
    const dir = join(isolated.codeShellHome, "sessions", sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify({
      sessionId,
      cwd: isolated.home,
      startedAt: Date.now(),
      provider: "legacy-runtime",
      model: "claude-code/opus",
      title: "Fixture legacy work",
      kind: "work",
      origin: "desktop",
      ...(sessionId === archivedSessionId ? { archivedAt: Date.now() } : {}),
    }));
  }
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
      ...cli.environment,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
    },
  });
  const win = await findCodeShellWindow(app);
  const bells = await win.evaluate(async ({ legacySessionId, archivedSessionId }) => {
    const pet = globalThis.codeshell.pet;
    const legacy = await pet.getSessionBell(legacySessionId);
    const archived = await pet.getSessionBell(archivedSessionId);
    const armed = await pet.setSessionBell(legacySessionId, true);
    return { legacy, archived, armed };
  }, { legacySessionId, archivedSessionId });
  const beforeChat = { claude: await cli.invocations(), codex: await cli.codexEvents() };
  console.log("Cold notice bell eligibility", JSON.stringify({ ...bells, ...beforeChat }));
  assert.equal(bells.legacy.available, true);
  assert.equal(bells.legacy.on, false);
  assert.equal(bells.archived.available, false);
  assert.equal(bells.armed.available, true);
  assert.equal(bells.armed.on, true);
  assert.deepEqual(beforeChat, { claude: [], codex: [] });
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
  const records = await cli.invocations();
  assert.equal(records.length, 1, "Only the explicit Mimi turn reaches the fixture CLI");
  const [record] = records;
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
