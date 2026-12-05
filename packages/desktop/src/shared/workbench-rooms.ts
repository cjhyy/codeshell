import type {
  RoomHistoryPage,
  RoomHistoryRequest,
  RoomMessage,
  RoomPublic,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { CcRoomSettingsState, MobilePermissionMode } from "./mobile-remote.js";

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
}
export function isWorkbenchRoomEdit(name: string): name is keyof WorkbenchRoomEdits {
  return (
    name === "rooms/create" ||
    name === "rooms/open" ||
    name === "rooms/close" ||
    name === "rooms/end" ||
    name === "rooms/send" ||
    name === "rooms/respond"
  );
}
