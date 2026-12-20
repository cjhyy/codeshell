import type { DesktopHostClient } from "./desktop-host-client";
import type { DesktopHostStatus } from "./types";

export function createSessionBridgeApi(desktopHost: DesktopHostClient) {
  return {
    sessionV3: desktopHost.sessionV3,
    sessionV2: {
      initialize: () => desktopHost.initializeSessionV2(),
      listProjects: desktopHost.sessionV2.listProjects.bind(desktopHost.sessionV2),
      listSessions: desktopHost.sessionV2.listSessions.bind(desktopHost.sessionV2),
      readOutput: desktopHost.sessionV2.readOutput.bind(desktopHost.sessionV2),
      readItem: desktopHost.sessionV2.readItem.bind(desktopHost.sessionV2),
      output: desktopHost.sessionV2.output.bind(desktopHost.sessionV2),
      resolveSession: desktopHost.sessionV2.resolveSession.bind(desktopHost.sessionV2),
      submitInput: desktopHost.sessionV2.submitInput.bind(desktopHost.sessionV2),
      getInputReceipt: desktopHost.sessionV2.getInputReceipt.bind(desktopHost.sessionV2),
    },
    onDesktopHostStatus: (cb: (status: DesktopHostStatus) => void) => desktopHost.subscribe(cb),
  };
}
