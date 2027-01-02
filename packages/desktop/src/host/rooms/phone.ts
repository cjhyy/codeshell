import {
  RoomWriterOccupiedError,
  roomInputEvidence,
  roomInputReceipt,
} from "@cjhyy/code-shell-host/external-rooms";
import { type TurnQueueDispatchResult } from "@cjhyy/code-shell-server/mobile-remote";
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
  read: MobileCcRoomContext["readCcRoom"];
}
import { randomUUID } from "node:crypto";
import type {
  RoomMessage,
  RoomQueueAction,
  RoomSendResult,
} from "../../shared/workbench-rooms.js";
import { ComposerProposals, type ComposerRequest } from "../../main/mobile-remote/composer-mode.js";
import { isRoomPhoneEvent } from "./phone-route.js";
type Owned = ReturnType<typeof createOwnedRooms>;
/** The computer's own place in the queue. No paired device can have this id. */
const COMPUTER = "desktop-room";
const NOT_DELIVERED = "这条消息没有送达，可以重新发送。";
const NOT_ACCEPTED = "房间未接收这条消息。请检查房间状态后重试。";
/** What a reply to a window's message means. Queue updates and the like are not answers. */
function sendResult(event: MobileServerEvent): RoomSendResult | undefined {
  if (event.type === "session-v2/rooms/accepted") return { status: "accepted" };
  if (event.type === "chat.queued") return { status: "queued" };
  if (event.type !== "session-v2/rooms/error" && event.type !== "error") return;
  const uncertain = "uncertain" in event && event.uncertain === true;
  return { status: uncertain ? "unknown" : "rejected", message: event.message };
}

