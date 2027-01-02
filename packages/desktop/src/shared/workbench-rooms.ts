import type { MobileTurnQueueState, RoomPublic } from "@cjhyy/code-shell-core";
import type { RoomKind } from "@cjhyy/code-shell-host/external-rooms";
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

export type WorkbenchRoomCreate = {
  cwd: string;
  name?: string;
  kind?: "claude-code" | "codex";
  permissionMode?: MobilePermissionMode;
};
export type RoomApprovalForm = Extract<
  import("@cjhyy/code-shell-core").MobileServerEvent,
  { type: "session-v2/rooms/cli/approvalRequest" }
>["req"];
/** One message, named by its sender so that asking again never sends it twice. */
export type RoomMessage = {
  roomId: string;
  text: string;
  inputId: string;
};
export type RoomSendResult =
  | { status: "accepted" }
  /** Kept behind other messages or the running turn. */
  | { status: "queued" }
  /** Not delivered, for this reason. */
  | { status: "rejected"; message: string }
  /** It may have been delivered. Only a check may follow, never another send. */
  | { status: "unknown"; message?: string };
export type RoomQueueAction = { kind: "cancel" | "retry"; entryId: string } | { kind: "resume" };

export interface WorkbenchRoomReads {
  "rooms/queue": { params: { roomId: string }; result: MobileTurnQueueState };
  /** What became of a message whose answer was lost. Sends nothing. */
  "rooms/checkInput": { params: RoomMessage; result: RoomSendResult };
  "rooms/approval": {
    params: { roomId: string; turnId: string; requestId: string };
    result: RoomApprovalForm | null;
  };
  "rooms/list": { params: Record<string, never>; result: RoomPublic[] };
  "rooms/settings": { params: { roomId: string }; result: CcRoomSettingsState };
}
export interface WorkbenchRoomEdits {
  "rooms/create": { input: WorkbenchRoomCreate; result: RoomPublic };
  "rooms/open": {
    input: { roomId: string };
    result: { status: "running" | "observing" | "missing" };
  };
  "rooms/close": { input: { roomId: string }; result: void };
  "rooms/end": { input: { roomId: string }; result: void };
  "rooms/send": { input: RoomMessage; result: RoomSendResult };
  "rooms/queueAction": {
    input: { roomId: string; action: RoomQueueAction };
    result: { ok: true } | { ok: false; message: string };
  };
  /** False: this room's CLI cannot end one turn and keep its process. */
  "rooms/stopTurn": { input: { roomId: string }; result: boolean };
  "rooms/respond": {
    input: { roomId: string; requestId: string; turnId: string; decision: unknown };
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
    name === "rooms/queueAction" ||
    name === "rooms/stopTurn" ||
    name === "rooms/respond" ||
    name === "rooms/openSession" ||
    name === "rooms/openLinkedSession" ||
    name === "rooms/takeOverLinkedSession"
  );
}
