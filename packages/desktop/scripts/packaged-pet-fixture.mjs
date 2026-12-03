import { guardedWorkerTree } from "./guarded-worker-tree.mjs";
import assert from "node:assert/strict";
import childrenModule from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { _electron } from "playwright";
import { mockKeychainBootstrapSource } from "./electron-harness.mjs";
import { ensureElectronKeychainContext } from "./electron-keychain-preflight.mjs";
import { watchElectronTestProcess } from "./electron-test-watchdog.mjs";
import { createPackagedSignalDiagnostics } from "./packaged-signal-diagnostics.mjs";
import { snapshotElectronTestProcesses } from "./electron-test-process-snapshot.mjs";
import { preloadPausedPackagedMain } from "./packaged-main-preload.mjs";
import { capturePackagedAppIntegrity } from "./packaged-app-integrity.mjs";
import { canCleanupPackagedProcesses } from "./packaged-process-exits.mjs";
import { describePackagedAppLayout } from "./packaged-app-layout.mjs";
import { readPackagedLinuxEnvironment } from "./packaged-linux-environment.mjs";
import { installWindowsElectronDirectTransport } from "./windows-electron-direct-transport.mjs";
import {
  createPackagedLaunchDiagnostics,
  createPackagedStartupObservation,
} from "./packaged-startup-observation.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

