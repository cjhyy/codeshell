/* global document, location, performance, window */
// Compare packaged versions on the same machine, with a fresh profile per sample.
// node scripts/run-isolated-node-smoke.mjs [--private-keyring] packages/desktop/scripts/benchmark-packaged-startup.mjs [--build-receipt] <package-or-receipt> <new-report.json>
// On Linux, run under a display and supply --private-keyring to the isolated runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, release } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readPackagedUiBuildReceipt } from "./run-packaged-ui-acceptance.mjs";
import {
  ACCEPTANCE_APP_NAME,
  findCodeShellWindow,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { preparePackagedPetFixture } from "./packaged-pet-fixture.mjs";

assert.ok(["darwin", "linux", "win32"].includes(process.platform), "Unsupported desktop OS");
const mockKeychain = process.platform === "darwin";
assert.equal(process.env.NODE_ENV, "test", "Use scripts/run-isolated-node-smoke.mjs");
assert.equal(process.env.CODE_SHELL_TEST_HOME, join(process.env.HOME, ".code-shell"));
const args = process.argv.slice(2);
const withReceipt = args[0] === "--build-receipt";
if (withReceipt) args.shift();
assert.equal(args.length, 2, "Expected [--build-receipt] <package-or-receipt> <new-report.json>");
const [input, output] = args.map((path) => resolve(path));
const receipt = withReceipt
  ? await readPackagedUiBuildReceipt(input, {
      sourceHead: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        encoding: "utf8",
        timeout: 5_000,
      }).trim(),
    })
  : undefined;
const officialApp = receipt?.appRoot ?? input;
const timings = [];
const timestamp = new Date().toISOString();
let product;

async function measure() {
  const root = await makeIsolatedElectronHome("codeshell-startup-");
  const home = join(root.home, "profile");
  const codeShellHome = join(home, ".code-shell");
  const isolated = { home, codeShellHome, userDataDir: join(home, "chromium") };
  let fixture;
  let launchAttempted = false;
  let app;
  let failure;
  let sample;
  try {
    await mkdir(codeShellHome, { recursive: true, mode: 0o700 });
    await seedOfflinePluginBootstrap(codeShellHome);
    await writeFile(join(codeShellHome, "settings.json"), JSON.stringify({ autoUpdates: false }), {
      mode: 0o600,
    });
    fixture = await preparePackagedPetFixture({
      officialApp,
      isolated,
      fixtureRoot: root.home,
      origin: "http://127.0.0.1:9",
      requireWorkerEvidence: false,
      mockKeychain,
    });
    const integrity = fixture.diagnosticContext();
    if (receipt) {
      assert.equal(integrity.asarSHA256, receipt.appAsarSha256, "Package differs from its build");
      assert.equal(integrity.managedNodeManifestSHA256, receipt.managedNodeManifestSha256);
    }
    launchAttempted = true;
    app = await fixture.launch();
    const main = await app.evaluate(({ app }) => ({
      created: app.getAppMetrics().find(({ pid }) => pid === process.pid)?.creationTime,
      mockKeychain: app.commandLine.hasSwitch("use-mock-keychain"),
      name: app.getName(),
      version: app.getVersion(),
      electron: process.versions.electron,
    }));
    assert.equal(main.mockKeychain, mockKeychain);
    if (mockKeychain) assert.equal(main.name, ACCEPTANCE_APP_NAME);
    assert(Number.isFinite(main.created) && main.created > 0);
    const page = await findCodeShellWindow(app);
    await page.waitForFunction(
      () =>
        location.protocol === "file:" &&
        location.pathname.endsWith("/out/renderer/index.html") &&
        !location.search &&
        typeof window.codeshell === "object" &&
        document.querySelector("#root")?.childElementCount &&
        performance.getEntriesByName("first-contentful-paint", "paint").length > 0,
    );
    const paint = await page.evaluate(() => {
      const entry = performance.getEntriesByName("first-contentful-paint", "paint")[0];
      return { timeOrigin: performance.timeOrigin, afterNavigationMs: entry.startTime };
    });
    const native = await app.browserWindow(page);
    try {
      assert(await native.evaluate((win) => win.isVisible()), "Primary window must be visible");
    } finally {
      await native.dispose();
    }
    const elapsed = paint.timeOrigin + paint.afterNavigationMs - main.created;
    assert(
      Number.isFinite(elapsed) && elapsed > 0 && elapsed < 120_000,
      "Invalid main birth/FCP clock alignment",
    );
    const identity = {
      version: main.version,
      electron: main.electron,
      appTreeSHA256: integrity.appTreeSHA256,
      ...(receipt && { sourceHead: receipt.sourceHead }),
    };
    if (product) assert.deepEqual(identity, product);
    product = identity;
    sample = {
      processToFirstContentfulPaintMs: Math.round(elapsed),
      navigationToFirstContentfulPaintMs: Math.round(paint.afterNavigationMs),
    };
  } catch (error) {
    failure = error;
  }
  try {
    await app?.close();
  } catch (error) {
    failure ??= error;
  }
  if (launchAttempted && !(await fixture.canCleanup()))
    throw new Error(`Packaged exit was not confirmed; retained ${root.home}`, { cause: failure });
  await root.cleanup();
  if (failure) throw failure;
  return sample;
}

for (let index = 0; index < 10; index++) {
  timings.push(await measure());
  console.log(`Launch ${index + 1}: ${timings[index].processToFirstContentfulPaintMs} ms`);
}
const sorted = timings.map((row) => row.processToFirstContentfulPaintMs).sort((a, b) => a - b);
const report = {
  schemaVersion: 1,
  timestamp,
  product,
  system: {
    platform: process.platform,
    release: release(),
    ...(process.platform === "darwin" && {
      macOS: execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
      darwin: release(),
    }),
    arch: process.arch,
    cpu: cpus()[0].model,
  },
  conditions:
    "Ten fresh processes and profiles, primed OS file cache from package verification before each launch, startup inspector pause and network guard included." +
    { darwin: " Chromium mock Keychain.", linux: " Private SecretService.", win32: "" }[
      process.platform
    ],
  metric:
    "Primary renderer first-contentful-paint minus OS-reported creationTime of the packaged Main process (ms).",
  samples: timings,
  medianMs: (sorted[4] + sorted[5]) / 2,
  p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  maxMs: sorted.at(-1),
};
await writeFile(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
console.log(`Median ${report.medianMs} ms; saved ${output}`);
