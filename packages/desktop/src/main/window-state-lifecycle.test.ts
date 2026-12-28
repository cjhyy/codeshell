import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import type { UpdaterStatus } from "./updater.js";
import { createBunTestEnvironment } from "../../../../scripts/bun-test-completion.mjs";

const noop = () => {};
const done = async () => {};

class Workbench extends EventEmitter {
  readonly webContents = Object.assign(new EventEmitter(), {
    id: 1,
    send: (channel: string, payload: unknown) => this.webContents.emit(channel, payload),
  });
  destroyed = false;
  maximized = false;
  constructor(readonly bounds: { width: number; height: number }) {
    super();
  }
  getBounds() {
    assert(!this.destroyed);
    return { width: this.bounds.width, height: this.bounds.height, x: 20, y: 30 };
  }
  isMaximized = () => this.maximized;
  isDestroyed = () => this.destroyed;
  close() {
    this.emit("close");
    this.destroyed = true;
    this.emit("closed");
  }
}

function nativeFixture() {
  const home = process.env.CODE_SHELL_HOME!;
  const directory = join(home, "desktop");
  const file = join(directory, "window.json");
  const windows = new Set<BrowserWindow>();
  const unrelated = new Workbench({ width: 440, height: 310 });
  const quit = Promise.withResolvers<void>();
  const quits: unknown[] = [];
  const beforeQuit = () => app.emit("before-quit", { preventDefault: noop });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => home,
    getVersion: () => "1.0.0",
    whenReady: async () => {},
    quit() {
      quits.push([JSON.parse(readFileSync(file, "utf8")).width, readdirSync(directory)]);
      beforeQuit();
      for (const win of windows as unknown as Set<Workbench>) {
        win.bounds.width = 810;
        win.emit("resize");
        win.emit("move");
        win.close();
      }
      quit.resolve();
    },
  });
  const partition = {
    protocol: { handle: noop },
    webRequest: { onBeforeRequest: noop, onHeadersReceived: noop },
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    setProxy: noop,
  };
  const dialogs: number[] = [];
  const autoUpdater = Object.assign(new EventEmitter(), {
    setFeedURL: noop,
    quitAndInstall() {
      beforeQuit();
      beforeQuit();
    },
  });
  Object.assign(globalThis, {
    native: {
      app,
      autoUpdater,
      protocol: {},
      desktopCapturer: {},
      systemPreferences: {},
      Notification: {},
      webContents: {},
      Menu: {},
      nativeImage: {},
      Tray: {},
      safeStorage: {},
      globalShortcut: {},
      powerMonitor: {},
      ipcMain: {},
      shell: {},
      screen: {},
      BrowserWindow: Object.assign(Workbench, {
        getAllWindows: () => [unrelated, ...windows],
        getFocusedWindow: () => unrelated,
      }),
      session: { defaultSession: partition, fromPartition: () => partition },
      nativeTheme: { shouldUseDarkColors: false },
      dialog: {
        async showMessageBox(request) {
          dialogs.push(request.buttons.length);
          return { response: request.buttons.length === 3 ? 1 : 0 };
        },
      },
    },
  });
  Object.assign(process, { resourcesPath: home });
  return {
    home,
    directory,
    file,
    windows,
    unrelated,
    quit,
    quits,
    beforeQuit,
    app,
    dialogs,
    autoUpdater,
  };
}

const initial = { width: 912, height: 700 };
type Fixture = ReturnType<typeof nativeFixture>;

