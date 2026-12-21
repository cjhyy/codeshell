import type { DesktopHostClient } from "./desktop-host-client";
import type { DesktopHostStatus } from "./types";

export function createSessionBridgeApi(desktopHost: DesktopHostClient) {
  return {
    sessionV3: desktopHost.sessionV3,
    onDesktopHostStatus: (cb: (status: DesktopHostStatus) => void) => desktopHost.subscribe(cb),
  };
}
