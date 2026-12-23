import type {
  MobileClientEvent,
  MobileRemotePermissionMode as PermissionMode,
  RoomPublic,
} from "@cjhyy/code-shell-core";
import type { WebTranslationKey } from "../i18n/translate.js";

/** One correlated open/change request, retained until the Host settles it. */
export interface CcRoomOpenRequest {
  requestId: string;
  roomId?: string;
  modelKey?: string | null;
  sessionId: string;
  cwd: string;
  /** Absent: an open that keeps the Host's mode. */
  mode?: PermissionMode;
  revision: number;
  switching: boolean;
  /** Taking over an observe-only room (Desktop's "继续对话 / 接管"). */
  takeOver?: true;
}

export type CcRoomSettingSelection =
  | { mode: PermissionMode; modelKey?: never; takeOver?: never }
  | { modelKey: string | null; mode?: never; takeOver?: never }
  | { takeOver: true; mode?: never; modelKey?: never };

type OpenEvent = Extract<MobileClientEvent, { type: "session-v2/rooms/cli/openSession" | "session-v2/rooms/cli/takeOver" }>;
type Preparation =
  | { request: CcRoomOpenRequest; event: OpenEvent; notice?: never }
  | { request?: never; event?: never; notice?: WebTranslationKey };

/**
 * Capture a settings request from the viewed room without optimistic changes.
 * This is only the local admission check; Host catalog validation, real mode,
 * busy state and authorization remain authoritative across asynchronous waits.
 */
export function prepareCcRoomSettingChange(
  selection: CcRoomSettingSelection,
  current: {
    roomId?: string;
    room?: RoomPublic;
    sessionId?: string;
    cwd?: string;
    kind: RoomPublic["kind"];
    revision: number;
    online: boolean;
    modelSelection: boolean;
    inputPending: boolean;
    changePending: boolean;
    hasQueuedTurns: boolean;
    models: readonly { key: string; kind: RoomPublic["kind"] }[];
  },
): Preparation {
  const { roomId, room, sessionId, cwd } = current;
  const changingModel = selection.modelKey !== undefined;
  if (!roomId || !sessionId || !cwd || (changingModel && room?.id !== roomId)) return {};
  if (current.inputPending)
    return {
      notice: "mobile.notice.roomInputPending",
    };
  if (!current.online) return { notice: "mobile.connection.offlineTitle" };
  if (selection.takeOver) {
    // Only an observe-only room can be taken over; the Host decides the rest.
    if (!room?.observing || room.id !== roomId || current.changePending) return {};
    const requestId = `cc-takeover-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return {
      request: {
        requestId,
        roomId,
        sessionId,
        cwd,
        mode: "default",
        revision: current.revision,
        switching: true,
        takeOver: true,
      },
      event: { type: "session-v2/rooms/cli/takeOver", roomId, sessionId, cwd, kind: room.kind, requestId },
    };
  }
  if (changingModel) {
    if (!current.modelSelection) return { notice: "mobile.notice.ccModelUnsupported" };
    if (room!.observing) return { notice: "mobile.notice.ccRoomObserving" };
    if (current.changePending || current.hasQueuedTurns)
      return { notice: "mobile.notice.ccModelBusy" };
    if (
      selection.modelKey !== null &&
      !current.models.some((model) => model.key === selection.modelKey && model.kind === room!.kind)
    )
      return { notice: "mobile.notice.ccModelUnavailable" };
    if ((room!.modelKey ?? null) === selection.modelKey) return {};
  }
  // Model-only requests carry the last displayed mode for wire compatibility;
  // the Host preserves the room's actual mode rather than applying this snapshot.
  const mode = changingModel ? room!.permissionMode : selection.mode!;
  const requestId = `cc-${changingModel ? "model" : "mode"}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const fields = {
    requestId,
    roomId,
    sessionId,
    cwd,
    mode,
    ...(changingModel ? { modelKey: selection.modelKey } : {}),
  };
  return {
    request: { ...fields, revision: current.revision, switching: true },
    event: {
      type: "session-v2/rooms/cli/openSession",
      ...fields,
      kind: changingModel ? room!.kind : current.kind,
    },
  };
}
