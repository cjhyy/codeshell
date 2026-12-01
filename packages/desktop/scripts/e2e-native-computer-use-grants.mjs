/** Workbench → native worker → host-owned MCP → app grant → recording fixture driver. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { installComputerUseStandIn } from "./computer-use-stand-in.mjs";
import { discoveredFixtureCall } from "./operation-tool-discovery-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import { waitFor } from "./external-computer-use-acceptance-kit.mjs";

process.env[ACCEPTANCE_MOCK_KEYCHAIN_ENV] = "1";
const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("cs-native-cua-");
const cwd = join(isolated.codeShellHome, "no-repo");
const sid = "native-control-fixture";
const toolName = "mcp_host_cua-driver_click";
let app, provider, win, probeError;
try {
  const standIn = await installComputerUseStandIn(join(isolated.home, "stand-in"));
  provider = await startMockProviderServer({
    scriptResponse: async (body) => {
      try {
        if (!body.tools?.length) return { scenario: "plain-text", text: "Fixture title" };
        const messages = body.messages ?? [];
        const lastPrompt = messages.findLastIndex((m) => m.role === "user");
        const recent = messages.slice(lastPrompt + 1);
        const toolResult = (id) => recent.find((m) => m.role === "tool" && m.tool_call_id === id);
        if (toolResult("action"))
          return { scenario: "plain-text", text: "Completed the fixture turn." };
        return {
          scenario: "tool-call",
          toolCall: discoveredFixtureCall(
            body.tools.map((t) => t.function.name),
            toolResult("discover"),
            { id: "action", toolName, args: { pid: 1, element_index: 2 } },
            "discover",
          ),
        };
      } catch (error) {
        probeError =
          String(error) +
          " " +
          String(body.messages?.filter((m) => m.role === "tool").at(-1)?.content).slice(0, 1200);
        return { scenario: "plain-text", text: "Fixture discovery failed." };
      }
    },
  });
  await mkdir(cwd, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      featureFlags: { computer_use_cua: true },
      credentials: [
        { id: "fixture", catalogId: "deepseek", apiKey: "fixture", baseUrl: provider.baseUrl },
      ],
      modelConnections: [
        {
          id: "fixture",
          catalogId: "deepseek",
          tag: "text",
          model: "deepseek-v4-flash",
          credentialId: "fixture",
        },
      ],
      defaults: { text: "fixture" },
    }),
    { mode: 0o600 },
  );
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: {
      CODESHELL_E2E_COMPUTER_USE_BUNDLE: standIn.bundle,
      CODESHELL_E2E_STOP_SHORTCUT: "virtual",
    },
  });
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox.bind(dialog);
    globalThis.fixtureGrantRequests = 0;
    dialog.showMessageBox = (win, options) => {
      if (options?.title !== "电脑操控授权") return original(win, options);
      assertFixture(options);
      globalThis.fixtureGrantRequests++;
      return Promise.resolve({ response: globalThis.fixtureDeny ? 0 : 2, checkboxChecked: false });
    };
    function assertFixture(options) {
      if (
        !options.message.includes("com.example.acceptance") ||
        !options.detail.startsWith("/Applications/Fixture.app")
      )
        throw new Error("Unexpected fixture target");
    }
  });
  win = await findCodeShellWindow(app);
  await waitFor(
    async () => (await standIn.helperLaunches()).some((c) => c.helper === "launch serve"),
    "stand-in daemon startup",
  );
  const run = async (text) => {
    await win.evaluate(
      async ({ text, sid, cwd }) => {
        await globalThis.codeshell.run(text, {
          cwd,
          sessionId: sid,
          model: "fixture",
          permissionMode: "default",
          clientMessageId: text,
        });
      },
      { text, sid, cwd },
    );
    assert(!probeError, probeError);
  };
  await run("grant-first");
  await waitFor(
    async () => probeError || (await standIn.driverCalls()).length === 1,
    "the native worker's first app call",
  );
  assert(!probeError, probeError);
  await run("grant-reuse");
  await waitFor(
    async () => (await standIn.driverCalls()).length === 2,
    "a second native turn using its grant",
  );
  assert.equal(await app.evaluate(() => globalThis.fixtureGrantRequests), 1);
  const grants = await win.evaluate(
    async () => (await globalThis.codeshell.computerUse.status()).applicationGrants,
  );
  assert.equal(grants.length, 1);
  await win.evaluate((id) => globalThis.codeshell.computerUse.revokeApp(id), grants[0].id);
  await app.evaluate(() => {
    globalThis.fixtureDeny = true;
  });
  await run("grant-deny");
  await waitFor(
    async () => await app.evaluate(() => globalThis.fixtureGrantRequests === 2),
    "the native worker's revoked grant",
  );
  assert.equal((await standIn.driverCalls()).length, 2);
  console.log(
    "Native workbench app grant: two allowed calls, one permission choice, zero driver calls after revocation.",
  );
} finally {
  await app?.close();
  await provider?.close();
  await isolated.cleanup();
}
