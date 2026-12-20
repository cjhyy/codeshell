import { EventEmitter } from "node:events";
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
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

class MockBrowserWindow {
  closed = false;
  userAgent = electronMockState().defaultUserAgent ?? "Chrome/test Electron/test Safari/test";
  readonly navigationAgents: string[] = [];
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => undefined,
    getUserAgent: () => this.userAgent,
    setUserAgent: mock((value: string) => {
      this.userAgent = value;
    }),
  });
  constructor(_options: unknown) {
    (electronMockState().browserWindows ??= []).push(this);
  }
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

function installElectronMock(): void {
  electronMockState();
  mock.module("electron", () => ({
    BrowserWindow: MockBrowserWindow,
    app: { isPackaged: false },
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
