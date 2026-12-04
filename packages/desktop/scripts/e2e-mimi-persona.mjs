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
const isolated = await makeIsolatedElectronHome("codeshell-persona-");
let app;
try {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const model = "claude-code/sonnet";
  const shiro = { name: "Shiro", voice: "fixture-shiro-tone" };
  const maki = { name: "Maki", voice: "fixture-maki-tone" };
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      featureFlags: { external_agent_runtime: true, external_host_tools: true },
      pet: {
        chatModelKey: model,
        persona: {
          overrides: {
            shiro: { speakingStyle: shiro.voice },
            maki: { speakingStyle: maki.voice },
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  const cli = await installExternalCliFixture(join(isolated.home, "cli"));
  await cli.script([{ expectPersona: shiro }, { expectPersona: maki }]);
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
  await win.evaluate(() => globalThis.codeshell.pet.setPresence({ appearance: "shiro-sprite" }));
  const send = (id) =>
    win.evaluate(
      async ({ model, id }) => {
        return globalThis.codeshell.pet.dispatch({
          type: "chat",
          model,
          message: "说声早安",
          clientMessageId: id,
        });
      },
      { model, id },
    );
  let reply = await send("fixture-persona-shiro");
  assert(reply.ok, JSON.stringify(reply));
  await win.evaluate(() =>
    globalThis.codeshell.updateSettings("user", { pet: { persona: { preset: "maki" } } }),
  );
  reply = await send("fixture-persona-maki");
  assert(reply.ok, JSON.stringify(reply));
  const records = await cli.invocations();
  assert.deepEqual(
    records.map((record) => [record.step.expectPersona?.name, record.personaMatched]),
    [
      ["Shiro", true],
      ["Maki", true],
    ],
  );
  console.log(
    "PASS: appearance and explicit preset reached the external CLI system prompt on consecutive turns.",
  );
} finally {
  await app?.close();
  await isolated.cleanup();
}
