// Run via scripts/run-isolated-node-smoke.mjs after building Desktop. Uses the
// actual watchdog intervals, so the first replacement takes about 150 seconds.
/* global window */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated Node smoke runner");
const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-host-stall-");
let application, provider;
try {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  provider = await startMockProviderServer();
  const probe = join(isolated.home, "stall-worker.mjs");
  const receipt = join(isolated.home, "stalled-pid");
  // Inject into the first fixture Host only. Leave its Electron IPC, Node
  // event loop and every other worker alive. Do not signal or kill the Host.
  await writeFile(
    probe,
    `
import threads from "node:worker_threads";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const receipt = ${JSON.stringify(receipt)};
if (!threads.isMainThread) {
  threads.parentPort.on("message", (msg) => {
    if (msg?.command !== "host/health") return;
    writeFileSync(receipt, String(process.pid), { flag: "wx", mode: 0o600 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200_000);
  });
  await import(threads.workerData.realWorker);
} else if (!existsSync(receipt)) {
  threads.Worker = class extends threads.Worker {
    constructor(entry, options) {
      if (entry instanceof URL && entry.pathname.endsWith("/session-index-worker.mjs")) {
        super(new URL(import.meta.url), {
          ...options, workerData: { ...options.workerData, realWorker: entry.href },
        });
      } else super(entry, options);
    }
  };
  syncBuiltinESMExports();
}
`,
    { mode: 0o600 },
  );
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: provider.origin,
    hostProbeModule: pathToFileURL(probe).href,
  });
  application = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    mainEntry: fixture.mainEntry,
    runtimeTimeoutMs: 250_000,
  });
  const page = await findCodeShellWindow(application);
  await page.waitForFunction(() => typeof window.codeshell?.onDesktopHostStatus === "function");
  await page.evaluate(() => {
    window.hostStates = [];
    window.codeshell.onDesktopHostStatus((state) => window.hostStates.push(state));
  });
  await page.waitForFunction(() => window.hostStates.at(-1) === "ready");
  const waitForDirectory = () =>
    page.waitForFunction(async () => {
      const bridge = window.codeshell.sessionV3;
      const page = await bridge.listProject(bridge.unassignedProject, 1);
      return page?.projectId === bridge.unassignedProject && Array.isArray(page.sessions);
    });
  const read = () =>
    page.evaluate(async () => {
      const api = window.codeshell;
      // Directory pages use a separate reader. The approval log exercises the
      // same serial storage worker as the health check.
      await api.approvalLog.list({ limit: 1 });
      await api.getSettings("user");
      return api.projectRegistry.list();
    });
  await waitForDirectory();
  const projects = await read();
  await fixture.assertWorker(application, { requireWorker: false });
  for (let i = 0; i < 100; i++) {
    if (await readFile(receipt, "utf8").catch(() => "")) break;
    await delay(500);
  }
  const stalledPid = Number(await readFile(receipt, "utf8"));
  // This is an ordinary renderer request over the same route users exercise.
  // Confirm it really stops making progress before the watchdog takes over.
  const staleRead = read().then(
    () => "completed",
    () => "rejected",
  );
  assert.equal(await Promise.race([staleRead, delay(1_000, "pending")]), "pending");
  await page.waitForFunction(
    () => window.hostStates.includes("reconnecting") && window.hostStates.at(-1) === "ready",
    undefined,
    { timeout: 195_000 },
  );
  const rows = (await readFile(join(isolated.home, "spawned-hosts.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pid, stalledPid);
  assert.notEqual(rows[1].pid, rows[0].pid);
  assert.equal(rows[1].ppid, rows[0].ppid);
  assert.equal(await staleRead, "rejected");
  await waitForDirectory();
  assert.deepEqual(await read(), projects);
  console.log(
    "PASS: a blocked storage worker was replaced and the same window reads projects again",
  );
} finally {
  await application?.close();
  await provider?.close();
  await isolated.cleanup();
}
