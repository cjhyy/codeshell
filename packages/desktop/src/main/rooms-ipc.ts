import { ipcMain, type BrowserWindow } from "electron";
import { isBuiltinRuntimeId } from "../shared/external-runtime-models.js";
import type { CcRoomReads, ReadCcRoom } from "../shared/cc-room-reads.js";
import type { MobileRemoteOrchestrator } from "./mobile-remote-orchestrator.js";
import type { createDefaultUsageProviderService } from "./usage-provider-host.js";
import { registerQuotaIpc } from "./quota-ipc.js";

export function registerRoomsIpc(deps: {
  quota: ReturnType<typeof createDefaultUsageProviderService>;
  readCcRoom: ReadCcRoom;
  mainWindows: Set<BrowserWindow>;
  mobileOrchestrator: MobileRemoteOrchestrator;
}) {
  const { mainWindows } = deps;
  ipcMain.handle("rooms:projects", () => deps.mobileOrchestrator.projectList());
  const register = <K extends keyof CcRoomReads>(method: K) => {
    ipcMain.handle(method, (_event, params: CcRoomReads[K]["params"]) => {
      if (!isBuiltinRuntimeId(params?.kind)) throw new Error("Unsupported room runtime");
      return deps.readCcRoom(method, params);
    });
  };
  register("ccRoom/probe");
  register("ccRoom/sessions");
  register("ccRoom/history");

  const { quota } = deps;
  registerQuotaIpc(ipcMain, () => mainWindows, quota.service, quota.getLegacyQuota);
}
