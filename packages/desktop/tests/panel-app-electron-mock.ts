import { mock } from "bun:test";
import { EventEmitter } from "node:events";

/**
 * The smallest BrowserWindow the Panel bridge uses: window events with real
 * listener removal, visibility, focus and minimize state, and a webContents
 * that records what Main sends it. `close()` behaves like Electron: the
 * window is destroyed, then "closed" is emitted once.
 */
export class MockOwnerWindow extends EventEmitter {
  readonly id = 10;
  destroyed = false;
  focused = true;
  visible = true;
  minimized = false;
  readonly calls: string[] = [];
  readonly webContents = {
    id: 1,
    sent: [] as unknown[][],
    isDestroyed: () => this.destroyed,
    send: (...args: unknown[]) => {
      if (this.destroyed) throw new Error("Object has been destroyed");
      this.webContents.sent.push(args);
    },
  };
  isDestroyed(): boolean {
    return this.destroyed;
  }
  isFocused(): boolean {
    return !this.destroyed && this.focused;
  }
  isVisible(): boolean {
    return !this.destroyed && this.visible;
  }
  isMinimized(): boolean {
    return !this.destroyed && this.minimized;
  }
  show(): void {
    this.calls.push("show");
    this.visible = true;
  }
  restore(): void {
    this.calls.push("restore");
    this.minimized = false;
  }
  focus(): void {
    this.calls.push("focus");
    this.focused = true;
  }
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
    this.removeAllListeners();
  }
}

export const panelAppElectronMock = {
  privilegedSchemeRegistrations: [] as Array<
    Array<{ scheme: string; privileges?: Record<string, boolean> }>
  >,
  displayMediaRequestHandler: null as
    | ((request: any, callback: (streams: any) => void) => void)
    | null,
  displaySources: [] as { id: string; name: string }[],
  protocolHandler: null as ((request: Request) => Promise<Response>) | null,
  permissionRequestHandler: null as
    | ((
        webContents: any,
        permission: string,
        callback: (granted: boolean) => void,
        details: any,
      ) => void)
    | null,
  permissionCheckHandler: null as
    | ((webContents: any, permission: string, origin: string, details: any) => boolean)
    | null,
  ipcHandlers: new Map<string, (event: { sender: any }, ...args: any[]) => unknown>(),
  ipcListeners: new Map<string, (event: { sender: any }, ...args: any[]) => void>(),
  trustedSender: { id: 1 },
  ownerWindow: new MockOwnerWindow(),
  userDataPath: "/tmp/codeshell-panel-app-test",
  dialogResponse: 1,
  /** Every message box shown on a window, and what happens while it is open. */
  messageBoxes: [] as Array<{
    message: string;
    detail?: string;
    buttons: string[];
    defaultId?: number;
    cancelId?: number;
    signal?: AbortSignal;
  }>,
  whileMessageBoxOpen: undefined as (() => void) | undefined,
  openDialogResult: { canceled: true, filePaths: [] as string[] },
  openedUrls: [] as string[],
  openedPaths: [] as string[],
  revealedPaths: [] as string[],
};

export function installPanelAppElectronMock(): void {
  mock.module("electron", () => ({
    clipboard: {},
    desktopCapturer: { getSources: async () => panelAppElectronMock.displaySources },
    app: { getPath: () => panelAppElectronMock.userDataPath, once: () => {} },
    BrowserWindow: {
      fromWebContents: (sender: unknown) =>
        sender === panelAppElectronMock.trustedSender ? panelAppElectronMock.ownerWindow : null,
      fromId: () => panelAppElectronMock.ownerWindow,
    },
    dialog: {
      // Like Electron, an aborted signal closes the box as if Cancel was chosen.
      showMessageBox: async (
        _window: unknown,
        options?: (typeof panelAppElectronMock.messageBoxes)[number],
      ) => {
        if (options) panelAppElectronMock.messageBoxes.push(options);
        panelAppElectronMock.whileMessageBoxOpen?.();
        return options?.signal?.aborted
          ? { response: options.cancelId ?? 1 }
          : { response: panelAppElectronMock.dialogResponse };
      },
      showOpenDialog: async () => panelAppElectronMock.openDialogResult,
    },
    ipcMain: {
      handle: (channel: string, handler: (event: { sender: any }, ...args: any[]) => unknown) => {
        panelAppElectronMock.ipcHandlers.set(channel, handler);
      },
      on: (channel: string, listener: (event: { sender: any }, ...args: any[]) => void) => {
        panelAppElectronMock.ipcListeners.set(channel, listener);
      },
    },
    protocol: {
      registerSchemesAsPrivileged: (
        schemes: Array<{ scheme: string; privileges?: Record<string, boolean> }>,
      ) => {
        panelAppElectronMock.privilegedSchemeRegistrations.push(schemes);
      },
    },
    session: {
      fromPartition: () => ({
        protocol: {
          handle: (_scheme: string, next: (request: Request) => Promise<Response>) => {
            panelAppElectronMock.protocolHandler = next;
          },
        },
        setDisplayMediaRequestHandler: (handler: any) => {
          panelAppElectronMock.displayMediaRequestHandler = handler;
        },
        setPermissionRequestHandler: (handler: any) => {
          panelAppElectronMock.permissionRequestHandler = handler;
        },
        setPermissionCheckHandler: (handler: any) => {
          panelAppElectronMock.permissionCheckHandler = handler;
        },
      }),
    },
    shell: {
      openExternal: async (url: string) => {
        panelAppElectronMock.openedUrls.push(url);
      },
      openPath: async (path: string) => {
        panelAppElectronMock.openedPaths.push(path);
        return "";
      },
      showItemInFolder: (path: string) => {
        panelAppElectronMock.revealedPaths.push(path);
      },
    },
    webContents: { fromId: () => undefined },
  }));
}

/**
 * After each test: the owner window must hold no listener a finished request
 * left behind. Then start the next test with a fresh window in front.
 */
export function resetPanelAppOwnerWindow(): number {
  const leaked = panelAppElectronMock.ownerWindow.listenerCount("closed");
  panelAppElectronMock.ownerWindow.removeAllListeners();
  panelAppElectronMock.ownerWindow = new MockOwnerWindow();
  return leaked;
}
