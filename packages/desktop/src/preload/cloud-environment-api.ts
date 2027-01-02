import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  CloudConnection,
  CloudEnvironmentBridge,
  CloudEnvironmentEvent,
  CloudConnectionStatus,
  CloudIpcResult,
} from "../shared/cloud-environment";
import { cloudResult } from "../shared/cloud-environment";

const attempt = <T>(method: string, input: unknown): Promise<CloudIpcResult<T>> =>
  ipcRenderer.invoke(`cloudEnvironment:${method}`, input);
const invoke = async <T>(method: string, input: unknown): Promise<T> =>
  cloudResult(await attempt<T>(method, input));

export const cloudEnvironmentApi: CloudEnvironmentBridge = {
  discover: (input) => invoke("discover", input),
  login: (input) => invoke("login", input),
  listBindings: (input) => invoke("listBindings", input),
  bind: (input) => invoke("bind", input),
  select: (input) => invoke("select", input),
  getSelection: (input) => invoke("getSelection", input),
  connect: (input) => attempt<CloudConnection>("connect", input),
  start: (input) => invoke("start", input),
  request: (input) => attempt<unknown>("request", input),
  listSessions: (input) => invoke("listSessions", input),
  readConfiguration: (input) => invoke("readConfiguration", input),
  upload: (input) => invoke("upload", input),
  disconnect: (input) => invoke("disconnect", input),
  onEvent(callback) {
    const listener = (_event: IpcRendererEvent, payload: CloudEnvironmentEvent) =>
      callback(payload);
    ipcRenderer.on("cloudEnvironment:event", listener);
    return () => ipcRenderer.removeListener("cloudEnvironment:event", listener);
  },
  onStatus(callback) {
    const listener = (_event: IpcRendererEvent, payload: CloudConnectionStatus) =>
      callback(payload);
    ipcRenderer.on("cloudEnvironment:status", listener);
    return () => ipcRenderer.removeListener("cloudEnvironment:status", listener);
  },
};
