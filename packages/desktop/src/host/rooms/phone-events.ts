import { randomUUID } from "node:crypto";
import type { MobileServerEvent, RoomPublic } from "@cjhyy/code-shell-core";
import type { RoomManager, RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import type { RoomHistoryAccess } from "../../shared/room-history.js";
import type { RoomModeAuthority } from "../../main/cc-room/room-mode-authority.js";
import type { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import { markAttachmentsSent } from "@cjhyy/code-shell-server/storage";
import {
  ROOM_INPUT_ACCEPTED,
  RoomStateChangedError,
  RoomWriterOccupiedError,
  roomInputReceipt,
  submitRoomInputOnce,
} from "@cjhyy/code-shell-host/external-rooms";
import {
  materializeMobileAttachments,
  type ClaimedMobileUpload,
} from "@cjhyy/code-shell-server/mobile-remote";
import { dlog } from "../../main/desktop-logger.js";
import type { AuthenticatedRoomPhoneEvent, RoomPhoneTransport } from "./phone-contracts.js";
import { replyRoomItemDetail } from "./phone-item-detail.js";

export interface MobileRoomContext {
  opened?(id:string,status:string):Promise<void>;
  roomManager: RoomManager;
  roomModes?: RoomModeAuthority;
  roomHistory?: RoomHistoryAccess;
  approvalBridge?: Pick<ApprovalBridge, "pendingToolIdsByRoom">;
  roomToPublic(room: RoomMeta): RoomPublic;
  sendProjectList(deviceId?: string): Promise<void>;
  settleMobileUploadClaims(
    deviceId: string,
    claims: ClaimedMobileUpload[],
    action: "release" | "finalize",
  ): Promise<void>;
  beforePhysicalSubmit?(): void;
  assertInputTarget?(): void;
  checkWriter?(room: RoomMeta): void;
  detachedQueueSubmission?: boolean;
  remote: RoomPhoneTransport;
  uploads: Parameters<typeof materializeMobileAttachments>[0]["uploads"];
  authorizeSubmit?(): Promise<void>;
  recheckCreate?(cwd: string): Promise<void>;
}

/**
 * Handle a room.* mobile event. Rooms are resident stream-json Claude Code
 * sessions; they do not go through the chat worker bridge. A room's
 * permission mode is decided by the Host RoomModeAuthority: an explicit
 * bypassPermissions outside the Host-managed allowlist is refused with a
 * reason (it needs the high-risk approval of the CLI session open flow),
 * never silently turned into "default". Starting a stored bypass room also
 * needs a live Host grant (RoomManager authorizeStart).
 */
export async function handleRoomEvent(
  ctx: MobileRoomContext,
  event: AuthenticatedRoomPhoneEvent,
): Promise<void> {
  const reply = (serverEvent: MobileServerEvent): void => {
    if (event.viewerId) ctx.remote.sendToViewer(event.viewerId, serverEvent);
    else if (event.deviceId) ctx.remote.sendToDevice(event.deviceId, serverEvent);
    else ctx.remote.broadcast(serverEvent);
  };
  try {
    if (event.type === "room.list") {
      const rooms = ctx.roomManager.listRooms().map((room) => ctx.roomToPublic(room));
      if (
        event.includePendingApprovals &&
        ctx.approvalBridge &&
        (event.viewerId || event.deviceId)
      ) {
        const pending = ctx.approvalBridge.pendingToolIdsByRoom();
        reply({
          type: "room.list.ok",
          rooms: rooms.map((room) => ({
            ...room,
            pendingApprovalIds: room.open ? (pending.get(room.id) ?? []) : [],
          })),
        });
      } else {
        ctx.remote.broadcast({ type: "room.list.ok", rooms });
      }
      return;
    }
    if (event.type === "room.projects") {
      await ctx.sendProjectList(event.deviceId);
      return;
    }
    if (event.type === "room.create") {
      const kind = event.kind ?? "claude-code";
      if (!ctx.roomModes) {
        if (event.permissionMode === "bypassPermissions")
          throw new Error("Host 权限模式授权不可用，不能创建全放行房间。");
      }
      const decided = ctx.roomModes
        ? await ctx.roomModes.resolveCreateMode(kind, event.cwd, event.permissionMode)
        : { mode: event.permissionMode ?? "default", trustedBypass: false };
      await ctx.authorizeSubmit?.();
      if (ctx.recheckCreate) {
        await ctx.recheckCreate(event.cwd);
        if (decided.trustedBypass && !(await ctx.roomModes?.isTrusted(kind, event.cwd)))
          throw Error("房间所在目录的信任状态已变更。");
      }
      ctx.beforePhysicalSubmit?.();
      const room = ctx.roomManager.createRoom({
        name: event.name,
        cwd: event.cwd,
        kind,
        permissionMode: decided.mode,
      });
      if (decided.trustedBypass) ctx.roomModes?.grantTrusted(room.id, room.cwd, room.kind);
      const opened = ctx.roomManager.open(room.id);
      await ctx.opened?.(room.id,opened.status);
      ctx.remote.broadcast({
        type: "room.list.ok",
        rooms: ctx.roomManager.listRooms().map((r) => ctx.roomToPublic(r)),
      });
      ctx.remote.broadcast({
        type: "room.opened",
        roomId: room.id,
        status: opened.status,
        permissionMode: decided.mode,
        ...(event.requestId ? { requestId: event.requestId } : {}),
      });
      return;
    }
    if (event.type === "room.open") {
      const res = ctx.roomManager.open(event.roomId);
      await ctx.opened?.(event.roomId,res.status);
      ctx.remote.broadcast({
        type: "room.opened",
        roomId: event.roomId,
        status: res.status,
      });
      return;
    }
    if (event.type === "room.close") {
      // RoomManager reports the end through onRoomEnded, which broadcasts
      // room.closed for this and every other close/exit path.
      ctx.roomManager.close(event.roomId);
      return;
    }
    if (event.type === "room.itemDetail") {
      await replyRoomItemDetail(ctx.roomManager, event, ctx.authorizeSubmit, reply);
      return;
    }
    if (event.type === "room.history" && event.page) {
      const { messages, ...page } = await (ctx.roomHistory ?? ctx.roomManager).getHistoryPage(
        event.roomId,
        {
          sinceSeq: event.sinceSeq,
          cursor: event.cursor,
          limit: event.limit,
        },
      );
      reply({
        type: "room.history.ok",
        roomId: event.roomId,
        messages,
        latestSeq: page.throughSeq,
        page,
        requestId: event.requestId,
      });
      return;
    }
    if (event.type === "room.history") {
      const messages = await (ctx.roomHistory ?? ctx.roomManager).getMessages(
        event.roomId,
        event.sinceSeq ?? 0,
      );
      if (
        event.viewerId &&
        event.deviceId &&
        !ctx.remote.hasAuthenticatedViewer(event.viewerId, event.deviceId)
      )
        return;
      const latestSeq = messages.length
        ? messages[messages.length - 1]!.seq
        : (event.sinceSeq ?? 0);
      ctx.remote.broadcast({
        type: "room.history.ok",
        roomId: event.roomId,
        messages,
        latestSeq,
      });
      return;
    }
    if (event.type === "room.send") {
      const clientMessageId =
        event.clientMessageId?.trim() ||
        `room:${event.roomId}:${Date.now().toString(36)}:${randomUUID().slice(0, 8)}`;
      if (clientMessageId.length > 200) {
        reply({
          type: "room.error",
          roomId: event.roomId,
          clientMessageId,
          message: "clientMessageId is too long",
        });
        return;
      }
      const room = ctx.roomManager.getRoom(event.roomId);
      if (!room) {
        reply({
          type: "room.error",
          roomId: event.roomId,
          clientMessageId,
          message: "房间不存在",
        });
        return;
      }
      const text = typeof event.text === "string" ? event.text.trim() : "";
      const receipt = roomInputReceipt(event, clientMessageId, event.deviceId ?? "legacy");
      let accepted: boolean;
      try {
        accepted = await submitRoomInputOnce(ctx.roomManager, room.id, receipt, async () => {
          ctx.assertInputTarget?.();
          if (room.kind === "codex") {
            ctx.roomManager.assertInputOwnership(room.id);
            ctx.checkWriter?.(room);
          }
          const materialized = await materializeMobileAttachments({
            deviceId: event.deviceId ?? "",
            cwd: room.cwd,
            sessionId: room.id,
            attachments: event.attachments,
            uploads: ctx.uploads,
          });
          const assertCurrent = () => {
            ctx.beforePhysicalSubmit?.();
            if (room.kind === "codex" && !ctx.assertInputTarget) {
              const current = ctx.roomManager.getRoom(room.id);
              if (
                !current ||
                current.kind !== room.kind ||
                current.cwd !== room.cwd ||
                current.claudeSessionId !== room.claudeSessionId ||
                current.modelKey !== room.modelKey ||
                current.permissionMode !== room.permissionMode ||
                current.linkedSessionMode !== room.linkedSessionMode
              )
                throw new RoomStateChangedError("CLI 会话或权限已经变化。请确认原目标后重新发送。");
            }
          };
          let ok: boolean;
          try {
            // Preserve the synchronous driver's check and let a shared runtime
            // repeat it after opening the connection, immediately before input.
            await ctx.authorizeSubmit?.();
            ok = await ctx.roomManager.sendTurn(event.roomId, text, materialized.metas, receipt, {
              authorize: async () => {
                await ctx.authorizeSubmit?.();
              },
              assertCurrent,
            });
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code === ROOM_INPUT_ACCEPTED) {
              // The CLI holds this input (and its staged images); only recording
              // failed. Never report it as rejected: a retry would run it twice.
              await markAttachmentsSent(room.cwd, room.id, materialized.metas).catch(
                () => undefined,
              );
              await ctx
                .settleMobileUploadClaims(event.deviceId ?? "", materialized.claims, "finalize")
                .catch(() => undefined);
            } else
              await ctx.settleMobileUploadClaims(
                event.deviceId ?? "",
                materialized.claims,
                "release",
              );
            throw error;
          }
          if (!ok) {
            await ctx.settleMobileUploadClaims(
              event.deviceId ?? "",
              materialized.claims,
              "release",
            );
            return false;
          }
          await markAttachmentsSent(room.cwd, room.id, materialized.metas).catch((error) =>
            dlog("main", "mobile.room_attachment.mark_sent_failed", {
              error: String(error),
              roomId: room.id,
            }),
          );
          // A lost spool acknowledgement cannot turn an accepted input into a refusal.
          await ctx
            .settleMobileUploadClaims(event.deviceId ?? "", materialized.claims, "finalize")
            .catch(() => undefined);
          return true;
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== ROOM_INPUT_ACCEPTED) throw error;
        reply({
          type: "room.error",
          roomId: event.roomId,
          clientMessageId,
          message: error instanceof Error ? error.message : String(error),
          uncertain: true,
        });
        return;
      }
      if (!accepted) {
        reply({
          type: "room.error",
          roomId: event.roomId,
          clientMessageId,
          message: "房间未接收这条消息。请检查房间状态后手动重试。",
        });
        return;
      }
      reply({ type: "room.accepted", roomId: event.roomId, clientMessageId });
      return;
    }
  } catch (err) {
    // The queue owns the draft and displays its failure. A transient/legacy
    // send still needs its correlated rejection to keep the caller's draft.
    if (ctx.detachedQueueSubmission && err instanceof RoomWriterOccupiedError) throw err;
    if (event.type === "room.send" && err instanceof Error) {
      // The app-server wraps a thread/resume RPC refusal. Only expose its bounded diagnostic.
      const conflict =
        /thread-store conflict: thread [a-zA-Z0-9_-]{1,128} already has an active writer/i.exec(
          err.message + "\n" + (err.cause instanceof Error ? err.cause.message : ""),
        );
      if (err instanceof RoomWriterOccupiedError || conflict) {
        reply({
          type: "room.error",
          roomId: event.roomId,
          sessionId: event.expectedSessionId,
          clientMessageId: event.clientMessageId,
          reason: "writer_occupied",
          delivery: "rejected",
          diagnostic: conflict?.[0] ?? err.message,
          message: "这条消息未发送。会话正在使用中，请在原窗口继续或等待释放后重新检查。",
        });
        return;
      }
    }
    reply({
      type: "room.error",
      ...("roomId" in event ? { roomId: event.roomId } : {}),
      ...((event.type === "room.history" ||
        event.type === "room.create" ||
        event.type === "room.itemDetail") &&
      event.requestId
        ? { requestId: event.requestId }
        : {}),
      message: err instanceof Error ? err.message : String(err),
      ...("clientMessageId" in event && typeof event.clientMessageId === "string"
        ? { clientMessageId: event.clientMessageId }
        : {}),
    });
  }
}
