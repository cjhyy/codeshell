import { app, dialog, type BrowserWindow } from "electron";
import { finishWorkbenchWindowState } from "./workbench-window.js";
import { registerDesktopShutdown } from "../desktop-shutdown.js";
import { cancelPendingUpdateInstall } from "../updater.js";
import { disposeWorkbenchTray } from "../workbench-tray.js";
import { dlog } from "../desktop-logger.js";
import { cookieCredentialAutoRefresh } from "../cookie-credential-auto-refresh.js";
import { getCuaDriverHost } from "../computer-use/service.js";
import { closeComputerUse } from "../computer-use/desktop-setup.js";

type Stop = () => void | Promise<unknown>;
export function registerNativeShutdown(options: {
  ownsDesktopInstance: boolean;
  preferredMainWindow(): BrowserWindow | null;
  restoreMainWindow(): Promise<unknown>;
  flushRenderers?(): Promise<unknown>;
  disposeOperationBatchHost: Stop;
  disposeOperationResolutionHost: Stop;
  stopHostTimers: readonly Stop[];
  stopIngress(): void;
  desktopHost: { dispose: Stop; remote: { settleAccountRefresh(): Promise<void> } };
  desktopModules: { dispose: Stop };
  withdrawWindows(): void;
  stopMimi(): readonly unknown[];
  history: Stop;
  mimiShell: { dispose: Stop };
  mobileShell: { stop: Stop; disposeUploads(): Promise<void> };
  panelAppBridge: { shutdownMedia: Stop };
  finalize?(): Promise<unknown>;
}) {
  const { desktopHost, desktopModules } = options;
  let windowWrites: Promise<void> | undefined;
  registerDesktopShutdown(app, {
    ownsInstance: () => options.ownsDesktopInstance,
    flushRenderers: options.flushRenderers,
    disposeOperationResolution: async () => {
      disposeWorkbenchTray();
      await options.disposeOperationBatchHost();
      await options.disposeOperationResolutionHost();
    },
    onError: (phase, error) =>
      dlog("main", phase, {
        error: String(error),
        ...(error instanceof AggregateError ? { causes: error.errors.map(String) } : {}),
      }),
    cancelQuit: cancelPendingUpdateInstall,
    showFailureDialog: (request) => dialog.showMessageBox(request),
    restoreMainWindow: options.restoreMainWindow,
    settleAccountRefresh: () => desktopHost.remote.settleAccountRefresh(),
    stopHostTimers: options.stopHostTimers,
    async cleanup() {
      // Quit is irreversible here. Capture once before withdrawal, even if cleanup retries.
      windowWrites ??= finishWorkbenchWindowState(options.preferredMainWindow);
      options.stopIngress();
      const desktopHostShutdown = desktopHost.dispose();
      const cookieRefreshShutdown = cookieCredentialAutoRefresh.shutdown();
      options.withdrawWindows();
      const mimiFlushes = options.stopMimi();
      // Captured providers and the embedded native CUA child may outlive their windows.
      const externalRuntimeShutdown = desktopModules.dispose();
      const cuaDriverShutdown = getCuaDriverHost()?.stop();
      const mimiPresenceShutdown = options.mimiShell.dispose();
      await Promise.allSettled([
        desktopHostShutdown,
        options.history(),
        mimiPresenceShutdown,
        options.mobileShell.stop(),
        ...mimiFlushes,
        externalRuntimeShutdown,
        cookieRefreshShutdown,
        options.panelAppBridge.shutdownMedia(),
        cuaDriverShutdown,
        closeComputerUse(),
      ]);
      await options.mobileShell.disposeUploads();
    },
    async finalize() {
      try {
        await options.finalize?.();
      } finally {
        await windowWrites;
      }
    },
  });
}
