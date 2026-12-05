import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  AccountFeatureRequest,
  AccountFeaturesApi,
  AccountFeatureSnapshot,
} from "../shared/account-features.js";
function request(action: AccountFeatureRequest): Promise<AccountFeatureSnapshot> {
  return ipcRenderer.invoke("accountFeatures:request", action);
}
export const accountFeaturesApi: AccountFeaturesApi = {
  snapshot: () => request({ op: "snapshot" }),
  refresh: (origin) => request({ op: "refresh", origin }),
  onChanged(callback) {
    const listener = (_event: IpcRendererEvent, snapshot: AccountFeatureSnapshot) =>
      callback(snapshot);
    ipcRenderer.on("accountFeatures:changed", listener);
    return () => ipcRenderer.removeListener("accountFeatures:changed", listener);
  },
};
