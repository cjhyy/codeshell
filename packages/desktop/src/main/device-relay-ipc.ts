import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import type {
  DesktopRelayEnrollment,
  DesktopTrustedPhones,
  DesktopTrustedPhonesRequest,
} from "../shared/device-relay.js";
import type { MobileRemoteController } from "./mobile-remote-controller.js";

export function registerDeviceRelayIpc(options: {
  ipcMain: Pick<IpcMain, "handle">;
  controller: Pick<
    MobileRemoteController,
    "status" | "relayStatus" | "stop" | "forget" | "pairingUrl"
  > & {
    configureComputerPasscode?: (passcode: string | null, document?: AbortSignal) => Promise<void>;
    trustedPhones?: (
      request: DesktopTrustedPhonesRequest,
      document?: AbortSignal,
    ) => Promise<DesktopTrustedPhones>;
  } & {
    start(
      opts?: Parameters<MobileRemoteController["start"]>[0],
      document?: AbortSignal,
    ): ReturnType<MobileRemoteController["start"]>;
    enroll(
      input: DesktopRelayEnrollment,
      authorized: () => boolean,
      document?: AbortSignal,
    ): ReturnType<MobileRemoteController["enroll"]>;
  };
  documentSignal?: (event: IpcMainInvokeEvent) => AbortSignal;
  isMainWindow: (sender: WebContents) => boolean;
}) {
  const { ipcMain, controller } = options;
  const allowed = (event: IpcMainInvokeEvent) =>
    !event.sender.isDestroyed() &&
    event.senderFrame === event.sender.mainFrame &&
    options.isMainWindow(event.sender);
  const requireOwner = (event: IpcMainInvokeEvent) => {
    if (!allowed(event)) throw new Error("电脑登记只能由桌面主窗口管理。");
  };
  ipcMain.handle("mobileRemote:start", (event, input?: { mode?: "lan" | "tunnel" | "relay" }) => {
    requireOwner(event);
    return controller.start(input, options.documentSignal?.(event));
  });
  ipcMain.handle("mobileRemote:stop", (event) => {
    requireOwner(event);
    return controller.stop();
  });
  ipcMain.handle("mobileRemote:pairingUrl", (event) => {
    requireOwner(event);
    return controller.pairingUrl();
  });
  ipcMain.handle("mobileRemote:status", (event) => {
    requireOwner(event);
    return controller.status();
  });
  ipcMain.handle("mobileRemote:relayStatus", (event) => {
    requireOwner(event);
    return controller.relayStatus();
  });
  ipcMain.handle("mobileRemote:relayEnroll", (event, input: DesktopRelayEnrollment) => {
    requireOwner(event);
    return controller.enroll(input, () => allowed(event), options.documentSignal?.(event));
  });
  ipcMain.handle("mobileRemote:computerPasscode", (event, passcode: unknown) => {
    requireOwner(event);
    if (passcode !== null && typeof passcode === "object") {
      // The phones trusted through this passcode are listed and revoked on the same channel.
      const request = trustedPhonesRequest(passcode);
      if (!controller.trustedPhones || !request) throw new Error("受信手机管理不可用。");
      return controller.trustedPhones(request, options.documentSignal?.(event));
    }
    if (
      !controller.configureComputerPasscode ||
      (passcode !== null && typeof passcode !== "string")
    )
      throw new Error("电脑口令设置不可用。");
    return controller.configureComputerPasscode(passcode, options.documentSignal?.(event));
  });
  ipcMain.handle("mobileRemote:relayForget", (event) => {
    requireOwner(event);
    return controller.forget();
  });
}

function trustedPhonesRequest(input: object): DesktopTrustedPhonesRequest | undefined {
  const keys = Object.keys(input);
  const request = (input as { trustedPhones?: unknown }).trustedPhones;
  if (keys.length !== 1 || keys[0] !== "trustedPhones" || !request || typeof request !== "object")
    return undefined;
  const { revoke, revokeAll, ...rest } = request as Record<string, unknown>;
  if (Object.keys(rest).length) return undefined;
  if (revoke !== undefined && revokeAll !== undefined) return undefined;
  if (revoke !== undefined)
    return typeof revoke === "string" && revoke.length > 0 && revoke.length <= 256
      ? { revoke }
      : undefined;
  if (revokeAll !== undefined) return revokeAll === true ? { revokeAll: true } : undefined;
  return {};
}
