import {
  RoomWriterOccupiedError,
  roomInputEvidence,
  roomInputReceipt,
} from "@cjhyy/code-shell-host/external-rooms";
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
import { ComposerProposals, type ComposerRequest } from "../../main/mobile-remote/composer-mode.js";
import { isRoomPhoneEvent } from "./phone-route.js";
type Owned = ReturnType<typeof createOwnedRooms>;
export function roomPhoneActions(rooms: Owned, effects: RoomPhoneEffects) {
  const proposals = new ComposerProposals();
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
    checkWriter: rooms.checkWriter,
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
      // The original device still has its files on a definite synchronous refusal.
      // Do not pin a fresh batch of ready spools for twelve hours per retry.
      if (
        !dispatch.detached &&
        event.expectedSessionId &&
        !stopped &&
        !result.ok &&
        !result.uncertain &&
        !result.requeue
      ) {
        await Promise.allSettled(
          (event.attachments ?? []).flatMap((item) =>
            item.transport === "upload" ? [effects.uploads.discard(deviceId, item.uploadId)] : [],
          ),
        );
      }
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
    inputEvidence: async (entry, _sentAt, terminalSeen) => {
      const { event, assertRoomTarget } = entry.payload;
      if (event.type !== "room.send" || !assertRoomTarget) return "unknown";
      await effects.authorize(entry.deviceId);
      assertRoomTarget();
      const result = await roomInputEvidence(
        rooms.manager,
        event.roomId,
        roomInputReceipt(event, entry.clientMessageId, entry.deviceId),
        terminalSeen,
      );
      await effects.authorize(entry.deviceId);
      lifetime.signal.throwIfAborted();
      assertRoomTarget();
      return result;
    },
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
  async function composer(
    event: ComposerRequest,
    authorize: () => Promise<void>,
    current: () => void,
  ) {
    const { target, requestId, viewerId } = event;
    if (target.kind === "work") return;
    const roomId = target.id;
    const state = () => {
      current();
      const room = rooms.manager.getRoom(roomId);
      const mode = rooms.manager.effectiveMode(roomId);
      if (
        !room ||
        !mode ||
        room.kind !== target.kind ||
        room.claudeSessionId !== target.sessionId ||
        room.linkedSessionMode === "observe-only" ||
        rooms.manager.isExecutionBusy(roomId) ||
        rooms.approvals.pendingRequests(roomId).length ||
        queue.hasPendingTurns({ kind: "room", roomId })
      )
        throw Error("房间只读、繁忙或有未处理审批。");
      const revision = rooms.manager.roomRevision(roomId);
      return { room, mode, revision, stamp: JSON.stringify([room.cwd, room.modelKey, revision]) };
    };
    const reply = (fields: Partial<Extract<MobileServerEvent, { type: "composer.result" }>>) =>
      remote.sendToViewer(viewerId, {
        type: "composer.result",
        requestId,
        catalog: { target },
        ...fields,
      });
    try {
      if (event.type === "composer.read") proposals.revoke(viewerId);
      let before = state();
      const binding = {
        roomId,
        kind: target.kind,
        cwd: before.room.cwd,
        sessionId: target.sessionId,
      };
      if (event.type === "composer.setMode") {
        proposals.consume(event, before.mode, before.stamp);
        const result = await rooms.modes.openSession({
          ...binding,
          mode: event.mode,
          expectedRevision: before.revision,
          requester: {
            key: mobileRoomModeRequesterKey(viewerId),
            channel: "mobile",
            openRequestId: requestId,
            assertCurrent: current,
          },
          recheckViewer: async () => {
            await authorize();
            if (
              rooms.approvals.pendingRequests(roomId).length ||
              queue.hasPendingTurns({ kind: "room", roomId })
            )
              throw Error("房间有未处理请求。");
          },
        });
        current();
        if (result.changed) rooms.changed(roomId);
        if (result.roomId !== roomId || result.mode !== event.mode || result.status === "missing")
          throw Error("房间没有确认这次更改。");
        before = state();
        if (before.mode !== result.mode) throw Error("房间权限已改变。");
      } else {
        await rooms.modes.inspect(binding);
        await authorize();
        if (state().stamp !== before.stamp) throw Error("房间已变化。");
      }
      reply({ catalog: { target, approval: proposals.issue(event, before.mode, before.stamp) } });
    } catch (error) {
      current();
      reply(
        event.type === "composer.read"
          ? {}
          : { error: error instanceof Error ? error.message : "未能确认批准方式。" },
      );
    }
  }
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
        event.type === "room.send" ||
        event.type === "room.check" ||
        event.type === "ccRoom.takeOver"
          ? queue.captureRoomTarget(event.roomId)
          : undefined;
      try {
        await effects.authorize(deviceId, viewerId);
      } catch (error) {
        if (
          (event.type === "composer.read" || event.type === "composer.setMode") &&
          !signal.aborted &&
          !lifetime.signal.aborted
        ) {
          remote.sendToViewer(viewerId, {
            type: "composer.result",
            requestId: event.requestId,
            catalog: { target: event.target },
            error: "房间授权已失效。",
          });
          return;
        }
        // A create / CLI open waits on its correlation id; a bare throw reaches
        // the phone only as an uncorrelated "Client event failed".
        const requestId =
          event.type === "room.create" ||
          event.type === "room.check" ||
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
      if (event.type === "room.check") {
        const { roomId, sessionId, requestId, input } = event;
        const reply: Extract<MobileServerEvent, { type: "room.checked" }> = {
          type: "room.checked",
          roomId,
          requestId,
          sessionId,
          writer: "unknown",
          ...(input && { clientMessageId: input.clientMessageId, delivery: "unknown" }),
        };
        const target = () => {
          assertTarget?.();
          const room = rooms.manager.getRoom(roomId);
          if (!room || (sessionId && room.claudeSessionId !== sessionId)) throw Error("会话已变化");
          return room;
        };
        let delivered = false;
        if (input) {
          try {
            target();
            delivered =
              (await roomInputEvidence(
                rooms.manager,
                roomId,
                roomInputReceipt(input, input.clientMessageId, deviceId),
                false,
              )) === "delivered";
          } catch {
            /* Missing, reserved, changed or unreadable is not proof of rejection. */
          }
        }
        await authorize();
        try {
          const room = target();
          if (delivered) reply.delivery = "accepted";
          if (
            rooms.manager.isExecutionBusy(roomId) ||
            rooms.approvals.pendingRequests(roomId).length
          )
            reply.writer = "busy";
          else {
            rooms.checkWriter(room);
            reply.writer = "clear";
          }
        } catch (error) {
          if (error instanceof RoomWriterOccupiedError) {
            reply.writer = "occupied";
            reply.diagnostic = error.message;
          }
        }
        remote.sendToViewer(viewerId, reply);
        return;
      }
      if (event.type === "room.send") {
        const room = rooms.manager.getRoom(event.roomId);
        if (
          room?.linkedSessionMode === "observe-only" ||
          (event.expectedSessionId && event.expectedSessionId !== room?.claudeSessionId)
        ) {
          remote.sendToViewer(viewerId, {
            type: "room.error",
            roomId: event.roomId,
            clientMessageId: event.clientMessageId,
            delivery: "rejected",
            message: "房间只读或目标会话已改变。请返回原会话核对。",
          });
          return;
        }
      }
      if (event.type === "composer.read" || event.type === "composer.setMode")
        return composer({ ...event, viewerId, deviceId }, authorize, current);
      if (
        event.type === "room.open" ||
        event.type === "room.create" ||
        event.type === "room.close" ||
        event.type === "ccRoom.openSession" ||
        event.type === "ccRoom.unsubscribeTranscript"
      )
        proposals.revoke(viewerId);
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
            assertCurrent: () => {
              current();
              if (event.type !== "ccRoom.takeOver") return;
              assertTarget?.();
              const room = rooms.manager.getRoom(event.roomId);
              if (
                !room ||
                room.linkedSessionMode !== "observe-only" ||
                rooms.manager.isOpen(room.id) ||
                rooms.manager.isExecutionBusy(room.id) ||
                rooms.approvals.pendingRequests(room.id).length ||
                queue.hasPendingTurns({ kind: "room", roomId: room.id })
              )
                throw Error("房间状态已改变或仍在使用中，请重新检查。");
              rooms.checkWriter(room);
            },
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
      proposals.revoke(viewer);
      viewers.delete(viewer);
      queue.releaseViewer(viewer);
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
      rooms.transcripts.unsubscribeSubscriber(mobileTranscriptSubscriberId(viewer));
    },
    cancel(viewer: string) {
      proposals.revoke(viewer);
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
    },
    close() {
      lifetime.abort();
      queue.dispose();
      viewers.clear();
    },
  };
}
