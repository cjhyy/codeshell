import { registerLoginPopups } from "./login-popup.js";
import { installWebPermissions } from "./web-permissions.js";
/**
 * BrowserHost — 浏览器载体底座(凭证登录窗口 / 后续全收编共用)。
 *
 * 统一「创建一个浏览器载体(BrowserWindow / webview)+ 公共配置 + 安全加固 + 生命周期 +
 * 读 cookie + 销毁分区」的底层逻辑,让上层各种「用浏览器干嘛」(登录抓 cookie、popout、自动化)
 * 都建在同一基座上,而不是各自散写 `new BrowserWindow` / `<webview>`。
 *
 * 分两步全收编:**第一步只实现 `window` 形态**(登录窗口要用);`webview` 形态 + 收编现有
 * 主窗/popout/BrowserPanel 留到第二步,接口已预留。
 *
 * desktop main 私有(强依赖 Electron,不进 core)。Electron 经 lazy import,使纯 helper 可单测。
 */

import type { ElectronCookieLike } from "../credentials-service.js";

export interface BrowserHostOpenOptions {
  onUnattendedPopup?: () => void;
  humanOperating?: () => boolean;
  /** 载体形态。第一步只支持 'window'(独立 BrowserWindow)。 */
  kind: "window";
  /** 初始加载的 URL(外部站点,如登录页)。 */
  url: string;
  /** session 分区(如 login-<id> 或 persist:browser);决定 cookie 隔离。 */
  partition: string;
  width?: number;
  height?: number;
  title?: string;
  /** Whether the OS window is shown immediately. Background automation uses false. */
  show?: boolean;
  /** Keep timers/rendering active while the window is hidden. */
  backgroundThrottling?: boolean;
  /** Only built-in task windows opt in. Leave credential windows on their native UA. */
  useChromiumUserAgent?: boolean;
  /** An explicit UA takes precedence over the task default. */
  userAgent?: string;
  onFailLoad?: (info: { errorCode: number; errorDescription: string; url: string }) => void;
  onRenderGone?: (info: { reason: string }) => void;
}

export interface BrowserHostHandle {
  readonly webContents: Electron.WebContents;
  loadURL(url: string): Promise<void>;
  executeJavaScript<T = unknown>(code: string): Promise<T>;
  /** 读该 handle 分区的 cookie(可按域过滤,Electron 后缀匹配)。 */
  getCookies(domain?: string): Promise<ElectronCookieLike[]>;
  /** 关闭窗口(不销毁分区;分区销毁用 destroyPartition)。 */
  close(): void;
  /** Reveal/hide the same browser target for a human takeover. */
  show(): void;
  hide(): void;
  isVisible(): boolean;
  /** 注册关闭回调。 */
  onClosed(cb: () => void): void;
}

/**
 * 纯 helper:为外部站点登录窗口构造 BrowserWindow 选项 + webPreferences。
 * 不注入我们的 preload(外部站点不该拿到我们的 API);加固 contextIsolation/sandbox。
 * 抽出来是为了可单测(不碰 Electron)。
 */
export function buildWindowOptions(opts: BrowserHostOpenOptions): {
  width: number;
  height: number;
  title: string;
  show: boolean;
  autoHideMenuBar: true;
  backgroundColor: string;
  webPreferences: {
    partition: string;
    nodeIntegration: false;
    contextIsolation: true;
    sandbox: true;
    webSecurity: true;
    backgroundThrottling: boolean;
  };
} {
  return {
    width: opts.width ?? 1000,
    height: opts.height ?? 720,
    title: opts.title ?? "登录",
    show: opts.show ?? true,
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      partition: opts.partition,
      // 外部站点:无 preload、全加固。
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: opts.backgroundThrottling ?? true,
    },
  };
}

/** 非 http(s)/about 的导航一律拦掉(防外链跳到本地协议等)。纯函数,可单测。 */
export function shouldBlockNavigation(url: string): boolean {
  return !/^(https?|about):/i.test(url);
}

/**
 * 打开一个浏览器载体(window 形态)。返回 handle。
 * 加载外部 URL,装好防外链 / 失败兜底,暴露读 cookie / 执行脚本 / 关闭。
 */
