import type {
  RoomPublic,
} from "@cjhyy/code-shell-core";
import type {
  RoomKind,
} from "@cjhyy/code-shell-host/external-rooms";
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

export interface RoomTranscriptSource {
  jobId: string;
  sourceSessionId: string;
}

export interface RoomTranscriptTarget {
  sessionId: string;
  cwd: string;
  kind: RoomKind;
}

export type RoomTranscriptSubscribe = RoomTranscriptTarget & {
  roomId: string;
  limit?: number;
  recoverySource?: RoomTranscriptSource;
};

export type WorkbenchRoomCreate = {
  cwd: string;
  name?: string;
  kind?: "claude-code" | "codex";
  permissionMode?: MobilePermissionMode;
};
type PreloadRoom = import("../preload/types.js").CodeshellApi["ccRoom"];
export interface WorkbenchCliHistory {
  "ccRoom/history": {
    params: { kind: RoomKind; cwd: string; sessionId: string; limit: number };
    result: Awaited<ReturnType<PreloadRoom["readHistory"]>>;
  };
}
export interface WorkbenchRoomReads {
  "rooms/list": { params: Record<string, never>; result: RoomPublic[] };
  "rooms/settings": { params: { roomId: string }; result: CcRoomSettingsState };
  "rooms/messages": {
    params: { roomId: string; sinceSeq?: number };
    result: import("../preload/types.js").RoomMessageWire[];
  };
  "rooms/historyPage": {
    params: { roomId: string; request: Parameters<PreloadRoom["roomHistoryPage"]>[1] };
    result: Awaited<ReturnType<PreloadRoom["roomHistoryPage"]>>;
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
      /** Omitted: keep the room's mode, else the mode the CLI last ran it in. */
      mode?: string;
      settings?: CcRoomSettingsRequest;
    };
    result: CcRoomOpenResult;
  };
  "rooms/openLinkedSession": {
    input: RoomTranscriptTarget & { source?: RoomTranscriptSource };
    result: {
      roomId: string;
      status: "observing" | "running";
      mode: MobilePermissionMode;
      cwd: string;
    };
  };
  "rooms/subscribeTranscript": {
    input: RoomTranscriptSubscribe;
    result: Awaited<ReturnType<PreloadRoom["subscribeTranscript"]>>;
  };
  "rooms/unsubscribeTranscript": { input: { roomId: string }; result: void };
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
    name === "rooms/openLinkedSession" ||
    name === "rooms/takeOverLinkedSession"
  );
}
