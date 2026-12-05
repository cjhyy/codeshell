import type {
  RoomHistoryPage,
  RoomHistoryRequest,
  RoomKind,
  RoomMessage,
  RoomPublic,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { DesktopHostIdentity } from "./desktop-host-protocol.js";
import type {
  CcRoomOpenResult,
  CcRoomSettingsRequest,
  CcRoomSettingsState,
  MobilePermissionMode,
} from "./mobile-remote.js";

export function roomWorkbenchKey({
  webContentsId,
  frameToken,
  frameGeneration,
}: DesktopHostIdentity) {
  return JSON.stringify([webContentsId, frameToken, frameGeneration]);
}

export type WorkbenchRoomCreate = {
  cwd: string;
  name?: string;
  kind?: "claude-code" | "codex";
  permissionMode?: MobilePermissionMode;
};
export interface WorkbenchRoomReads {
  "rooms/list": { params: Record<string, never>; result: RoomPublic[] };
  "rooms/settings": { params: { roomId: string }; result: CcRoomSettingsState };
  "rooms/messages": { params: { roomId: string; sinceSeq?: number }; result: RoomMessage[] };
  "rooms/historyPage": {
    params: { roomId: string; request: RoomHistoryRequest };
    result: RoomHistoryPage<RoomMessage>;
  };
}
export interface WorkbenchRoomEdits {
  "rooms/create": { input: WorkbenchRoomCreate; result: RoomPublic };
  "rooms/open": {
    input: { roomId: string };
    result: { status: "running" | "observing" | "missing" };
  };
  "rooms/close": { input: { roomId: string }; result: void };
  "rooms/end": { input: { roomId: string }; result: void };
  "rooms/send": { input: { roomId: string; text: string }; result: boolean };
  "rooms/respond": {
    input: { roomId: string; requestId: string; decision: unknown };
    result: boolean;
  };
  "rooms/openSession": {
    input: {
      sessionId: string;
      cwd: string;
      kind?: RoomKind;
      mode: string;
      settings?: CcRoomSettingsRequest;
    };
    result: CcRoomOpenResult;
  };
  "rooms/takeOverLinkedSession": {
    input: { roomId: string; sessionId: string; cwd: string; kind: RoomKind };
    result: {
      roomId: string;
      status: "running";
      mode: MobilePermissionMode;
      cwd: string;
    };
  };
}
export function isWorkbenchRoomEdit(name: string): name is keyof WorkbenchRoomEdits {
  return (
    name === "rooms/create" ||
    name === "rooms/open" ||
    name === "rooms/close" ||
    name === "rooms/end" ||
    name === "rooms/send" ||
    name === "rooms/respond" ||
    name === "rooms/openSession" ||
    name === "rooms/takeOverLinkedSession"
  );
}