export async function preparePackagedPetFixture({
  officialApp,
  isolated,
  origin,
  fixtureRoot,
  keychainReferenceFile,
  mockKeychain = false,
  requireWorkerEvidence = true,
  legacyMainWorker = false,
  appImageRuntime,
  onLaunchError,
  launchDiagnostics = false,
}) {
  assert.ok(!mockKeychain || (process.platform === "darwin" && !keychainReferenceFile));
  assert.equal(typeof requireWorkerEvidence, "boolean");
  assert.equal(typeof launchDiagnostics, "boolean");
  if (appImageRuntime) {
    assert.equal(process.platform, "linux");
    assert.equal(requireWorkerEvidence, false, "AppImage fixture covers manifest UI only");
    assert.equal(officialApp, appImageRuntime.appRoot);
  }
  officialApp = await realpath(resolve(officialApp));
  keychainReferenceFile = keychainReferenceFile && (await realpath(keychainReferenceFile));
  const layout = describePackagedAppLayout(officialApp);
  const executable = await realpath(layout.executable);
  const launcherExecutable = appImageRuntime?.launcherExecutable ?? executable;
  const { resources } = layout;
  const resourcesURLPrefix = pathToFileURL(resources + sep).href;
  const managedNode = await realpath(layout.managedNode);
  const before = await capturePackagedAppIntegrity(officialApp);
  // Persist before starting Electron, so assertion failures cannot lose the
  // baseline needed for a complete before/after failure receipt.
  await writeFile(join(fixtureRoot, "official-app-before.json"), JSON.stringify(before), {
    mode: 0o600,
    flag: "wx",
  });
  const bootstrap = join(isolated.home, "packaged-pet-bootstrap.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./packaged-pet-bootstrap.mjs", import.meta.url))],
    outfile: bootstrap,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["electron"],
  });
  // Inject the fixture only in this temporary profile. The imported Host entry
  // and the rest of the signed app still come from the installed package.
  const hostWrapper = join(isolated.home, "packaged-host-wrapper.mjs");
  await writeFile(
    hostWrapper,
    [
      'import { createRequire } from "node:module";',
      'import { pathToFileURL } from "node:url";',
      "createRequire(import.meta.url)(process.env.CODESHELL_OFFICIAL_BOOTSTRAP);",
      "await import(pathToFileURL(process.env.CODESHELL_OFFICIAL_HOST_ENTRY).href);",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  const environment = {};
  for (const key of [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "USER",
    "USERNAME",
    "LOGNAME",
    "SECURITYSESSIONID",
  ])
    if (process.env[key]) environment[key] = process.env[key];
  const temporary = join(isolated.home, "tmp");
  await mkdir(temporary, { mode: 0o700 });
  if (process.platform === "win32") {
    environment.APPDATA = join(isolated.home, "AppData/Roaming");
    environment.LOCALAPPDATA = join(isolated.home, "AppData/Local");
    await Promise.all(
      [environment.APPDATA, environment.LOCALAPPDATA].map((path) =>
        mkdir(path, { recursive: true, mode: 0o700 }),
      ),
    );
  }
  if (process.platform === "linux") Object.assign(environment, readPackagedLinuxEnvironment());
  Object.assign(environment, {
    HOME: isolated.home,
    USERPROFILE: isolated.home,
    CODE_SHELL_HOME: isolated.codeShellHome,
    CODE_SHELL_TEST_HOME: isolated.codeShellHome,
    CODE_SHELL_NO_DEVTOOLS: "1",
    CODE_SHELL_DISABLE_UPDATE_CHECK: "1",
    DISABLE_AUTOUPDATER: "1",
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    XDG_CONFIG_HOME: join(isolated.home, ".config"),
    XDG_DATA_HOME: join(isolated.home, ".local/share"),
    NODE_USE_ENV_PROXY: "0",
    CODESHELL_COST_SMOKE_ORIGIN: origin,
    CODESHELL_COST_SMOKE_HOME_ID: hash(isolated.home),
    CODESHELL_COST_SMOKE_GUARD_LOG: join(isolated.home, "network-guard.jsonl"),
    CODESHELL_OFFICIAL_FIXTURE_ROOT: fixtureRoot,
    CODESHELL_OFFICIAL_NODE: managedNode,
    CODESHELL_OFFICIAL_WORKER_EXECUTABLE: executable,
    CODESHELL_OFFICIAL_BOOTSTRAP: bootstrap,
    CODESHELL_OFFICIAL_HOST_WRAPPER: hostWrapper,
    CODESHELL_OFFICIAL_USER_DATA: isolated.userDataDir,
    ...(legacyMainWorker && { CODESHELL_OFFICIAL_011_MAIN_WORKER: "1" }),
  });
  // Never inherit APPIMAGE/APPDIR. Only the actual ELF runtime may supply them.
  if (appImageRuntime) Object.assign(environment, appImageRuntime.environment);
  if (mockKeychain) {
    const path = join(isolated.home, "packaged-mock-keychain.cjs");
    await writeFile(path, mockKeychainBootstrapSource(isolated.home), { mode: 0o600 });
    environment.CODESHELL_OFFICIAL_MOCK_KEYCHAIN = "1";
  }
  const children = [];
  const processMonitors = [];
  const signalDiagnostics = createPackagedSignalDiagnostics();
  const monitorsByChild = new Map();
  const workers = new Set();
  const verifiedMains = new Set();
  const verifiedWorkerMains = new Set();
  const mainPidByChild = new Map();
  const mainBirthByChild = new Map();
  const windowsTransports = [];
  const transportFailures = [];
  const startupObservation = createPackagedStartupObservation();
  const passiveLaunchDiagnostics =
    launchDiagnostics && process.platform === "win32"
      ? createPackagedLaunchDiagnostics({ redactRoots: [fixtureRoot, isolated.home, officialApp] })
      : undefined;
  let launchFailed = false;
  const terminateChild = async (child) => {
    const monitor = monitorsByChild.get(child);
    assert.ok(monitor?.terminate, "Captured Main identity is unproven; private HOME retained");
    const settlement = await monitor.terminate();
    assert.equal(settlement.status, "cleaned", "Captured Main exit is unproven; HOME retained");
    return settlement;
  };
  return {
    env: environment,
    managedNode,
    managedNodeVersion: before.managedNode.version,
    recordLaunchFailure() {
      passiveLaunchDiagnostics?.failed();
    },
    async probeFirstWindow(application) {
      await passiveLaunchDiagnostics?.probeWindows(application);
    },
    diagnosticContext() {
      return {
        root: fixtureRoot,
        home: isolated.home,
        appRoot: officialApp,
        executable,
        executableSHA256: before.executableSHA256,
        asarSHA256: before.asarSHA256,
        managedNodeManifestSHA256: before.managedNodeManifestSHA256,
        appTreeSHA256: before.appTreeSHA256,
      };
    },
    async launch() {
      if (!mockKeychain)
        ensureElectronKeychainContext({
          home: isolated.home,
          environment: {
            ...environment,
            CODESHELL_MACOS_DEFAULT_KEYCHAIN_REFERENCE: keychainReferenceFile,
          },
        });
      // No app directory/script argument: this executable must load its
      // own Resources/app.asar Main/preload/renderer. Its actual worker uses
      // this executable in Node mode; the synthetic plugin uses managed Node.
      const spawn = childrenModule.spawn;
      let captured;
      let preload;
      let preloadFailure;
      let startupRecord;
      let windowsTransport;
      const launchArgs = [
        ...(mockKeychain ? ["--use-mock-keychain"] : []),
        "--inspect-brk=0",
        `--user-data-dir=${isolated.userDataDir}`,
      ];
      const chromium = Promise.withResolvers();
      const captureMain = (child) => {
        assert.equal(captured, undefined, "Packaged launcher captured more than once");
        captured = child;
        children.push(child);
        passiveLaunchDiagnostics?.captured(child);
        let rootIdentity;
        const monitor = watchElectronTestProcess(child, {
          timeoutMs: 120_000,
          signalProcess: signalDiagnostics.request,
          ...(appImageRuntime
            ? {
                snapshotProcesses: () => {
                  const rows = snapshotElectronTestProcesses();
                  rootIdentity ??= rows.find(
                    (row) => row.pid === child.pid && row.ppid === process.pid,
                  );
                  return rows;
                },
              }
            : {}),
        });
        passiveLaunchDiagnostics?.watchdog(child, monitor);
        processMonitors.push(monitor);
        monitorsByChild.set(child, monitor);
        startupRecord = startupObservation.captured(child.pid);
        for (const stream of ["stdout", "stderr"])
          child[stream].on("data", (chunk) => {
            appendFileSync(join(isolated.home, `official-main-${child.pid}.${stream}`), chunk, {
              mode: 0o600,
            });
            passiveLaunchDiagnostics?.appended(child, stream, chunk);
          });
        preload = preloadPausedPackagedMain(child, bootstrap, {
          chromiumReady: chromium.promise,
          // Initial ESM Break-on-start precedes the first dependency body.
          // Parsing the graph is expected; ordinary later pauses are denied.
          allowedPause: (url) => url.startsWith(layout.mainURLPrefix),
          isHostScript: (url) => url.startsWith(resourcesURLPrefix),
          allowParsedHostOnStart: true,
          terminateChild: () => terminateChild(child),
          launcherOwnsInspector: !appImageRuntime,
          verifyPausedIdentity: async (evaluate) => {
            const main = await evaluate(
              `({pid:process.pid,ppid:process.ppid,executable:require("node:fs").realpathSync(process.execPath),appImage:process.env.APPIMAGE,appDir:process.env.APPDIR,home:process.env.HOME,argv:process.argv,noSandboxSwitch:require("electron").app.commandLine.hasSwitch("no-sandbox")})`,
            );
            assert.equal(main.noSandboxSwitch, false, "Actual packaged Main disabled the sandbox");
            assert.ok(!main.argv.some((arg) => /^--no-sandbox(?:=|$)/.test(arg)));
            const identity = appImageRuntime
              ? appImageRuntime.verifyPaused(rootIdentity, main)
              : main;
            if (appImageRuntime) {
              const pinned = monitor.bindObservedDescendant(identity.pid);
              assert.deepEqual(
                pinned,
                { pid: identity.pid, ppid: identity.ppid, birth: identity.birth },
                "Paused Main was not bound to active runtime birth custody",
              );
            }
            assert.equal(identity.pid, appImageRuntime ? main.pid : child.pid);
            if (!appImageRuntime) {
              assert.equal(identity.ppid, process.pid, "Actual Main has a foreign parent");
              assert.equal(identity.executable, executable, "Actual Main executable changed");
              assert.equal(identity.home, isolated.home, "Actual Main HOME changed");
            }
            return { ...identity, chromiumSandboxRequested: true };
          },
        }).then(async (receipt) => {
          startupObservation.preloadReturned(startupRecord, receipt);
          startupObservation.privateWriteStarted(startupRecord);
          await writeFile(
            join(isolated.home, `startup-pause-${child.pid}.json`),
            JSON.stringify(receipt),
            { mode: 0o600 },
          );
          startupObservation.privateWriteFulfilled(startupRecord);
          return receipt;
        });
        preload.catch((error) => {
          startupObservation.preloadRejected(startupRecord);
          preloadFailure = error;
        });
        return monitor;
      };
      if (process.platform === "win32") {
        windowsTransport = installWindowsElectronDirectTransport({
          executable: launcherExecutable,
          args: launchArgs,
          home: isolated.home,
          cwd: isolated.home,
          onCapturedSpawn: captureMain,
          reportFailure: (message) => transportFailures.push(message),
          ...(passiveLaunchDiagnostics
            ? { onCleanupRequested: (child) => passiveLaunchDiagnostics.cleanupRequested(child) }
            : {}),
        });
        windowsTransports.push(windowsTransport);
      } else {
        childrenModule.spawn = function (command, args, options) {
          const owned =
            command === launcherExecutable &&
            args?.includes("--inspect-brk=0") &&
            options?.env?.HOME === isolated.home;
          const child = spawn.call(this, command, args, options);
          if (owned) captureMain(child);
          return child;
        };
        syncBuiltinESMExports();
      }
      let app;
      let launchPhase = "playwright-launch";
      try {
        app = await _electron
          .launch({
            executablePath: launcherExecutable,
            chromiumSandbox: true,
            args: launchArgs,
            cwd: isolated.home,
            env: environment,
            timeout: 30_000,
          })
          .finally(chromium.resolve);
        launchPhase = "startup-barrier";
        startupObservation.sdkReturned(startupRecord);
        const startupPause = await preload;
        assert.equal(captured, app.process(), "packaged executable was not captured at spawn");
        if (windowsTransport) assert.deepEqual(windowsTransport.receipt().failures, []);
        launchPhase = "identity-read";
        startupObservation.identityRead(startupRecord);
        const identity = await app.evaluate(({ app }) => ({
          packaged: app.isPackaged,
          appPath: app.getAppPath(),
          executable: process.execPath,
          resources: process.resourcesPath,
          version: app.getVersion(),
          electron: process.versions.electron,
          platform: process.platform,
          arch: process.arch,
          userData: app.getPath("userData"),
          pid: process.pid,
          ppid: process.ppid,
          appImage: process.env.APPIMAGE ?? null,
          appDir: process.env.APPDIR ?? null,
          noSandboxSwitch: app.commandLine.hasSwitch("no-sandbox"),
        }));
        assert.equal(identity.packaged, true);
        assert.equal(identity.appPath, join(resources, "app.asar"));
        identity.executable = await realpath(identity.executable);
        assert.equal(identity.executable, executable);
        assert.equal(identity.resources, resources);
        assert.equal(identity.userData, isolated.userDataDir);
        assert.equal(identity.platform, process.platform);
        assert.equal(identity.arch, process.arch);
        assert.equal(identity.noSandboxSwitch, false);
        identity.chromiumSandboxRequested = true;
        const mainPid = startupPause.pid;
        assert.equal(identity.pid, mainPid, "Main identity changed after startup guard");
        if (appImageRuntime) {
          assert.equal(identity.appImage, launcherExecutable);
          assert.equal(identity.appDir, officialApp);
          assert.equal(identity.ppid, captured.pid);
          mainPidByChild.set(captured, mainPid);
          mainBirthByChild.set(captured, startupPause.mainIdentity.birth);
        } else assert.equal(mainPid, captured.pid);
        await writeFile(
          join(isolated.home, `packaged-identity-${captured.pid}.json`),
          JSON.stringify(identity),
          { mode: 0o600 },
        );
        const receipts = (await readFile(environment.CODESHELL_COST_SMOKE_GUARD_LOG, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        assert.ok(
          receipts.some(
            (receipt) =>
              receipt.pid === mainPid &&
              receipt.role === "Main" &&
              receipt.negativeProbes === 7 &&
              receipt.homeId === hash(isolated.home) &&
              receipt.origin === origin,
          ),
          "packaged Main synchronous preimport guard receipt is missing",
        );
        verifiedMains.add(mainPid);
        app.__packagedIdentity = identity;
        app.__startupPause = startupPause;
        startupObservation.ready(startupRecord);
      } catch (error) {
        launchFailed = true;
        let diagnosticError;
        try {
          onLaunchError?.(error, { phase: launchPhase, pid: captured?.pid, ppid: process.pid });
        } catch (failure) {
          diagnosticError = failure;
        }
        passiveLaunchDiagnostics?.failed();
        startupObservation.failed(startupRecord, launchPhase);
        if (preload)
          await preload.catch((failure) => {
            preloadFailure = failure;
          });
        // A failed Playwright handshake gives no safe app-control object. Only
        // the exact process captured from this launch may be terminated.
        const errors = [
          error,
          ...(diagnosticError ? [diagnosticError] : []),
          ...(preloadFailure && preloadFailure !== error ? [preloadFailure] : []),
        ];
        if (captured && captured.exitCode === null && captured.signalCode === null) {
          try {
            await terminateChild(captured);
          } catch (closeError) {
            errors.push(closeError);
          }
        }
        throw new AggregateError(errors, "packaged launch/identity failed; private HOME retained", {
          cause: error,
        });
      } finally {
        if (windowsTransport) windowsTransport.restoreSpawn();
        else childrenModule.spawn = spawn;
        syncBuiltinESMExports();
      }
      return app;
    },
    terminateChild,
    async assertWorker(app) {
      assert.ok(!appImageRuntime, "AppImage acceptance never starts an Engine/Worker");
      const pid = app.process().pid;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const receipts = (await readFile(environment.CODESHELL_COST_SMOKE_GUARD_LOG, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const spawned = (
          await readFile(join(isolated.home, "spawned-workers.jsonl"), "utf8").catch(() => "")
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const tree = await guardedWorkerTree(
          isolated.home,
          pid,
          receipts,
          (r) => r.negativeProbes === 7,
        );
        assert.ok(
          receipts.every(
            (receipt) => receipt.origin === origin && receipt.homeId === hash(isolated.home),
          ),
        );
        if (
          receipts.some(
            (receipt) =>
              receipt.pid === pid && receipt.role === "Main" && receipt.negativeProbes === 7,
          ) &&
          spawned.length &&
          spawned.every(
            (worker) =>
              worker.command === executable &&
              (legacyMainWorker
                ? worker.ppid === pid && worker.mainPid === pid
                : tree.hasWorker(worker)) &&
              receipts.some(
                (receipt) =>
                  receipt.pid === worker.pid &&
                  receipt.ppid === worker.ppid &&
                  receipt.role === "worker" &&
                  receipt.electron === app.__packagedIdentity.electron &&
                  receipt.negativeProbes === 7,
              ),
          )
        ) {
          for (const worker of spawned) {
            workers.add(worker.pid);
            await writeFile(join(isolated.home, `worker-${worker.pid}.permit`), "verified", {
              mode: 0o600,
            });
          }
          verifiedWorkerMains.add(pid);
          return {
            mainPid: pid,
            homeId: hash(isolated.home),
            receipts,
            spawned,
            workerCreated: true,
            packagedIdentity: app.__packagedIdentity,
            startupPause: app.__startupPause,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw Error("actual packaged Main/Node-mode worker preimport receipts were not verified");
    },
    async canCleanup() {
      const settlements = await Promise.all(processMonitors.map((monitor) => monitor.completed));
      if (
        processMonitors.length !== children.length ||
        settlements.some((result) => result?.status !== "cleaned")
      )
        return false;
      if (
        transportFailures.length ||
        (windowsTransports.length &&
          children.some((child) => child.exitCode !== 0 || child.signalCode !== null)) ||
        windowsTransports.some(
          (transport) =>
            transport.receipt().failures.length || transport.receipt().cleanupRequests.length,
        )
      )
        return false;
      if (
        appImageRuntime &&
        children.some(
          (child, index) =>
            !settlements[index].owned.some(
              (row) =>
                row.pid === mainPidByChild.get(child) &&
                row.birth === mainBirthByChild.get(child) &&
                row.ppid === child.pid,
            ),
        )
      )
        return false;
      return canCleanupPackagedProcesses({
        requireHostEvidence: !legacyMainWorker,
        home: isolated.home,
        requireWorkerEvidence,
        launchFailed,
        children,
        verifiedMains,
        verifiedWorkerMains,
        workers,
        mainPidByChild,
      }).then((allowed) => {
        if (allowed) startupObservation.assertComplete(children.length);
        return allowed;
      });
    },
    async verifyUnchanged() {
      const observedProcessSettlements = await Promise.all(
        processMonitors.map((monitor) => monitor.completed),
      );
      passiveLaunchDiagnostics?.settled();
      const after = await capturePackagedAppIntegrity(officialApp);
      assert.equal(after.appTreeSHA256, before.appTreeSHA256, "official signed app changed");
      const runtime = appImageRuntime && (await appImageRuntime.verifyUnchanged());
      return {
        ...after,
        startupObservation: startupObservation.snapshot(),
        ...(passiveLaunchDiagnostics
          ? { packagedLaunchDiagnostics: passiveLaunchDiagnostics.snapshot() }
          : {}),
        beforeAppTreeSHA256: before.appTreeSHA256,
        unchangedAfterRuntime: true,
        ...(runtime ? { appImageRuntime: runtime } : {}),
        observedProcessSettlements,
        observedSignalRequests: signalDiagnostics.receipt(),
        windowsTransports: windowsTransports.map((transport) => transport.receipt()),
        transportFailures: [...transportFailures],
        bootstrapSHA256: hash(await readFile(bootstrap)),
        mainExits: children.map((child) => ({
          pid: child.pid,
          mainPid: mainPidByChild.get(child) ?? child.pid,
          code: child.exitCode,
          signal: child.signalCode,
        })),
        workerExits: (
          await readFile(join(isolated.home, "worker-exits.jsonl"), "utf8").catch(() => "")
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      };
    },
  };
}