export async function openBrowserHost(opts: BrowserHostOpenOptions): Promise<BrowserHostHandle> {
  if (opts.kind !== "window") {
    throw new Error(`BrowserHost: kind '${opts.kind}' not implemented yet (第一步只支持 window)`);
  }
  const { BrowserWindow, session } = await import("electron");
  const sess = session.fromPartition(opts.partition);
  installWebPermissions(sess);
  const win = new BrowserWindow(
    buildWindowOptions(opts) as Electron.BrowserWindowConstructorOptions,
  );

  let revealed = opts.show !== false;
  // On macOS, presenting a native JavaScript sheet can reveal its hidden parent.
  // After the sheet closes, restore the background tab unless a takeover revealed it.
  if (!revealed) {
    const restoreAfterDialog = (_event: Electron.Event, method: string) => {
      if (method === "Page.javascriptDialogClosed" && !revealed && !win.isDestroyed()) win.hide();
    };
    const debuggerEvents = win.webContents.debugger;
    debuggerEvents.on("message", restoreAfterDialog);
    win.once("closed", () => debuggerEvents.off("message", restoreAfterDialog));
  }

  // Keep foreign protocols out of the task window.
  win.webContents.on("will-navigate", (ev, url) => {
    if (shouldBlockNavigation(url)) ev.preventDefault();
  });
  registerLoginPopups(win.webContents, {
    unattended: opts.onUnattendedPopup,
    humanOperating: opts.humanOperating,
  });

  if (opts.onFailLoad) {
    win.webContents.on("did-fail-load", (_e, errorCode, errorDescription, validatedURL) => {
      opts.onFailLoad?.({ errorCode, errorDescription, url: validatedURL });
    });
  }
  if (opts.onRenderGone) {
    win.webContents.on("render-process-gone", (_e, details) => {
      opts.onRenderGone?.({ reason: details.reason });
    });
  }

  if (opts.userAgent !== undefined) {
    win.webContents.setUserAgent(opts.userAgent);
  } else if (opts.useChromiumUserAgent) {
    // Keep Chromium's own platform and version, scoped to this window before its first request.
    const native = win.webContents.getUserAgent();
    const chromium = native.replace(/ Electron\/[\w.+-]+(?= |$)/g, "");
    if (chromium !== native) win.webContents.setUserAgent(chromium);
  }
  // 不能裸 await:登录页常在初始导航里就客户端重定向(location.href / meta-refresh),
  // 会让 loadURL 以 ERR_ABORTED reject。这属正常,吞掉别让 openBrowserHost 抛错关窗;
  // 真正的加载失败由 did-fail-load(onFailLoad)上报。
  await win.loadURL(opts.url).catch((e: unknown) => {
    const msg = String((e as { message?: unknown })?.message ?? e);
    if (!/ERR_ABORTED|-3\b/.test(msg)) {
      // No handle is returned on failure, so the caller cannot close our window.
      if (!win.isDestroyed()) win.destroy();
      throw e;
    }
  });

  return {
    webContents: win.webContents,
    loadURL: (url) => win.loadURL(url),
    executeJavaScript: <T>(code: string) => win.webContents.executeJavaScript(code) as Promise<T>,
    getCookies: async (domain?: string) =>
      (await sess.cookies.get(domain ? { domain } : {})) as ElectronCookieLike[],
    close: () => {
      if (!win.isDestroyed()) win.close();
    },
    show: () => {
      revealed = true;
      if (!win.isDestroyed()) win.show();
    },
    hide: () => {
      revealed = false;
      if (!win.isDestroyed()) win.hide();
    },
    isVisible: () => !win.isDestroyed() && win.isVisible(),
    onClosed: (cb) => win.on("closed", cb),
  };
}

/**
 * 销毁一个分区的站点存储(登完即焚 = 无痕)。best-effort。
 * 清 cookie/localStorage/IndexedDB/Service Worker 等 Electron 支持的站点数据。
 */
export async function destroyPartitionStorage(partition: string): Promise<void> {
  try {
    const { session } = await import("electron");
    await session.fromPartition(partition).clearStorageData();
  } catch {
    /* best-effort */
  }
}
