import { randomUUID } from "node:crypto";
import { roomInputReceipt, submitRoomInputOnce } from "./room-input-receipts.js";
import { markAttachmentsSent } from "@cjhyy/code-shell-server/storage";
import {
  ROOM_INPUT_ACCEPTED,
  materializeMobileAttachments,
  type MobileServerEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import { dlog } from "../desktop-logger.js";
import type { AuthenticatedMobileClientEvent, OrchestratorCtx } from "./handle-client-event.js";

export type MobileRoomContext = Pick<
  OrchestratorCtx,
  | "roomManager"
  | "roomModes"
  | "approvalBridge"
  | "roomHistory"
  | "roomToPublic"
  | "sendProjectList"
  | "settleMobileUploadClaims"
  | "beforePhysicalSubmit"
> & {
  roomManager: NonNullable<OrchestratorCtx["roomManager"]>;
  remote: Pick<
    OrchestratorCtx["remote"],
    "sendToViewer" | "sendToDevice" | "broadcast" | "hasAuthenticatedViewer"
  >;
  uploads: Parameters<typeof materializeMobileAttachments>[0]["uploads"];
  authorizeSubmit?: () => Promise<void>;
  recheckCreate?(cwd: string): Promise<void>;
};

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
  event: AuthenticatedMobileClientEvent,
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
          const materialized = await materializeMobileAttachments({
            deviceId: event.deviceId ?? "",
            cwd: room.cwd,
            sessionId: room.id,
            attachments: event.attachments,
            uploads: ctx.uploads,
          });
          let ok: boolean;
          try {
            // A queued turn's final authority/Stop check, synchronously before the
            // room may (re)start its CLI and receive the input. An input the
            // durable receipts already hold returned above without reaching here.
            await ctx.authorizeSubmit?.();
            ctx.beforePhysicalSubmit?.();
            ok = ctx.roomManager.send(event.roomId, text, materialized.metas, receipt);
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code === ROOM_INPUT_ACCEPTED) {
              // The CLI holds this input (and its staged images); only recording
              // failed. Never report it as rejected: a retry would run it twice.
              await markAttachmentsSent(room.cwd, room.id, materialized.metas).catch(
                () => undefined,
              );
              await ctx.settleMobileUploadClaims(
                event.deviceId ?? "",
                materialized.claims,
                "finalize",
              );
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
          await ctx.settleMobileUploadClaims(event.deviceId ?? "", materialized.claims, "finalize");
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
          message: "房间未就绪或已关闭",
        });
        return;
      }
      reply({ type: "room.accepted", roomId: event.roomId, clientMessageId });
      return;
    }
  } catch (err) {
    reply({
      type: "room.error",
      ...("roomId" in event ? { roomId: event.roomId } : {}),
      ...((event.type === "room.history" || event.type === "room.create") && event.requestId
        ? { requestId: event.requestId }
        : {}),
      message: err instanceof Error ? err.message : String(err),
      ...("clientMessageId" in event && typeof event.clientMessageId === "string"
        ? { clientMessageId: event.clientMessageId }
        : {}),
    });
  }
}
