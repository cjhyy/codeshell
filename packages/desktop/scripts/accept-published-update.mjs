/* Real released installer -> stock renderer updater -> installed target on an ephemeral CI runner. */
/* global window */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { seedOfflinePluginBootstrap } from "./electron-harness.mjs";
import {
  assertHostedWindowsNsis,
  assertInstalledRegistration,
  assertNsisPreflight,
  assertNsisRegistrationContents,
  nsisInstallArguments,
  NSIS_IDENTITY,
} from "./windows-nsis-acceptance.mjs";

const run = promisify(execFile);
const windows = process.platform === "win32";
assert.ok(windows || process.platform === "linux");
assert.equal(process.env.GITHUB_REPOSITORY, "cjhyy/codeshell");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
if (windows) assertHostedWindowsNsis();
const [sourceTag, targetTag] = process.argv.slice(2);
for (const tag of [sourceTag, targetTag])
  assert.match(tag, /^v\d+\.\d+\.\d+(?:-(?:rc|beta)\.\d+)?$/);
assert.notEqual(sourceTag, targetTag);
const root = await mkdtemp(join(await realpath(process.env.RUNNER_TEMP), "published-update-"));
const here = dirname(fileURLToPath(import.meta.url));
const assets = new Map(),
  requests = [];
const source = sourceTag.slice(1),
  target = targetTag.slice(1);
const name = (version) =>
  windows ? `code-shell-Setup-${version}.exe` : `code-shell-${version}.AppImage`;
