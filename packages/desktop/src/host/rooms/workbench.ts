import {
  isRoomApprovalDecision,
  type RoomKind,
  type RoomMeta,
} from "@cjhyy/code-shell-host/external-rooms";
import { listBackgroundWorkForUI } from "@cjhyy/code-shell-core/internal";
import {
  requireRendererLinkedSessionPath,
  requireRendererProjectPath,
} from "../../main/renderer-project-path.js";
import { DriveAgentTranscriptAccess } from "../../main/cc-room/drive-agent-transcript-access.js";
import {
  openLinkedSessionFromIpc,
  takeOverLinkedSessionAtHost,
} from "../../main/cc-room/linked-session-ipc.js";
import { roomSettingsState, openRoomSettings } from "../../main/cc-room/room-settings-ipc.js";
import type { ApprovalDecision } from "../../main/cc-room/approval-bridge.js";
import type { createOwnedRooms } from "./runtime.js";
import type { CcRoomSettingsRequest, MobilePermissionMode } from "../../shared/mobile-remote.js";
import type {
  RoomMessage,
  RoomQueueAction,
  WorkbenchRoomEdits,
} from "../../shared/workbench-rooms.js";
import type { roomPhoneActions } from "./phone.js";
type Owned = ReturnType<typeof createOwnedRooms>;
export type WorkbenchRoomCall =
  | { op: "list" }
  | {
      op: "create";
      input: { name?: string; cwd: string; kind?: RoomKind; permissionMode?: MobilePermissionMode };
    }
  | { op: "open" | "close" | "end" | "settings"; roomId: string }
  | ({ op: "send" | "checkInput" } & RoomMessage)
  | { op: "queue" | "stopTurn"; roomId: string }
  | { op: "queueAction"; roomId: string; action: RoomQueueAction }
  | { op: "approval"; roomId: string; requestId: string; turnId: string }
  | { op: "respond"; turnId: string; roomId: string; requestId: string; decision: ApprovalDecision }
  | {
      op: "openSession";
      sessionId: string;
      cwd: string;
      kind?: RoomKind;
      /** Omitted: keep the room's mode, else the mode the CLI last ran it in. */
      mode?: MobilePermissionMode;
      settings?: CcRoomSettingsRequest;
    }
  | { op: "linked"; sessionId: string; cwd: string; kind: RoomKind; source?: unknown }
  | ({ op: "takeOver" } & WorkbenchRoomEdits["rooms/takeOverLinkedSession"]["input"]);
export interface RoomDocument {
  id: number;
  key: string;
  assertCurrent(): void;
}
export function workbenchRoomActions(
  rooms: Owned,
  list: ConstructorParameters<typeof DriveAgentTranscriptAccess>[0],
  /** The one queue of a room, shared with the phones. */
  input: () => ReturnType<typeof roomPhoneActions>["computer"],
  paths: {
    requirePath: typeof requireRendererLinkedSessionPath;
    readLocal: NonNullable<ConstructorParameters<typeof DriveAgentTranscriptAccess>[1]>;
  } = {
    requirePath: requireRendererLinkedSessionPath,
    readLocal: () => listBackgroundWorkForUI("task-inbox", { scope: "all" }),
  },
) {
  const access = new DriveAgentTranscriptAccess(list, paths.readLocal);
  return {
    release(key: string) {
      rooms.modes.cancelRequester(key);
    },
    async run(call: WorkbenchRoomCall, doc: RoomDocument) {
      doc.assertCurrent();
      const m = rooms.manager;
      switch (call.op) {
        case "list":
          return m.listRooms().map(rooms.publicRoom);
        case "create": {
          const input = call.input;
          if (
            !input ||
            (input.kind !== undefined && input.kind !== "claude-code" && input.kind !== "codex") ||
            (input.name !== undefined &&
              (typeof input.name !== "string" || input.name.length > 512)) ||
            (input.permissionMode !== undefined &&
              !["default", "acceptEdits", "bypassPermissions"].includes(input.permissionMode))
          )
            throw Error("invalid room configuration");
          const cwd = await requireRendererProjectPath(input.cwd);
          const kind = input.kind ?? "claude-code";
          const grant = await rooms.modes.resolveCreateMode(kind, cwd, input.permissionMode);
          if ((await requireRendererProjectPath(input.cwd)) !== cwd)
            throw Error("Room project changed");
          if (grant.trustedBypass && !(await rooms.modes.isTrusted(kind, cwd)))
            throw Error("房间所在目录的信任状态已变更。");
          doc.assertCurrent();
          const room = m.createRoom({ name: input.name, cwd, kind, permissionMode: grant.mode });
          if (grant.trustedBypass) rooms.modes.grantTrusted(room.id, room.cwd, room.kind);
          return rooms.publicRoom(room);
        }
        case "open": {
          const result = m.open(call.roomId);
          await rooms.opened(call.roomId, result.status);
          return result;
        }
        case "end":
        case "close":
          m.close(call.roomId);
          return;
        case "send":
          return input().send(call, () => doc.assertCurrent());
        case "checkInput":
          return input().check(call);
        case "queue":
          return input().queue(call.roomId);
        case "queueAction":
          return input().control(call.roomId, call.action);
        case "stopTurn":
          return input().stopTurn(call.roomId);
        case "settings":
          return roomSettingsState(m, call.roomId);
        case "openSession": {
          const result = await openRoomSettings(
            { roomManager: m, roomModes: rooms.modes, broadcastRoomState: rooms.changed },
            call,
            {
              key: doc.key,
              channel: "desktop",
              ownerWebContentsId: doc.id,
              assertCurrent: doc.assertCurrent,
            },
          );
          await rooms.opened(result.roomId, result.status);
          return result;
        }
        case "approval": {
          if (!rooms.pendingApproval(call.roomId, call.turnId, call.requestId)) return null;
          return (
            rooms.approvals
              .pendingRequests(call.roomId)
              .find((req) => req.requestId === call.requestId && !req.purpose) ?? null
          );
        }
        case "respond":
          if (!isRoomApprovalDecision(call.decision)) throw Error("Invalid room approval choice");
          if (!rooms.pendingApproval(call.roomId, call.turnId, call.requestId)) return false;
          return rooms.approvals.respond(call.roomId, call.requestId, call.decision, "desktop");
        case "linked": {
          const open = (id: string, cwd: string, kind: RoomMeta["kind"]) => {
            doc.assertCurrent();
            return openLinkedSessionFromIpc(m, id, cwd, kind);
          };
          let path: string;
          try {
            path = await paths.requirePath(call.cwd);
          } catch (error) {
            doc.assertCurrent();
            if (call.source === undefined) throw error;
            const result = await access.open(
              call.source,
              { externalSessionId: call.sessionId, cwd: call.cwd, kind: call.kind },
              (target) => open(target.externalSessionId, target.cwd, target.kind),
            );
            doc.assertCurrent();
            await rooms.opened(result.roomId, result.status);
            return result;
          }
          const result = open(call.sessionId, path, call.kind);
          await rooms.opened(result.roomId, result.status);
          return result;
        }
        case "takeOver":
          return takeOverLinkedSessionAtHost(
            {
              roomManager: m,
              assertCurrent: doc.assertCurrent,
              requirePath: async (value) => {
                const path = await paths.requirePath(value);
                doc.assertCurrent();
                return path;
              },
              broadcastRoomState: rooms.changed,
            },
            call.roomId,
            call.sessionId,
            call.cwd,
            call.kind,
          );
      }
    },
  };
}
