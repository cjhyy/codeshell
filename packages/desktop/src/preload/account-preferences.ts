import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  DesktopPreferenceApi,
  DesktopPreferenceAction,
  DesktopDisplayPreferences,
  DesktopPreferenceView,
} from "../shared/account-preferences.js";
function request(action: { op: "display" }): Promise<DesktopDisplayPreferences>;
function request(action: DesktopPreferenceAction): Promise<DesktopPreferenceView>;
function request(action: DesktopPreferenceAction | { op: "display" }) {
  return ipcRenderer.invoke("accountPreferences:request", action);
}
export const desktopPreferenceApi: DesktopPreferenceApi = {
  display: () => request({ op: "display" }),
  onDisplayChanged(callback) {
    const listener = (_event: IpcRendererEvent, display: DesktopDisplayPreferences) =>
      callback(display);
    ipcRenderer.on("accountPreferences:displayChanged", listener);
    return () => ipcRenderer.removeListener("accountPreferences:displayChanged", listener);
  },
  request,
  onChanged(callback) {
    const listener = (_event: IpcRendererEvent, value: DesktopPreferenceView) => callback(value);
    ipcRenderer.on("accountPreferences:changed", listener);
    return () => ipcRenderer.removeListener("accountPreferences:changed", listener);
  },
};
