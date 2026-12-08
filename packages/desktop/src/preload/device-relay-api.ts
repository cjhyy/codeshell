import { ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopRelayApi, DesktopRelayStatus } from "../shared/device-relay.js";

// Passcode changes and the phones trusted through that passcode share one owner-window channel.
const computerPasscode = (input: unknown) =>
  ipcRenderer.invoke("mobileRemote:computerPasscode", input);

export const deviceRelayApi: DesktopRelayApi = {
  configureComputerPasscode: (passcode: string | null) => computerPasscode(passcode),
  trustedPhones: (request = {}) => computerPasscode({ trustedPhones: request }),
  status: () => ipcRenderer.invoke("mobileRemote:relayStatus"),
  enroll: (input) => ipcRenderer.invoke("mobileRemote:relayEnroll", input),
  forget: () => ipcRenderer.invoke("mobileRemote:relayForget"),
  onStatus(callback) {
    const listener = (_event: IpcRendererEvent, status: DesktopRelayStatus) => callback(status);
    ipcRenderer.on("mobileRemote:relayStatusChanged", listener);
    return () => ipcRenderer.removeListener("mobileRemote:relayStatusChanged", listener);
  },
};
