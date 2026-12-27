import { EventEmitter } from "node:events";
import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { browserPartitionForBucket } from "../../shared/browser-profile.js";
import {
  BackgroundBrowserRuntime,
  backgroundBrowserPartition,
} from "../browser-driver/background-runtime.js";
import * as desktopLogger from "../desktop-logger.js";
import {
  buildWindowOptions,
  shouldBlockNavigation,
  openBrowserHost,
  destroyPartitionStorage,
} from "./index.js";

type ElectronMockSessionEntry = {
  session: Electron.Session;
  onFromPartition?: (partition: string) => void;
};

type ElectronMockState = {
  sessions: Map<string, ElectronMockSessionEntry>;
  openExternal: (...args: unknown[]) => Promise<void>;
  openPath: (...args: unknown[]) => Promise<string>;
  showItemInFolder: (...args: unknown[]) => void;
  browserLoadError?: Error;
  defaultUserAgent?: string;
  browserWindows?: MockBrowserWindow[];
};

const electronMockGlobal = globalThis as typeof globalThis & {
  __codeshellElectronMockState?: ElectronMockState;
};
const registeredElectronPartitions = new Set<string>();

function createDefaultElectronSession(): Electron.Session {
  return {
    cookies: {
      get: async () => [],
      set: async () => undefined,
    },
    clearStorageData: async () => undefined,
    setPermissionRequestHandler: () => undefined,
    setPermissionCheckHandler: () => undefined,
  } as Electron.Session;
}

function electronMockState(): ElectronMockState {
  return (electronMockGlobal.__codeshellElectronMockState ??= {
    sessions: new Map(),
    openExternal: async () => undefined,
    openPath: async () => "",
    showItemInFolder: () => undefined,
  });
}

const electronShellMock = {
  openExternal: (...args: unknown[]) => electronMockState().openExternal(...args),
  openPath: (...args: unknown[]) => electronMockState().openPath(...args),
  showItemInFolder: (...args: unknown[]) => electronMockState().showItemInFolder(...args),
};

const electronSessionMock = {
  fromPartition(partition: string) {
    const entry = electronMockState().sessions.get(partition);
    entry?.onFromPartition?.(partition);
    return entry?.session ?? createDefaultElectronSession();
  },
};

let nextWindowId = 0;

class MockBrowserWindow extends EventEmitter {
  static fromWebContents(contents: unknown) {
    return electronMockState().browserWindows?.find((win) => win.webContents === contents) ?? null;
  }
  readonly id = ++nextWindowId;
  closed = false;
  userAgent = electronMockState().defaultUserAgent ?? "Chrome/test Electron/test Safari/test";
  readonly navigationAgents: string[] = [];
  windowOpenHandler?: Parameters<Electron.WebContents["setWindowOpenHandler"]>[0];
  readonly webContents = Object.assign(new EventEmitter(), {
    id: this.id,
    session: undefined as Electron.Session | undefined,
    debugger: new EventEmitter(),
    getURL: () => "https://site.example/",
    getTitle: () => "",
    send: () => undefined,
    setWindowOpenHandler: (handler: MockBrowserWindow["windowOpenHandler"]) => {
      this.windowOpenHandler = handler;
    },
    getUserAgent: () => this.userAgent,
    setUserAgent: mock((value: string) => {
      this.userAgent = value;
    }),
  });
  constructor(options: Electron.BrowserWindowConstructorOptions) {
    super();
    const partition = options.webPreferences?.partition;
    if (partition) this.webContents.session = electronSessionMock.fromPartition(partition);
    (electronMockState().browserWindows ??= []).push(this);
  }
  async loadFile() {}
  async loadURL(_url: string) {
    this.navigationAgents.push(this.userAgent);
    if (electronMockState().browserLoadError) throw electronMockState().browserLoadError;
  }
  isDestroyed() {
    return this.closed;
  }
  close() {
    this.destroy();
  }
  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.webContents.emit("destroyed");
  }
}

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

function installElectronMock(): void {
  electronMockState();
  mock.module("electron", () => ({
    BrowserWindow: MockBrowserWindow,
    app: { isPackaged: false },
    desktopCapturer: {},
    dialog: {},
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
        ipcHandlers.set(channel, handler),
      on: () => undefined,
    },
    protocol: {},
    webContents: {},
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString("utf-8"),
    },
    session: electronSessionMock,
    shell: electronShellMock,
  }));
}

