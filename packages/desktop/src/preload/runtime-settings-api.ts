import type { IpcRenderer } from "electron";
import {
  RUNTIME_SETTINGS_CHANGED,
  RUNTIME_SETTINGS_IPC,
  type RuntimeSettingsApi,
  type RuntimeSettingsRequest,
} from "../shared/runtime-settings.js";

export function createRuntimeSettingsApi(ipc: Pick<IpcRenderer, "invoke">): RuntimeSettingsApi {
  const request = (value: RuntimeSettingsRequest) => ipc.invoke(RUNTIME_SETTINGS_IPC, value);
  return Object.freeze({
    list: () => request({ action: "list" }),
    refresh: () => request({ action: "refresh" }),
    approve: (token: string) => request({ action: "approve", token }),
    test: (token: string) => request({ action: "test", token }),
    revoke: (token: string) => request({ action: "revoke", token }),
  });
}

export function subscribeRuntimeCatalog(
  ipc: Pick<IpcRenderer, "on" | "removeListener">,
  callback: () => void,
): () => void {
  const listener = () => callback();
  ipc.on(RUNTIME_SETTINGS_CHANGED, listener);
  return () => {
    ipc.removeListener(RUNTIME_SETTINGS_CHANGED, listener);
  };
}
