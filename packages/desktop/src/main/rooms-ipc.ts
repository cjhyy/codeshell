import { ipcMain, type BrowserWindow } from "electron";
import type { ReadCcRoom } from "../shared/cc-room-reads.js";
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
  ipcMain.handle("ccRoom:probe", (_e, force?: boolean) =>
    deps.readCcRoom("ccRoom/probe", { kind: "claude-code", force }),
  );
  ipcMain.handle("ccRoom:codexProbe", (_e, force?: boolean) =>
    deps.readCcRoom("ccRoom/probe", { kind: "codex", force }),
  );
  ipcMain.handle("ccRoom:listSessions", (_e, cwd: string, all?: boolean) =>
    deps.readCcRoom("ccRoom/sessions", { kind: "claude-code", cwd, all }),
  );
  ipcMain.handle("ccRoom:listCodexSessions", (_e, cwd: string, all?: boolean) =>
    deps.readCcRoom("ccRoom/sessions", { kind: "codex", cwd, all }),
  );
  ipcMain.handle("ccRoom:readHistory", (_e, cwd: string, sessionId: string, limit: number) =>
    deps.readCcRoom("ccRoom/history", { kind: "claude-code", cwd, sessionId, limit }),
  );
  ipcMain.handle("ccRoom:readCodexHistory", (_e, cwd: string, sessionId: string, limit: number) =>
    deps.readCcRoom("ccRoom/history", { kind: "codex", cwd, sessionId, limit }),
  );

  const { quota } = deps;
  registerQuotaIpc(ipcMain, () => mainWindows, quota.service, quota.getLegacyQuota);
}