function registerElectronSession(
  partition: string,
  session: Electron.Session,
  onFromPartition?: (partition: string) => void,
): void {
  electronMockState().sessions.set(partition, { session, onFromPartition });
  registeredElectronPartitions.add(partition);
}

function clearRegisteredElectronSessions(): void {
  for (const partition of registeredElectronPartitions) {
    electronMockState().sessions.delete(partition);
  }
  registeredElectronPartitions.clear();
}

beforeAll(() => {
  installElectronMock();
});

afterEach(() => {
  clearRegisteredElectronSessions();
  delete electronMockState().browserLoadError;
  delete electronMockState().defaultUserAgent;
  electronMockState().browserWindows = [];
});

describe("buildWindowOptions", () => {
  test("hardened webPreferences, no preload, carries partition", () => {
    const o = buildWindowOptions({ kind: "window", url: "https://x", partition: "login-1" });
    expect(o.webPreferences.partition).toBe("login-1");
    expect(o.webPreferences.nodeIntegration).toBe(false);
    expect(o.webPreferences.contextIsolation).toBe(true);
    expect(o.webPreferences.sandbox).toBe(true);
    expect(o.webPreferences.webSecurity).toBe(true);
    // no preload key — external site must not get our API
    expect("preload" in o.webPreferences).toBe(false);
  });

  test("defaults size/title; respects overrides", () => {
    const def = buildWindowOptions({ kind: "window", url: "https://x", partition: "p" });
    expect(def.width).toBe(1000);
    expect(def.title).toBe("登录");
    expect(def.show).toBe(true);
    expect(def.webPreferences.backgroundThrottling).toBe(true);
    const ov = buildWindowOptions({
      kind: "window",
      url: "https://x",
      partition: "p",
      width: 1200,
      title: "登录 YouTube",
      show: false,
      backgroundThrottling: false,
    });
    expect(ov.width).toBe(1200);
    expect(ov.title).toBe("登录 YouTube");
    expect(ov.show).toBe(false);
    expect(ov.webPreferences.backgroundThrottling).toBe(false);
  });
});

describe("shouldBlockNavigation", () => {
  test("allows http/https/about, blocks others", () => {
    expect(shouldBlockNavigation("https://youtube.com")).toBe(false);
    expect(shouldBlockNavigation("http://x.com")).toBe(false);
    expect(shouldBlockNavigation("about:blank")).toBe(false);
    expect(shouldBlockNavigation("file:///etc/passwd")).toBe(true);
    expect(shouldBlockNavigation("javascript:alert(1)")).toBe(true);
  });
});

describe("openBrowserHost", () => {
  test("only task windows use the runtime Chromium UA before their first load", async () => {
    const options = { kind: "window", url: "about:blank", partition: "shared" } as const;
    const task = await openBrowserHost({ ...options, useChromiumUserAgent: true });
    const login = await openBrowserHost(options);
    const custom = await openBrowserHost({
      ...options,
      useChromiumUserAgent: true,
      userAgent: "Custom/test Electron/test",
    });
    await task.loadURL("about:blank#next");
    const [first, second, third] = electronMockState().browserWindows!;
    expect(first!.navigationAgents).toEqual(["Chrome/test Safari/test", "Chrome/test Safari/test"]);
    expect(second!.webContents.setUserAgent).not.toHaveBeenCalled();
    expect(second!.navigationAgents).toEqual(["Chrome/test Electron/test Safari/test"]);
    expect(third!.navigationAgents).toEqual(["Custom/test Electron/test"]);
    task.close();
    login.close();
    custom.close();
  });

  test("preserves the exact window default when it has no Electron product", async () => {
    const original = "Chrome/test  OtherElectron/test Safari/test";
    electronMockState().defaultUserAgent = original;
    const handle = await openBrowserHost({
      kind: "window",
      url: "about:blank",
      partition: "other",
      useChromiumUserAgent: true,
    });
    const win = electronMockState().browserWindows![0]!;
    expect(win.webContents.setUserAgent).not.toHaveBeenCalled();
    expect(win.navigationAgents).toEqual([original]);
    handle.close();
  });

  test("rejects unimplemented kinds", async () => {
    // @ts-expect-error intentional bad kind for the guard test
    await expect(
      openBrowserHost({ kind: "webview", url: "https://x", partition: "p" }),
    ).rejects.toThrow(/not implemented/);
  });
  test("closes its window before propagating an initial navigation failure", async () => {
    const error = new Error("ERR_CONNECTION_CLOSED (-100)");
    electronMockState().browserLoadError = error;
    await expect(
      openBrowserHost({ kind: "window", url: "https://example.com", partition: "login-failed" }),
    ).rejects.toBe(error);
    expect(electronMockState().browserWindows).toHaveLength(1);
    expect(electronMockState().browserWindows![0].closed).toBe(true);
  });
  test("an aborted initial redirect still returns the live window to its owner", async () => {
    electronMockState().browserLoadError = new Error("ERR_ABORTED (-3)");
    const handle = await openBrowserHost({
      kind: "window",
      url: "https://example.com",
      partition: "login-redirect",
    });
    expect(electronMockState().browserWindows![0].closed).toBe(false);
    handle.close();
    expect(electronMockState().browserWindows![0].closed).toBe(true);
  });
});