export function roomPhoneActions(rooms: Owned, effects: RoomPhoneEffects) {
  const proposals = new ComposerProposals();
  const viewers = new Map<string, string>();
  let devices: string[] = [];
  const lifetime = new AbortController();
  /** One per message a window is sending. */
  const windows = new Map<
    string,
    { key: string; current(): void; answer(result: RoomSendResult | undefined): void }
  >();
  const remote = {
    hasAuthenticatedViewer(viewer: string, device: string) {
      if (lifetime.signal.aborted) return false;
      if (device !== COMPUTER) return viewers.get(viewer) === device;
      try {
        // Until it is answered the message is its window's. An accepted one is this computer's:
        // approvals of its turn outlive a reload.
        windows.get(viewer)?.current();
        return true;
      } catch {
        return false;
      }
    },
    onlineDeviceIds: () => [...devices, COMPUTER],
    sendToDevice: (id: string, event: MobileServerEvent) => {
      if (id !== COMPUTER) effects.send("device", id, event);
      // Open windows read the room again when it changed.
      else if (event.type === "queue.state" && event.target.kind === "room")
        rooms.changed(event.target.roomId);
    },
    sendToViewer: (id: string, event: MobileServerEvent) => {
      const window = windows.get(id);
      if (window) window.answer(sendResult(event));
      else if (!id.startsWith(COMPUTER)) effects.send("viewer", id, event);
    },
    broadcast: (event: MobileServerEvent) => effects.send("broadcast", undefined, event),
  };
  /** Who uses this computer needs no device grant; its window is checked by `current`. */
  const allow = async (device: string, viewer?: string) => {
    if (device !== COMPUTER) await effects.authorize(device, viewer);
  };
  const ctx: MobileRoomContext & MobileCcRoomContext = {
    remote,
    roomManager: rooms.manager,
    recheckCreate: async (cwd) => {
      if ((await requireRendererProjectPath(cwd)) !== cwd) throw Error("Room project changed");
    },
    roomModes: rooms.modes,
    roomToPublic: rooms.publicRoom,
    sendProjectList: effects.projects,
    uploads: effects.uploads,
    checkWriter: rooms.checkWriter,
    settleMobileUploadClaims: effects.settle,
    approvalBridge: rooms.approvals,
    opened: rooms.opened,
    readCcRoom: effects.read,
    requireLinkedSessionPath: requireRendererLinkedSessionPath,
    broadcastRoomState: rooms.changed,
  };
  /** The original path may decline without a reply; a waiting window still gets its answer. */
  async function queued(dispatch: QueuedDispatch): Promise<TurnQueueDispatchResult> {
    const result = await dispatchRoomInput(dispatch);
    if (dispatch.deviceId === COMPUTER && dispatch.event.viewerId)
      windows
        .get(dispatch.event.viewerId)
        ?.answer(
          result.ok
            ? { status: "accepted" }
            : result.requeue
              ? { status: "queued" }
              : { status: result.uncertain ? "unknown" : "rejected", message: result.message },
        );
    return result;
  }
  async function dispatchRoomInput(dispatch: QueuedDispatch): Promise<TurnQueueDispatchResult> {
    const { event, deviceId, roomMode, assertRoomTarget } = dispatch;
    if (event.type !== "session-v2/rooms/send") throw Error("Unsupported queued room command");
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
      await allow(deviceId, dispatch.detached ? undefined : event.viewerId);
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
      if (event.type !== "session-v2/rooms/send" || !assertRoomTarget) return "unknown";
      await allow(entry.deviceId);
      assertRoomTarget();
      const result = await roomInputEvidence(
        rooms.manager,
        event.roomId,
        roomInputReceipt(event, entry.clientMessageId, entry.deviceId),
        terminalSeen,
      );
      await allow(entry.deviceId);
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
    onBoundary: (roomId, reason) => queue.roomTurnEnded(roomId, reason),
    beforeClose: (roomId) => queue.pauseForStop({ kind: "room", roomId }),
  });
  /** A window's message takes its turn behind whatever the phones already sent. */
  const computer = {
    async send(
      { roomId, text, inputId }: RoomMessage,
      current: () => void,
    ): Promise<RoomSendResult> {
      const room = rooms.manager.getRoom(roomId);
      if (!room) return { status: "rejected", message: "房间不存在。" };
      if (room.linkedSessionMode === "observe-only")
        return { status: "rejected", message: "房间处于只读观察状态，请先接管。" };
      // A stopped room with nothing waiting holds no one back: this message continues it.
      const target = { kind: "room" as const, roomId };
      if (queue.queue.snapshot(target).paused === "stopped" && !queue.queue.has(target))
        queue.queue.resume(target);
      const viewerId = `${COMPUTER}:${randomUUID()}`;
      const answered = Promise.withResolvers<RoomSendResult>();
      windows.set(viewerId, {
        key: JSON.stringify([roomId, inputId]),
        current,
        answer: (result) => result && answered.resolve(result),
      });
      try {
        const admitted = await queue.submit(
          {
            type: "session-v2/rooms/send",
            queue: true,
            roomId,
            text,
            clientMessageId: inputId,
            deviceId: COMPUTER,
            viewerId,
          },
          {
            stopped: queue.roomStopped(roomId),
            authorize: async () => current(),
            assertTarget: queue.captureRoomTarget(roomId),
          },
        );
        if (!admitted) return { status: "rejected", message: NOT_ACCEPTED };
        return await answered.promise;
      } finally {
        windows.delete(viewerId);
      }
    },
    async check({ roomId, text, inputId }: RoomMessage): Promise<RoomSendResult> {
      const waiting = queue.queue
        .entries({ kind: "room", roomId })
        .find((entry) => entry.deviceId === COMPUTER && entry.clientMessageId === inputId);
      if (waiting?.status === "queued") return { status: "queued" };
      if (waiting?.status === "draft") {
        // Proven undelivered. The window still holds the text, so nothing needs to stay here.
        queue.queue.cancel(waiting.target, waiting.id);
        return { status: "rejected", message: NOT_DELIVERED };
      }
      if (waiting?.status === "failed")
        return { status: "rejected", message: waiting.message ?? NOT_ACCEPTED };
      const key = JSON.stringify([roomId, inputId]);
      if (waiting || [...windows.values()].some((window) => window.key === key))
        return { status: "unknown" };
      try {
        // Nothing holds it any more. A receipt is reserved before the CLI can see an
        // input, so having none proves that it never got there.
        const receipt = roomInputReceipt({ text }, inputId, COMPUTER);
        const found = await roomInputEvidence(rooms.manager, roomId, receipt, true);
        if (found === "absent") return { status: "rejected", message: NOT_DELIVERED };
        return { status: found === "delivered" ? "accepted" : "unknown" };
      } catch {
        // Reserved or unreadable: no proof either way.
        return { status: "unknown" };
      }
    },
    queue: (roomId: string) => queue.queue.snapshot({ kind: "room", roomId }, COMPUTER),
    control(roomId: string, action: RoomQueueAction) {
      const target = { kind: "room" as const, roomId };
      if (action.kind === "resume") return queue.queue.resume(target);
      if (action.kind === "retry") return queue.queue.retry(target, action.entryId, COMPUTER);
      return queue.queue.cancel(target, action.entryId);
    },
    /** As on a phone, what waits stays and is held until someone continues it. */
    stopTurn(roomId: string) {
      queue.pauseForStop({ kind: "room", roomId });
      return rooms.manager.interruptTurn(roomId);
    },
  };
  return {
    computer,
    async handle(event: AuthenticatedRoomPhoneEvent, signal: AbortSignal) {
      const { deviceId, viewerId } = event;
      if (!deviceId || deviceId === COMPUTER || !viewerId || !isRoomPhoneEvent(event))
        throw Error("Unauthenticated room command");
      const stopped = event.type === "session-v2/rooms/send" ? queue.roomStopped(event.roomId) : undefined;
      const assertTarget =
        event.type === "session-v2/rooms/send" ||
        event.type === "session-v2/rooms/check" ||
        event.type === "session-v2/rooms/cli/takeOver"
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
          event.type === "session-v2/rooms/create" ||
          event.type === "session-v2/rooms/check" ||
          event.type === "session-v2/rooms/cli/openSession" ||
          event.type === "session-v2/rooms/cli/takeOver"
            ? event.requestId
            : undefined;
        if (!requestId || signal.aborted || lifetime.signal.aborted) throw error;
        remote.sendToViewer(viewerId, {
          type: "session-v2/rooms/error",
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
      if (event.type === "session-v2/rooms/check") {
        const { roomId, sessionId, requestId, input } = event;
        const reply: Extract<MobileServerEvent, { type: "session-v2/rooms/checked" }> = {
          type: "session-v2/rooms/checked",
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
      if (event.type === "session-v2/rooms/send") {
        const room = rooms.manager.getRoom(event.roomId);
        if (
          room?.linkedSessionMode === "observe-only" ||
          (event.expectedSessionId && event.expectedSessionId !== room?.claudeSessionId)
        ) {
          remote.sendToViewer(viewerId, {
            type: "session-v2/rooms/error",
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
        event.type === "session-v2/rooms/open" ||
        event.type === "session-v2/rooms/create" ||
        event.type === "session-v2/rooms/close" ||
        event.type === "session-v2/rooms/cli/openSession"
      )
        proposals.revoke(viewerId);
      if (event.type === "session-v2/rooms/open" || event.type === "session-v2/rooms/create")
        rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewerId));
      if (
        queue.control(event) ||
        (await queue.submit(event, stopped && { stopped, authorize, assertTarget }))
      )
        return;
      current();
      queue.before(event);
      if (event.type === "session-v2/rooms/create") {
        const { requestId } = event;
        const cwd = await requireRendererProjectPath(event.cwd).catch((error: unknown) => {
          // Say why on the create's correlation id; a bare throw only reaches
          // the phone as an uncorrelated "Client event failed".
          current();
          remote.sendToViewer(viewerId, {
            type: "session-v2/rooms/error",
            ...(requestId ? { requestId } : {}),
            message: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        });
        if (cwd === undefined) return;
        current();
        event = { ...event, cwd };
      }
      if (event.type.startsWith("session-v2/rooms/cli/")) {
        await handleCcRoomEvent(
          {
            ...ctx,
            assertCurrent: () => {
              current();
              if (event.type !== "session-v2/rooms/cli/takeOver") return;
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
              hasAuthenticatedViewer: (v, d) =>
                !signal.aborted && remote.hasAuthenticatedViewer(v, d),
            },
          },
          event,
        );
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
    left(viewer: string) {
      proposals.revoke(viewer);
      viewers.delete(viewer);
      queue.releaseViewer(viewer);
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
    },
    cancel(viewer: string) {
      proposals.revoke(viewer);
      rooms.modes.cancelRequester(mobileRoomModeRequesterKey(viewer));
    },
    close() {
      lifetime.abort();
      queue.dispose();
      for (const window of windows.values()) window.answer({ status: "unknown" });
      viewers.clear();
    },
  };
}
