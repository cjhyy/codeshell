import type { IpcRenderer } from "electron";
import type { CodeshellApi } from "./types.js";
import type { DesktopHostClient } from "./desktop-host-client.js";
import type { WorkbenchRoomEdits, WorkbenchRoomReads } from "../shared/workbench-rooms.js";

export function createWorkbenchRooms(ipc: Pick<IpcRenderer, "invoke">, host?: DesktopHostClient) {
  function read<K extends keyof WorkbenchRoomReads>(
    method: K,
    params: WorkbenchRoomReads[K]["params"],
    legacy: () => Promise<WorkbenchRoomReads[K]["result"]>,
  ) {
    return host ? host.readBusiness(method, params, legacy) : legacy();
  }
  function write<K extends keyof WorkbenchRoomEdits>(
    method: K,
    params: WorkbenchRoomEdits[K]["input"],
    legacy: () => Promise<WorkbenchRoomEdits[K]["result"]>,
  ) {
    return host ? host.writeWorkbench(method, params, legacy) : legacy();
  }
  const legacyHistory = (roomId: string, request: unknown) =>
    ipc.invoke("ccRoom:roomHistory", roomId, request);
  return {
    rooms: {
      list: () => read("rooms/list", {}, () => ipc.invoke("rooms:list")),
      create: (input: WorkbenchRoomEdits["rooms/create"]["input"]) =>
        write("rooms/create", input, () => ipc.invoke("rooms:create", input)),
      close: (roomId: string) =>
        write("rooms/close", { roomId }, () => ipc.invoke("rooms:close", roomId)),
      open: (roomId: string) =>
        write("rooms/open", { roomId }, () => ipc.invoke("rooms:open", roomId)),
      send: (roomId: string, text: string) =>
        write("rooms/send", { roomId, text }, () => ipc.invoke("rooms:send", roomId, text)),
      history: (roomId: string, sinceSeq?: number) =>
        read("rooms/messages", { roomId, sinceSeq }, () =>
          ipc.invoke("rooms:history", roomId, sinceSeq),
        ),
    } satisfies Pick<
      CodeshellApi["rooms"],
      "list" | "create" | "open" | "close" | "send" | "history"
    >,
    ccRoom: {
      closeSession: (roomId: string) =>
        write("rooms/end", { roomId }, () => ipc.invoke("ccRoom:closeSession", roomId)),
      settingsState: (roomId: string) =>
        read("rooms/settings", { roomId }, () => ipc.invoke("ccRoom:settingsState", roomId)),
      send: (roomId: string, text: string) =>
        write("rooms/send", { roomId, text }, () => ipc.invoke("ccRoom:send", roomId, text)),
      respondApproval: (roomId: string, requestId: string, decision: unknown) =>
        write("rooms/respond", { roomId, requestId, decision }, () =>
          ipc.invoke("ccRoom:respondApproval", roomId, requestId, decision),
        ),
      openSession: (
        ...[sessionId, cwd, mode, kind, settings]: Parameters<CodeshellApi["ccRoom"]["openSession"]>
      ) =>
        write("rooms/openSession", { sessionId, cwd, mode, kind, settings }, () =>
          ipc.invoke("ccRoom:openSession", sessionId, cwd, mode, kind, settings),
        ),
      takeOverLinkedSession: (
        ...[roomId, sessionId, cwd, kind]: Parameters<
          CodeshellApi["ccRoom"]["takeOverLinkedSession"]
        >
      ) =>
        write("rooms/takeOverLinkedSession", { roomId, sessionId, cwd, kind }, () =>
          ipc.invoke("ccRoom:takeOverLinkedSession", roomId, sessionId, cwd, kind),
        ),
      roomHistory: (roomId: string, sinceSeq?: number) =>
        read("rooms/messages", { roomId, sinceSeq }, () => legacyHistory(roomId, sinceSeq)),
      roomHistoryPage: (
        roomId: string,
        request: WorkbenchRoomReads["rooms/historyPage"]["params"]["request"],
      ) => read("rooms/historyPage", { roomId, request }, () => legacyHistory(roomId, request)),
    } satisfies Pick<
      CodeshellApi["ccRoom"],
      | "settingsState"
      | "closeSession"
      | "openSession"
      | "send"
      | "respondApproval"
      | "roomHistory"
      | "roomHistoryPage"
      | "takeOverLinkedSession"
    >,
  };
}