describe("destroyPartitionStorage", () => {
  test("clears all site storage for the partition", async () => {
    const partitions: string[] = [];
    const clearCalls: unknown[][] = [];
    registerElectronSession(
      "login-1",
      {
        clearStorageData: async (...args: unknown[]) => {
          clearCalls.push(args);
        },
      } as Electron.Session,
      (partition) => {
        partitions.push(partition);
      },
    );

    await destroyPartitionStorage("login-1");

    expect(partitions).toEqual(["login-1"]);
    expect(clearCalls).toEqual([[]]);
  });
});

/** Every permission Electron can ask a session about. */
const PERMISSIONS = [
  "ar",
  "automatic-fullscreen",
  "background-fetch",
  "background-sync",
  "captured-surface-control",
  "clipboard-read",
  "clipboard-sanitized-write",
  "deprecated-sync-clipboard-read",
  "display-capture",
  "fileSystem",
  "fullscreen",
  "geolocation",
  "geolocation-approximate",
  "hand-tracking",
  "hid",
  "idle-detection",
  "keyboardLock",
  "local-fonts",
  "local-network",
  "local-network-access",
  "loopback-network",
  "media",
  "mediaKeySystem",
  "midi",
  "midiSysex",
  "nfc",
  "notifications",
  "openExternal",
  "payment-handler",
  "periodic-background-sync",
  "persistent-storage",
  "pointerLock",
  "screen-wake-lock",
  "sensors",
  "serial",
  "smart-card",
  "speaker-selection",
  "storage-access",
  "system-wake-lock",
  "top-level-storage-access",
  "unknown",
  "usb",
  "vr",
  "web-app-installation",
  "web-printing",
  "window-management",
];
const GRANTED = [
  "clipboard-sanitized-write",
  "fullscreen",
  "pointerLock",
  "storage-access",
  "top-level-storage-access",
];

type PermissionRequestHandler = Parameters<Electron.Session["setPermissionRequestHandler"]>[0];
type PermissionCheckHandler = Parameters<Electron.Session["setPermissionCheckHandler"]>[0];

/** A browser session as Electron runs it: whatever has no handler is granted. */
function webSession() {
  let onRequest: PermissionRequestHandler = null;
  let onCheck: PermissionCheckHandler = null;
  const page = {} as Electron.WebContents;
  const from = { isMainFrame: true, requestingUrl: "https://site.example/inbox?id=1" };
  return Object.assign(createDefaultElectronSession(), {
    setPermissionRequestHandler: (handler: PermissionRequestHandler) => void (onRequest = handler),
    setPermissionCheckHandler: (handler: PermissionCheckHandler) => void (onCheck = handler),
    request(permission: string, details = {}): boolean | undefined {
      if (!onRequest) return true;
      let answer: boolean | undefined;
      onRequest(page, permission as never, (granted) => (answer = granted), {
        ...from,
        ...details,
      });
      return answer;
    },
    check: (permission: string): boolean =>
      onCheck?.(page, permission as never, "https://site.example", from as never) ?? true,
  });
}

/** The real window shell around a mocked window whose renderer can attach browser tabs. */
async function browserShell() {
  const { createBrowserWindowShell } = await import("../shell/browser-windows.js");
  const win = new MockBrowserWindow({});
  const shell = createBrowserWindowShell({
    mainWindows: new Set([win as unknown as Electron.BrowserWindow]),
    panelAppBridge: { registerGuest: () => undefined },
    appRendererNavigation: { bind: () => undefined, assertSender: () => undefined },
    mainDirectory: "/app/out/main",
  });
  shell.hardenWebviewGuests(win as unknown as Electron.BrowserWindow);
  return win;
}