const manifest = windows ? "latest.yml" : "latest-linux.yml";
const receipt = {
  source,
  target,
  platform: process.platform,
  arch: process.arch,
  status: "failed",
  phase: "download",
  assets: [],
  states: [],
  requests,
};
const receiptPath = join(process.env.RUNNER_TEMP, "published-update-receipt.json");
async function checkpoint(phase) {
  receipt.phase = phase;
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  console.log("Published update phase: " + phase);
}
async function hash(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
async function download(tag, names, dir) {
  await mkdir(dir);
  const { stdout } = await run("gh", [
    "release",
    "view",
    tag,
    "--repo",
    "cjhyy/codeshell",
    "--json",
    "assets,tagName",
  ]);
  const release = JSON.parse(stdout);
  assert.equal(release.tagName, tag);
  for (const assetName of names) {
    const asset = release.assets.find((a) => a.name === assetName);
    assert.match(asset?.digest ?? "", /^sha256:[0-9a-f]{64}$/);
    const file = join(dir, assetName);
    await run(
      "gh",
      [
        "release",
        "download",
        tag,
        "--repo",
        "cjhyy/codeshell",
        "--pattern",
        assetName,
        "--dir",
        dir,
      ],
      { timeout: 240_000 },
    );
    const digest = await hash(file);
    assert.equal("sha256:" + digest, asset.digest);
    assert.equal((await stat(file)).size, asset.size);
    receipt.assets.push({ tag, name: assetName, sha256: digest });
    assets.set(assetName, { file, size: asset.size, digest });
  }
}
async function until(check, label, timeout = 90_000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(300);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + label);
}
async function windowsInstallationSnapshot() {
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-File", join(here, "windows-nsis-observe.ps1")],
    { timeout: 30_000 },
  );
  return JSON.parse(stdout.replace(/^\uFEFF/, ""));
}
function environmentForApp(home, origin) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/(?:token|secret|password|api[_-]?key|^ACTIONS_|^GITHUB_|^INPUT_)/i.test(key))
      delete env[key];
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CODE_SHELL_HOME: join(home, ".code-shell"),
    CODESHELL_UPDATE_FEED: origin,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    ...(receipt.linuxRuntime === "extract-and-run" ? { APPIMAGE_EXTRACT_AND_RUN: "1" } : {}),
  };
}
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname.slice(1),
    asset = assets.get(path);
  if (!asset || !["GET", "HEAD"].includes(req.method)) {
    res.writeHead(404);
    res.end();
    return;
  }
  requests.push({ method: req.method, name: path, range: Boolean(req.headers.range) });
  const single = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  const start = single ? Number(single[1]) : 0,
    end = single && single[2] ? Number(single[2]) : asset.size - 1;
  if (start < 0 || end < start || end >= asset.size) {
    res.writeHead(416);
    res.end();
    return;
  }
  res.writeHead(single ? 206 : 200, {
    "Content-Type": path.endsWith(".yml") ? "text/yaml" : "application/octet-stream",
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    ...(single && { "Content-Range": `bytes ${start}-${end}/${asset.size}` }),
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(asset.file, { start, end });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
});
let child, browser, appLog;
try {
  await checkpoint("download");
  await download(
    sourceTag,
    [name(source), ...(windows ? [name(source) + ".blockmap"] : [])],
    join(root, "source"),
  );
  await download(
    targetTag,
    [name(target), manifest, ...(windows ? [name(target) + ".blockmap"] : [])],
    join(root, "target"),
  );
  assert.ok(
    (await readFile(assets.get(manifest).file, "utf8"))
      .split(/\r?\n/)
      .includes("version: " + target),
  );
  await checkpoint("install-source");
  const installation = join(root, windows ? NSIS_IDENTITY.product : "app"),
    home = join(root, "home"),
    profile = join(home, "electron-profile");
  await mkdir(profile, { recursive: true });
  await mkdir(join(home, ".code-shell"), { recursive: true });
  await seedOfflinePluginBootstrap(join(home, ".code-shell"));
  await writeFile(
    join(home, ".code-shell", "settings.json"),
    JSON.stringify({ autoUpdates: true }),
  );
  const marker = join(home, ".code-shell", "update-acceptance-marker");
  await writeFile(marker, "owned profile survives " + source + " to " + target, { flag: "wx" });
  let executable, installedProof, targetProof, initial;
  if (windows) {
    initial = await windowsInstallationSnapshot();
    assertNsisPreflight(initial);
    await run(assets.get(name(source)).file, nsisInstallArguments(installation, root), {
      timeout: 180_000,
    });
    assertInstalledRegistration(await windowsInstallationSnapshot(), installation, source, initial);
    executable = join(installation, NSIS_IDENTITY.executable);
    installedProof = join(installation, "resources", "app.asar");
    const unpack = join(root, "unpacked"),
      verified = join(root, "expected");
    await run("7z", ["x", "-y", "-o" + unpack, assets.get(name(target)).file], {
      maxBuffer: 8 * 1024 * 1024,
    });
    await run("7z", [
      "x",
      "-y",
      "-o" + verified,
      join(unpack, "$PLUGINSDIR", "app-64.7z"),
      "resources/app.asar",
    ]);
    targetProof = await hash(join(verified, "resources", "app.asar"));
  } else {
    // Prefer the published image's normal FUSE entry point. On hosts without
    // the device, use the AppImage runtime's own unprivileged extraction mode.
    const fuse = await stat("/dev/fuse").catch(() => null);
    receipt.linuxRuntime = fuse?.isCharacterDevice() ? "fuse" : "extract-and-run";
    await mkdir(installation);
    executable = join(installation, "code-shell.AppImage");
    await copyFile(assets.get(name(source)).file, executable);
    await chmod(executable, 0o755);
    installedProof = executable;
    targetProof = assets.get(name(target)).digest;
  }
  receipt.sourceInstalledSha256 = await hash(installedProof);
  receipt.targetInstalledSha256 = targetProof;
  assert.notEqual(receipt.sourceInstalledSha256, targetProof);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port;
  const env = environmentForApp(home, origin);
  await checkpoint("start-source");
  appLog = createWriteStream(join(root, "app.log"), { flags: "wx" });
  child = spawn(
    executable,
    [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.pipe(appLog, { end: false });
  child.stderr.pipe(appLog, { end: false });
  let launchError;
  child.once("error", (e) => (launchError = e));
  const port = await until(async () => {
    if (launchError) throw launchError;
    if (child.exitCode !== null) throw Error("Released source exited " + child.exitCode);
    const content = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => null);
    const port = Number(content?.split(/\r?\n/)[0]);
    return Number.isInteger(port) && port > 0 && port < 65536 && port;
  }, "source workbench CDP");
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const page = await until(async () => {
    for (const page of browser.contexts().flatMap((c) => c.pages())) {
      if (!page.url().startsWith("file:")) continue;
      if (
        await page
          .evaluate(() => typeof window.codeshell?.getAppVersion === "function")
          .catch(() => false)
      )
        return page;
    }
  }, "released workbench");
  assert.equal(await page.evaluate(() => window.codeshell.getAppVersion()), source);
  async function waitStatus(kind, timeout) {
    return until(
      async () => {
        const s = await page.evaluate(() => window.codeshell.getUpdaterStatus());
        if (receipt.states.at(-1) !== s.kind) receipt.states.push(s.kind);
        if (s.kind === "error" || s.kind === "manual-required")
          throw Error(
            "Updater " + s.kind + ": " + String(s.message ?? s.reason ?? "").slice(0, 300),
          );
        return s.kind === kind && s;
      },
      kind,
      timeout,
    );
  }
  await checkpoint("check");
  await page.evaluate(() => window.codeshell.checkForUpdate());
  assert.equal((await waitStatus("available")).version, target);
  await checkpoint("download-target");
  await page.evaluate(() => window.codeshell.downloadUpdate());
  assert.equal((await waitStatus("downloaded", 240_000)).version, target);
  assert.ok(
    requests.some((r) => r.name === manifest) && requests.some((r) => r.name === name(target)),
  );
  await checkpoint("install-target");
  await page
    .evaluate(() => window.codeshell.installUpdate())
    .catch((err) => {
      if (!/closed|destroyed/i.test(err.message)) throw err;
    });
  await until(() => child.exitCode !== null || child.signalCode, "original app exit");
  if (windows) {
    // The stock updater opens the assisted NSIS wizard after the user clicks Install.
    // The released installer can ask for the scope again even for an existing HKCU install.
    const cached = join(
      initial.knownFolders.local,
      NSIS_IDENTITY.cacheDirectory,
      "pending",
      name(target),
    );
    const { stdout } = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(here, "windows-update-install-mode.ps1"),
        "-InstallerPath",
        cached,
        "-ExpectedSha256",
        assets.get(name(target)).digest,
        "-ExistingDirectory",
        installation,
      ],
      { timeout: 85_000 },
    );
    receipt.windowsInstallMode = JSON.parse(stdout.trim());
    console.log("Published update install scope:", JSON.stringify(receipt.windowsInstallMode));
  }
  let previousSize = 0,
    previousMtime = 0;
  await until(
    async () => {
      const file = await stat(installedProof).catch(() => null);
      if (!file || !file.size || (file.size === previousSize && file.mtimeMs === previousMtime))
        return false;
      const digest = await hash(installedProof).catch(() => null);
      if (!digest) return false; // The installer may hold an exclusive Windows file handle.
      previousSize = file.size;
      previousMtime = file.mtimeMs;
      receipt.observedInstalledSha256 = digest;
      return digest === targetProof;
    },
    "installed target digest",
    180_000,
  );
  if (windows)
    await until(async () => {
      const snapshot = await windowsInstallationSnapshot();
      try {
        assertNsisRegistrationContents(snapshot, installation, target, initial);
        return true;
      } catch {
        return false;
      }
    }, "updated registration");
  assert.equal(
    await readFile(marker, "utf8"),
    "owned profile survives " + source + " to " + target,
  );
  await checkpoint("installed");
  receipt.status = "passed";
} catch (error) {
  receipt.failure = String(error.message ?? error).slice(0, 420);
  if (windows && receipt.phase === "install-target") {
    try {
      const snapshot = await windowsInstallationSnapshot();
      const locations = snapshot.registry.filter((r) => r.present && r.values?.InstallLocation);
      receipt.windowsInstallState = {
        versions: [...new Set(snapshot.registry.flatMap((r) => r.values?.DisplayVersion ?? []))],
        location: locations.map((r) => {
          const path = r.values.InstallLocation.toLowerCase();
          const expected = join(root, NSIS_IDENTITY.product).toLowerCase();
          return path === expected
            ? "expected"
            : path.startsWith(expected + "\\")
              ? "nested"
              : "other";
        }),
        productProcesses: snapshot.processes.length,
      };
    } catch (cause) {
      receipt.windowsObservationError = String(cause.message ?? cause).slice(0, 180);
    }
  }
  // Capture only launch diagnostics needed to differentiate FUSE/sandbox/startup errors.
  const diagnostic = await readFile(join(root, "app.log"), "utf8").catch(() => "");
  receipt.runtimeErrors = diagnostic
    .split(/\r?\n/)
    .filter((x) =>
      /fuse|sandbox_helper|setuid sandbox|suid sandbox|zygote|No usable|not permitted|display server|failed to open|shared libraries|dlopen/i.test(
        x,
      ),
    )
    .slice(-10)
    .map((x) => x.slice(0, 250));
  process.exitCode = 1;
} finally {
  if (browser?.isConnected()) await browser.close().catch(() => {});
  if (child && child.exitCode === null && !child.signalCode) child.kill();
  // A relaunched installed app or its updater may inherit the old stdout handles.
  // Closing our pipe ends lets this verifier finish after saving its evidence.
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  child?.unref();
  appLog?.end();
  server.closeAllConnections();
  if (server.listening) await new Promise((r) => server.close(r));
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  console.log(
    JSON.stringify({
      status: receipt.status,
      phase: receipt.phase,
      source,
      target,
      failure: receipt.failure,
      runtimeErrors: receipt.runtimeErrors,
    }),
  );
}
