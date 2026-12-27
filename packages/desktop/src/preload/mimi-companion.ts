import { contextBridge, ipcRenderer } from "electron";
import type { MimiCompanionApi } from "../shared/mimi-companion.js";

const api: MimiCompanionApi = {
  getState: () => ipcRenderer.invoke("mimiCompanion:state"),
  onState: (listener) => {
    const receive = (_event: unknown, state: Parameters<typeof listener>[0]) => listener(state);
    ipcRenderer.on("mimiCompanion:state", receive);
    return () => ipcRenderer.removeListener("mimiCompanion:state", receive);
  },
  ready: (result) => ipcRenderer.send("mimiCompanion:ready", result),
  targetPainted: (id) => ipcRenderer.send("mimiCompanion:targetPainted", id),
  interaction: (phase) => ipcRenderer.send("mimiCompanion:interaction", phase),
  pointerRegions: (regions) => ipcRenderer.send("mimiCompanion:interaction", "regions", regions),
  inputReceived: () => ipcRenderer.send("mimiCompanion:inputReceived"),
  move: (position) => ipcRenderer.send("mimiCompanion:move", position),
  openChat: () => ipcRenderer.invoke("mimiCompanion:chat"),
  openActivity: () => ipcRenderer.invoke("mimiCompanion:activity"),
  handoff: (accept) => ipcRenderer.invoke("mimiCompanion:handoff", accept),
  resumeFollowing: () => ipcRenderer.send("mimiCompanion:follow"),
  presence: (action) => ipcRenderer.send("mimiCompanion:presence", action),
  resize: (size) => ipcRenderer.send("mimiCompanion:resize", size),
  stopComputer: () => ipcRenderer.send("mimiCompanion:stopComputer"),
  resumeComputer: () => ipcRenderer.send("mimiCompanion:resumeComputer"),
};

contextBridge.exposeInMainWorld("mimiCompanion", api);