function attachTab(win: MockBrowserWindow, partition?: string): void {
  const preventDefault = mock(() => undefined);
  const params = { src: "https://site.example/", partition };
  win.webContents.emit("will-attach-webview", { preventDefault }, {}, params);
  expect(preventDefault).not.toHaveBeenCalled();
}

const openPanelTab = async (partition?: string) => attachTab(await browserShell(), partition);

/** Each way this app shows a web page, with the partition the page runs in. */
const WEB_PAGES: Array<[string, string, (partition: string) => Promise<unknown>]> = [
  ["a panel tab", browserPartitionForBucket("project::session"), openPanelTab],
  ["a tab of a named profile", browserPartitionForBucket("project::session", "work"), openPanelTab],
  ["a Quick Chat tab", browserPartitionForBucket("__quick_chat__::one"), openPanelTab],
  ["a tab that names no profile", "persist:browser", () => openPanelTab()],
  [
    "a pop-out window",
    browserPartitionForBucket("popout::session"),
    async (partition) => {
      const main = await browserShell();
      await ipcHandlers.get("browser:popout")!(
        { sender: main.webContents },
        "https://site.example",
      );
      attachTab(electronMockState().browserWindows!.at(-1)!, partition);
    },
  ],
  [
    "a sign-in window",
    "login-one",
    (partition) => openBrowserHost({ kind: "window", url: "https://site.example", partition }),
  ],
  [
    "a background tab the agent opened",
    backgroundBrowserPartition("job"),
    async (partition) => {
      const runtime = new BackgroundBrowserRuntime({
        deps: {
          createDriver: () => ({ navigate: async () => ({ ok: true }) }) as never,
          detach: () => undefined,
          policy: () => ({}),
        },
      });
      const { bridge } = runtime.acquire({ ownerId: "job", partition });
      expect(await bridge.navigate("https://site.example")).toMatchObject({ ok: true });
    },
  ],
];

describe("what a web page may do without asking", () => {
  test.each(WEB_PAGES)("%s gets only what pages need to work", async (_name, partition, open) => {
    const web = webSession();
    registerElectronSession(partition, web);
    await open(partition);
    expect(PERMISSIONS.filter((permission) => web.request(permission))).toEqual(GRANTED);
    expect(PERMISSIONS.filter((permission) => web.check(permission))).toEqual(GRANTED);
  });

  test("a frame cannot open another app", async () => {
    const web = webSession();
    registerElectronSession("persist:browser", web);
    await openPanelTab();
    const frame = { isMainFrame: false, requestingUrl: "https://frame.example/" };
    expect(web.request("openExternal", { ...frame, externalURL: "other-app://open" })).toBe(false);
  });

  test("a sign-in popup shares the session, and so the answers, of the page that opened it", async () => {
    const web = webSession();
    registerElectronSession("login-popup", web);
    await openBrowserHost({
      kind: "window",
      url: "https://site.example",
      partition: "login-popup",
    });
    const popup = electronMockState().browserWindows![0]!.windowOpenHandler!({
      url: "https://identity.example/authorize",
      frameName: "sign-in",
      features: "popup",
      disposition: "new-window",
      referrer: { url: "", policy: "default" },
    });
    expect(popup).toMatchObject({ action: "allow" });
    expect(popup.overrideBrowserWindowOptions?.webPreferences?.session).toBe(web);
  });

  test("a refusal is logged once, by site and without the page's address", async () => {
    const log = spyOn(desktopLogger, "dlog").mockImplementation(() => undefined);
    try {
      const web = webSession();
      registerElectronSession("persist:browser", web);
      await openPanelTab();
      const page = { requestingUrl: "https://logged.example/inbox?token=private" };
      for (const permission of ["geolocation", "fullscreen", "geolocation", "notifications"])
        web.request(permission, page);
      web.check("geolocation");
      expect(
        log.mock.calls.filter(([, , data]) => data?.origin === "https://logged.example"),
      ).toEqual([
        [
          "browser",
          "web_permission_refused",
          { permission: "geolocation", origin: "https://logged.example" },
        ],
        [
          "browser",
          "web_permission_refused",
          { permission: "notifications", origin: "https://logged.example" },
        ],
      ]);
    } finally {
      log.mockRestore();
    }
  });
});