async function exerciseStartup({ home, directory, windows, app }: Fixture) {
  const store = await import("./window-state-store.js");
  await store.saveWindowState(initial);
  const { bindWorkbenchInstance } = await import("./shell/workbench-window.js");
  const runtime = await import("./shell/runtime-path.js");
  spyOn(runtime, "prepareDesktopRuntimePath").mockImplementation(done);
  const { registerNativeStartup } = await import("./shell/startup.js");
  const start = async (owned: boolean) => {
    Object.assign(app, { requestSingleInstanceLock: () => owned });
    const { ownsDesktopInstance } = bindWorkbenchInstance(
      windows,
      () => null,
      async () => {
        throw Error("unexpected window");
      },
    );
    const started = Promise.withResolvers<void>();
    const startup = registerNativeStartup({
      ownsDesktopInstance,
      desktopHost: { start: noop, callBusiness: async () => [] },
      notifierReady: noop,
      async startMimi() {
        startup.stop();
        started.resolve();
      },
    } as Parameters<typeof registerNativeStartup>[0]);
    await startup.quickChatsReady;
    if (owned) await started.promise;
    startup.stop();
    assert.deepEqual(await store.loadWindowState(), initial);
    return (await fs.readdir(directory)).sort();
  };
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { spyOn } from "bun:test";
         import * as fs from "node:fs/promises";
         import { saveWindowState } from ${JSON.stringify(join(import.meta.dir, "window-state-store.ts"))};
         spyOn(fs, "rename").mockImplementation(async () => {
           console.log("ready");
           await Bun.stdin.text();
           process.exit(77);
         });
         await saveWindowState({ width: 1420, height: 720 });`,
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const names = ["window.json"];
  // The same instance had handed a configured key to a Panel program.
  const sealed = join(home, "panel-app-sealed", "connections-abcdef");
  await fs.mkdir(sealed, { recursive: true });
  const owner = { pid: writer.pid, at: Date.now() };
  await fs.writeFile(join(sealed, "owner.json"), JSON.stringify(owner));
  try {
    assert.equal((await writer.stdout.getReader().read()).done, false);
    const evidence = (await fs.readdir(directory)).find((name) => name.endsWith(".tmp"))!;
    names.push(evidence);
    assert.deepEqual(await start(true), names);
    writer.stdin.end();
    assert.equal(await writer.exited, 77);
    assert.deepEqual(await store.loadWindowState(), initial);
    assert.equal(JSON.parse(await fs.readFile(join(directory, evidence), "utf8")).width, 1420);
    assert.deepEqual(await start(false), names);
    assert(existsSync(sealed));
  } finally {
    writer.stdin.end();
    await writer.exited;
  }
  const expected = process.geteuid ? ["window.json"] : names;
  assert.deepEqual(await start(true), expected);
  for (let tries = 0; existsSync(sealed) && tries < 300; tries++) await Bun.sleep(10);
  assert(!existsSync(sealed));
  assert.deepEqual(await start(true), expected);
}

async function exerciseQuit(fixture: Fixture, closed: boolean) {
  const {
    home,
    directory,
    file,
    windows,
    unrelated,
    quit,
    quits,
    beforeQuit,
    dialogs,
    autoUpdater,
  } = fixture;
  const store = await import("./window-state-store.js");
  await store.saveWindowState(initial);
  const { createWorkbenchSurface } = await import("./shell/workbench-window.js");
  const create = async () => {
    const { win } = await createWorkbenchSurface(home, {
      mainWindows: windows,
      hardenGuests: noop,
      bind: noop,
      releaseDocumentAccess: noop,
      ownedSessionIds: () => [],
      releaseWindow: noop,
      lastNonMacWindowClosed: noop,
    });
    return win as BrowserWindow & Workbench;
  };
  const first = await create();
  first.bounds.width = 1030;
  first.close();
  const win = await create();
  assert.equal(win.bounds.width, 1030);
  const background = closed ? null : await create();
  const updater = await import("./updater.js");
  const { registerNativeShutdown } = await import("./shell/shutdown.js");
  const finalized = Promise.withResolvers<void>();
  const phases: string[] = [];
  let saves = 0;
  registerNativeShutdown({
    ownsDesktopInstance: true,
    preferredMainWindow: () => (windows.has(win) ? win : null),
    restoreMainWindow: done,
    async flushRenderers() {
      if (++saves === 1) throw Error("cancel this update");
    },
    disposeOperationBatchHost: noop,
    disposeOperationResolutionHost: noop,
    stopHostTimers: [() => void phases.push("timers")],
    stopIngress: noop,
    desktopHost: {
      dispose: () => void phases.push("host"),
      remote: { settleAccountRefresh: done },
    },
    desktopModules: { dispose: () => void phases.push("modules") },
    withdrawWindows() {
      if (background) {
        win.bounds.width = 890;
        win.emit("move");
      }
    },
    stopMimi: () => [],
    history: noop,
    mimiShell: { dispose: noop },
    mobileShell: { stop: noop, disposeUploads: done },
    panelAppBridge: { shutdownMedia: noop },
    async finalize() {
      phases.push("finalize");
      finalized.resolve();
      if (!closed && phases.length === 4) throw Error("retry finalization");
    },
  });
  updater.initUpdater();
  autoUpdater.emit("update-downloaded", { version: "2.0.0" });
  const cancelled = Promise.withResolvers<void>();
  unrelated.webContents.on("updater:status", (status: UpdaterStatus) => {
    if (status.kind === "downloaded") cancelled.resolve();
  });
  updater.quitAndInstall();
  await cancelled.promise;
  assert.equal(updater.getLastStatus().kind, "downloaded");
  assert.deepEqual(phases, []);
  win.bounds.width = 912;
  win.emit("resize");
  assert.equal((await store.loadWindowState()).width, 912);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rename = fs.rename;
  const writes: number[] = [];
  spyOn(fs, "rename").mockImplementation(async (from, to) => {
    writes.push(JSON.parse(await fs.readFile(from, "utf8")).width);
    if (writes.length === 1) {
      entered.resolve();
      await release.promise;
      if (!closed) throw Error("older snapshot failed");
    }
    await rename(from, to);
  });
  win.bounds.width = 1420;
  win.maximized = true;
  if (background) {
    background.bounds.width = 1010;
    background.emit("move");
  } else {
    win.close();
    assert.equal(windows.size, 0);
  }
  await entered.promise;
  if (closed) beforeQuit();
  else updater.quitAndInstall();
  await finalized.promise;
  const pending = await fs.readdir(directory);
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).width, 912);
  assert.equal(pending.filter((name) => name.endsWith(".tmp")).length, 1);
  assert.deepEqual(quits, []);
  release.resolve();
  await quit.promise;
  assert.deepEqual(quits, [[1420, ["window.json"]]]);
  assert.deepEqual(await store.loadWindowState(), {
    width: 1420,
    height: 700,
    x: 20,
    y: 30,
    maximized: true,
  });
  assert.deepEqual(writes, closed ? [1420] : [1010, 1420]);
  assert.deepEqual(await fs.readdir(directory), ["window.json"]);
  assert.equal(saves, 2);
  assert.deepEqual(dialogs, closed ? [3] : [3, 2]);
  assert.deepEqual(phases, [
    "timers",
    "host",
    "modules",
    "finalize",
    ...(closed ? [] : ["finalize"]),
  ]);
}

const scenario = process.env.CODESHELL_WINDOW_SCENARIO;
if (scenario) {
  const fixture = nativeFixture();
  if (scenario === "startup") await exerciseStartup(fixture);
  else await exerciseQuit(fixture, scenario === "closed");
  console.log("completed", scenario);
} else {
  for (const [name, title] of [
    ["startup", "only an owning native startup reclaims what an interrupted one left"],
    [
      "quit",
      "a cancelled update stays writable and retried quit commits the preferred workbench once",
    ],
    ["closed", "quit drains the last closed workbench without sampling unrelated windows"],
  ]) {
    test(title, async () => {
      const root = await fs.mkdtemp(join(tmpdir(), "window-lifecycle-"));
      try {
        // Resolve the native packages only in this child, keeping other suites' Electron intact.
        const config = join(root, "tsconfig.json");
        await fs.writeFile(join(root, "native.cjs"), "module.exports = globalThis.native;");
        const paths = { electron: ["./native.cjs"], "electron-updater": ["./native.cjs"] };
        await fs.writeFile(config, JSON.stringify({ compilerOptions: { baseUrl: root, paths } }));
        const child = Bun.spawn(
          [process.execPath, "--no-install", "--tsconfig-override", config, import.meta.path],
          {
            env: {
              ...createBunTestEnvironment(process.env, root),
              ELECTRON_OVERRIDE_DIST_PATH: root,
              CODESHELL_WINDOW_SCENARIO: name,
            },
            stderr: "pipe",
            stdout: "pipe",
          },
        );
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(code, err).toBe(0);
        expect(out).toContain(`completed ${name}`);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
}
