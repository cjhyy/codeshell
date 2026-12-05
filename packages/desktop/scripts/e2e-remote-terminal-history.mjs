/* global window */
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import { verifyPairedHostTerminal } from "./paired-host-terminal.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-remote-terminal-history-");
let app;
let provider;
try {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const projectId = "terminal-history-fixture";
  const project = join(isolated.home, projectId);
  await mkdir(project);
  const cwd = await realpath(project);
  await mkdir(join(isolated.codeShellHome, "desktop"), { recursive: true });
  await writeFile(
    join(isolated.codeShellHome, "desktop", "projects.json"),
    JSON.stringify({
      version: 2,
      projects: [
        {
          id: projectId,
          name: "Terminal history",
          primaryRootId: "root",
          roots: [{ id: "root", name: "root", path: cwd, canonicalIdentity: cwd, addedAt: 1 }],
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 1,
          revision: 1,
        },
      ],
    }),
    { mode: 0o600 },
  );
  provider = await startMockProviderServer();
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: provider.origin,
  });
  const bootstrap = join(isolated.home, "loopback.cjs");
  await writeFile(
    bootstrap,
    'require("node:os").networkInterfaces = () => ({}); require("node:module").syncBuiltinESMExports();',
  );
  const open = async () => {
    app = await launchCodeShellElectron({
      ...isolated,
      appDir,
      mainEntry: fixture.mainEntry,
      env: fixture.env,
      mainBootstrap: bootstrap,
    });
    const page = await findCodeShellWindow(app);
    await page.evaluate(() =>
      window.codeshell.onDesktopHostStatus((value) => {
        window.terminalHostStatus = value;
      }),
    );
    await page.waitForFunction(() => window.terminalHostStatus === "ready");
    return page;
  };
  const first = await open();
  const localId = "term:desktop-history-fixture";
  const result = await first.evaluate(
    async ({ sessionId, cwd }) => {
      window.hostTerminalText = "";
      window.codeshell.onPtyData((event) => {
        if (event.sessionId === sessionId) window.hostTerminalText += event.data;
      });
      const result = await window.codeshell.ptyStart({ sessionId, cwd });
      await window.codeshell.ptyWrite(
        sessionId,
        "node -p \"['HOST_TERMINAL','READY'].join('_')\"\r",
      );
      return result;
    },
    { sessionId: localId, cwd },
  );
  assert.ok(result.ok, result.detail);
  await first.waitForFunction(() => window.hostTerminalText.includes("HOST_TERMINAL_READY"));
  const remoteId = await verifyPairedHostTerminal(app, first, localId, result.pid, {
    projectId,
    cwd,
  });
  await app.close();
  app = undefined;
  const second = await open();
  const recovered = await second.evaluate(
    async ({ id, cwd }) => {
      const entries = await window.codeshell.ptyRemoteList(cwd);
      const sessionId = "term:shared:post-restart";
      let text = "";
      const off = window.codeshell.onPtyData((event) => {
        if (event.sessionId === sessionId) text += event.data;
      });
      try {
        const result = await window.codeshell.ptyRemoteAttach({
          sessionId,
          remoteId: id,
          cwd,
          cols: 80,
          rows: 24,
        });
        return { result, entry: entries.find((entry) => entry.id === id), text };
      } finally {
        off();
      }
    },
    { id: remoteId, cwd },
  );
  assert.equal(recovered.entry?.live, false);
  assert.deepEqual(recovered.result, { ok: true, live: false });
  assert.match(recovered.text, /PHONE_ORIGIN_SCROLLBACK/);
  console.log(
    "PASS: a paired phone's terminal shared its live shell with Desktop and its scrollback survived a full Electron restart.",
  );
} finally {
  try {
    await app?.close();
  } finally {
    await provider?.close();
    await isolated.cleanup();
  }
}
