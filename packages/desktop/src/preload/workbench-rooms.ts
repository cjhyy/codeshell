import type { CodeshellApi } from "./types.js";
import type { DesktopHostClient } from "./desktop-host-client.js";
import type {
  RoomSendResult,
  WorkbenchRoomEdits,
  WorkbenchRoomReads,
} from "../shared/workbench-rooms.js";

export function createWorkbenchRooms(host?: DesktopHostClient) {
  const unavailable = () =>
    Promise.reject(new Error("Room operation was not sent: workbench Host is unavailable."));
  function read<K extends keyof WorkbenchRoomReads>(
    method: K,
    params: WorkbenchRoomReads[K]["params"],
  ) {
    return host ? host.readBusiness(method, params) : unavailable();
  }
  function write<K extends keyof WorkbenchRoomEdits>(
    method: K,
    params: WorkbenchRoomEdits[K]["input"],
  ) {
    return host ? host.writeWorkbench(method, params) : unavailable();
  }
  /** Once posted, a lost or broken answer says nothing about the message itself. */
  async function send(roomId: string, text: string, inputId: string): Promise<RoomSendResult> {
    try {
      return await write("rooms/send", { roomId, text, inputId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("was not sent")
        ? { status: "rejected", message }
        : { status: "unknown", message };
    }
  }
  return {
    rooms: {
      list: () => read("rooms/list", {}),
      create: (input: WorkbenchRoomEdits["rooms/create"]["input"]) => write("rooms/create", input),
      close: (roomId: string) => write("rooms/close", { roomId }),
      open: (roomId: string) => write("rooms/open", { roomId }),
    } satisfies Pick<CodeshellApi["rooms"], "list" | "create" | "open" | "close">,
    ccRoom: {
      closeSession: (roomId: string) => write("rooms/end", { roomId }),
      settingsState: (roomId: string) => read("rooms/settings", { roomId }),
      send,
      checkInput: (roomId, text, inputId) => read("rooms/checkInput", { roomId, text, inputId }),
      queue: (roomId) => read("rooms/queue", { roomId }),
      queueAction: (roomId, action) => write("rooms/queueAction", { roomId, action }),
      stopTurn: (roomId) => write("rooms/stopTurn", { roomId }),
      respondApproval: (roomId, turnId, requestId, decision) =>
        write("rooms/respond", { roomId, turnId, requestId, decision }),
      openSession: (
        ...[sessionId, cwd, mode, kind, settings]: Parameters<CodeshellApi["ccRoom"]["openSession"]>
      ) => write("rooms/openSession", { sessionId, cwd, mode, kind, settings }),
      openLinkedSession: (sessionId, cwd, kind, source) =>
        write("rooms/openLinkedSession", { sessionId, cwd, kind, source }),
      approval: (roomId, turnId, requestId) =>
        read("rooms/approval", { roomId, turnId, requestId }),
      takeOverLinkedSession: (
        ...[roomId, sessionId, cwd, kind]: Parameters<
          CodeshellApi["ccRoom"]["takeOverLinkedSession"]
        >
      ) => write("rooms/takeOverLinkedSession", { roomId, sessionId, cwd, kind }),
    } satisfies Pick<
      CodeshellApi["ccRoom"],
      | "settingsState"
      | "closeSession"
      | "openSession"
      | "openLinkedSession"
      | "approval"
      | "send"
      | "checkInput"
      | "queue"
      | "queueAction"
      | "stopTurn"
      | "respondApproval"
      | "takeOverLinkedSession"
    >,
  };
}
