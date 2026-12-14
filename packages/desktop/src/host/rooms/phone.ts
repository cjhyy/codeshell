import {
  mobileTranscriptSubscriberId,
  type TurnQueueDispatchResult,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { createOwnedRooms } from "./runtime.js";
import {
  MobileTurnQueueHost,
  roomInputAuthority,
  submitThroughOriginalPath,
  type QueuedDispatch,
} from "../../main/mobile-remote/turn-queue-host.js";
import { handleRoomEvent, type MobileRoomContext } from "./phone-events.js";
import { handleCcRoomEvent, type MobileCcRoomContext } from "./phone-cc-events.js";
import type { AuthenticatedRoomPhoneEvent } from "./phone-contracts.js";
import {
  requireRendererLinkedSessionPath,
  requireRendererProjectPath,
} from "../../main/renderer-project-path.js";
import { mobileRoomModeRequesterKey } from "../../main/cc-room/room-mode-authority.js";

export interface RoomPhoneEffects {
  authorize(deviceId: string, viewerId?: string): Promise<void>;
  send(
    scope: "viewer" | "device" | "broadcast",
    id: string | undefined,
    event: MobileServerEvent,
  ): void;
  uploads: MobileRoomContext["uploads"] & {
    retain(device: string, id: string): Promise<void>;
    discard(device: string, id: string): Promise<void>;
  };
  settle: MobileRoomContext["settleMobileUploadClaims"];
  projects: MobileRoomContext["sendProjectList"];
  history: NonNullable<MobileRoomContext["roomHistory"]>;
  read: MobileCcRoomContext["readCcRoom"];
}
import { isRoomPhoneEvent } from "./phone-route.js";
type Owned = ReturnType<typeof createOwnedRooms>;
export function roomPhoneActions(rooms: Owned, effects: RoomPhoneEffects) {
  const viewers = new Map<string, string>();
  let devices: string[] = [];
  const lifetime = new AbortController();
  const remote = {
    hasAuthenticatedViewer: (viewer: string, device: string) =>
      !lifetime.signal.aborted && viewers.get(viewer) === device,
    onlineDeviceIds: () => devices,
    sendToDevice: (id: string, event: MobileServerEvent) => effects.send("device", id, event),
    sendToViewer: (id: string, event: MobileServerEvent) => effects.send("viewer", id, event),
    broadcast: (event: MobileServerEvent) => effects.send("broadcast", undefined, event),
  };
  const ctx: MobileRoomContext & MobileCcRoomContext = {
    remote,
    roomManager: rooms.manager,
    recheckCreate: async (cwd) => {
      if ((await requireRendererProjectPath(cwd)) !== cwd) throw Error("Room project changed");
    },
    roomModes: rooms.modes,
    roomHistory: effects.history,
    roomToPublic: rooms.publicRoom,
    sendProjectList: effects.projects,
    uploads: effects.uploads,
    settleMobileUploadClaims: effects.settle,
    approvalBridge: rooms.approvals,
    transcriptSubscriptions: rooms.transcripts,
    readCcRoom: effects.read,
    requireLinkedSessionPath: requireRendererLinkedSessionPath,
    broadcastRoomState: rooms.changed,
    roomMatchesTranscript: rooms.matches,
  };
  async function queued(dispatch: QueuedDispatch): Promise<TurnQueueDispatchResult> {
    const { event, deviceId, roomMode, assertRoomTarget } = dispatch;
    if (event.type !== "room.send") throw Error("Unsupported queued room command");
    let stopped = false;
    const current = () => {
      lifetime.signal.throwIfAborted();
      if (dispatch.stopped()) {
        stopped = true;
        throw Error("房间已停止，排队消息尚未发送。");
      }
      if (rooms.manager.effectiveMode(event.roomId) !== roomMode)
        throw Error("房间权限模式已变更。");
      assertRoomTarget?.();
      if (
        !dispatch.detached &&
        (!event.viewerId || !remote.hasAuthenticatedViewer(event.viewerId, deviceId))
      )
        throw Error("设备连接已结束");
    };
    const authorize = async () => {
      await effects.authorize(deviceId, dispatch.detached ? undefined : event.viewerId);
      current();
    };
    try {
      await authorize();
      const result = await submitThroughOriginalPath(remote, event, (transport) =>
        handleRoomEvent(
          {
            ...ctx,
            remote: transport,
            authorizeSubmit: authorize,
            beforePhysicalSubmit: current,
            assertInputTarget: assertRoomTarget,
            detachedQueueSubmission: dispatch.detached,
          },
          event,
        ),
      );
      return stopped && !result.ok && !result.uncertain
        ? { ok: false, requeue: true, message: "房间已停止，排队消息尚未发送。" }
        : result;
    } catch (error) {
      return {
        ok: false,
        ...(stopped ? { requeue: true } : {}),
        message: error instanceof Error ? error.message : "房间消息尚未发送。",
      };
    }
  }
  const queue = new MobileTurnQueueHost({
    remote,
    uploads: effects.uploads,
    roomReceipts: rooms.manager,
    isSessionBusy: () => false,
    isSessionAuthorized: () => false,
    captureSession: async () => undefined,
    room: (id) => {
      const room = rooms.manager.getRoom(id);
      const mode = rooms.manager.effectiveMode(id);
      return (
        room && {
          observing: room.linkedSessionMode === "observe-only",
          mode,
          authority: roomInputAuthority(room, mode),
          busy: rooms.manager.isExecutionBusy(id),
        }
      );
    },
    submit: queued,
  });
  rooms.manager.setHostTurnHooks({
    hasPendingTurns: (roomId) => queue.hasPendingTurns({ kind: "room", roomId }),
    beforeClose: (roomId) => queue.pauseForStop({ kind: "room", roomId }),
  });
  return {
    async handle(event: AuthenticatedRoomPhoneEvent, signal: AbortSignal) {
      const { deviceId, viewerId } = event;
      if (!deviceId || !viewerId || !isRoomPhoneEvent(event))
        throw Error("Unauthenticated room command");
      const stopped = event.type === "room.send" ? queue.roomStopped(event.roomId) : undefined;
      const assertTarget =
        event.type === "room.send" ? queue.captureRoomTarget(event.roomId) : undefined;
      try {
        await effects.authorize(deviceId, viewerId);
      } catch (error) {
        // A create / CLI open waits on its correlation id; a bare throw reaches
        // the phone only as an uncorrelated "Client event failed".
        const requestId =
          event.type === "room.create" ||
          event.type === "room.itemDetail" ||
          event.type === "ccRoom.openSession" ||
          event.type === "ccRoom.takeOver"
            ? event.requestId
            : undefined;
        if (!requestId || signal.aborted || lifetime.signal.aborted) throw error;
        remote.sendToViewer(viewerId, {
          type: "room.error",
          requestId,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      viewers.set(viewerId, deviceId);
      queue.observeViewer(viewerId, deviceId);
      const current = () => {
        signal.throwIfAborted();
        if (!remote.hasAuthenticatedViewer(viewerId, deviceId))
          throw Error("requester disconnected");
      };
      const authorize = async () => {
        await effects.authorize(deviceId, viewerId);
        current();
      };
      if (
        event.type === "room.open" ||
        event.type === "room.create" ||
        event.type === "ccRoom.unsubscribeTranscript"
      )
        rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewerId));
      if (
        queue.control(event) ||
        (await queue.submit(event, stopped && { stopped, authorize, assertTarget }))
      )
        return;
      current();
      queue.before(event);
      if (event.type === "room.create") {
        const { requestId } = event;
        const cwd = await requireRendererProjectPath(event.cwd).catch((error: unknown) => {
          // Say why on the create's correlation id; a bare throw only reaches
          // the phone as an uncorrelated "Client event failed".
          current();
          remote.sendToViewer(viewerId, {
            type: "room.error",
            ...(requestId ? { requestId } : {}),
            message: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        });
        if (cwd === undefined) return;
        current();
        event = { ...event, cwd };
      }
      if (event.type.startsWith("ccRoom.")) {
        let subscribed = false;
        let watched: string | undefined;
        await handleCcRoomEvent(
          {
            ...ctx,
            assertCurrent: current,
            remote: {
              ...remote,
              sendToViewer: (v, e) => {
                if (v === viewerId && e.type === "ccRoom.transcriptSubscribed") subscribed = true;
                if (v === viewerId && e.type === "ccRoom.opened" && e.transcript)
                  watched = e.roomId;
                remote.sendToViewer(v, e);
              },
              hasAuthenticatedViewer: (v, d) =>
                !signal.aborted && remote.hasAuthenticatedViewer(v, d),
            },
          },
          event,
        );
        if (event.type === "ccRoom.subscribeTranscript") return subscribed;
        // Native re-subscribes this view after a Host restart, like a subscribe.
        if (event.type === "ccRoom.openSession" && watched) return { transcriptRoomId: watched };
      } else {
        await handleRoomEvent(
          {
            ...ctx,
            assertInputTarget: assertTarget,
            beforePhysicalSubmit: () => {
              current();
              if (stopped?.()) throw Error("房间已停止，这条消息尚未发送。");
              assertTarget?.();
            },
            authorizeSubmit: authorize,
          },
          event,
        );
      }
    },
    presence: (online: string[]) => {
      devices = online;
    },
    observed: (roomId: string, message: unknown) => queue.observeRoomMessage(roomId, message),
    left(viewer: string) {
      viewers.delete(viewer);
      queue.releaseViewer(viewer);
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
      rooms.transcripts.unsubscribeSubscriber(mobileTranscriptSubscriberId(viewer));
    },
    cancel(viewer: string) {
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
    },
    close() {
      lifetime.abort();
      queue.dispose();
      viewers.clear();
    },
  };
}
