import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import type { ReadCcRoom } from "../../shared/cc-room-reads.js";
import type { RoomModeAuthority } from "../../main/cc-room/room-mode-authority.js";
import type { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import type { AuthenticatedRoomPhoneEvent, RoomPhoneTransport } from "./phone-contracts.js";
import { mobileRoomModeRequesterKey } from "../../main/cc-room/room-mode-authority.js";
import { takeOverLinkedSessionAtHost } from "../../main/cc-room/linked-session-ipc.js";

export interface MobileCcRoomContext {
  roomManager: RoomManager;
  roomModes?: RoomModeAuthority;
  approvalBridge: Pick<ApprovalBridge, "respond" | "pendingRequests">;
  opened?(id: string, status: string): Promise<void>;
  readCcRoom: ReadCcRoom;
  requireLinkedSessionPath?(cwd: unknown): Promise<string>;
  broadcastRoomState?(roomId: string): void;
  assertCurrent?(): void;
  remote: RoomPhoneTransport;
}

/**
 * CC Room (external `claude` CLI sessions) for mobile — mirrors the desktop
 * ccRoom:* IPC handlers, reusing the SAME core discovery + roomManager
 * backend. Discovery replies (probe/listSessions) go per-device;
 * open and approval-response feed the shared roomManager / approvalBridge
 * (the room is dual-ended, like desktop). listSessions echoes the cwd so a
 * phone that has since switched projects can discard a stale reply.
 */
export async function handleCcRoomEvent(
  ctx: MobileCcRoomContext,
  event: AuthenticatedRoomPhoneEvent,
): Promise<void> {
  const deviceId = event.deviceId;
  const reply = (e: MobileServerEvent): void => {
    if (event.viewerId) ctx.remote.sendToViewer(event.viewerId, e);
    else if (deviceId) ctx.remote.sendToDevice(deviceId, e);
    else ctx.remote.broadcast(e);
  };
  // Approval prompts are pushed once. A viewer that was viewing another
  // conversation or offline at that moment rebuilds the cards it missed
  // whenever it (re)opens the room; the CLI is still waiting for them.
  const replayPendingApprovals = (roomId: string): void => {
    for (const req of ctx.approvalBridge.pendingRequests(roomId)) {
      reply({ type: "session-v2/rooms/cli/approvalRequest", roomId, req });
    }
  };
  try {
    if (event.type === "session-v2/rooms/cli/inspectApproval") {
      if (
        !event.viewerId ||
        !deviceId ||
        !ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId)
      )
        return;
      const req = ctx.roomManager.isOpen(event.roomId)
        ? ctx.approvalBridge
            .pendingRequests(event.roomId)
            .find((r) => r.requestId === event.requestId && r.purpose !== "room-permission-mode")
        : undefined;
      reply({
        type: "session-v2/rooms/cli/inspectedApproval",
        roomId: event.roomId,
        requestId: event.requestId,
        readId: event.readId,
        ...(req ? { req } : {}),
      });
      return;
    }
    if (event.type === "session-v2/rooms/cli/probe") {
      const kind = event.kind ?? "claude-code";
      const a = await ctx.readCcRoom("ccRoom/probe", { kind, force: event.force });
      reply({
        type: "session-v2/rooms/cli/probe/ok",
        available: a.available,
        command: a.command,
        version: a.version,
        reason: a.reason,
        kind,
      });
      return;
    }
    if (event.type === "session-v2/rooms/cli/listSessions") {
      const kind = event.kind ?? "claude-code";
      const result = await ctx.readCcRoom("ccRoom/sessions", {
        kind,
        cwd: event.cwd,
        all: event.all,
      });
      reply({
        type: "session-v2/rooms/cli/listSessions/ok",
        cwd: event.cwd,
        ...result,
        kind,
        all: Boolean(event.all),
      });
      return;
    }
    if (event.type === "session-v2/rooms/cli/openSession") {
      const requestId = event.requestId;
      try {
        if (!ctx.roomModes) throw new Error("Host 权限模式授权不可用，无法打开 CLI 会话。");
        const viewerId = event.viewerId;
        const result = await ctx.roomModes.openSession({
          sessionId: event.sessionId,
          ...(event.roomId ? { roomId: event.roomId } : {}),
          ...(event.modelKey !== undefined ? { modelKey: event.modelKey } : {}),
          cwd: event.cwd,
          kind: event.kind ?? "claude-code",
          ...(event.mode ? { mode: event.mode } : {}),
          ...(event.view ? { view: true } : {}),
          requester: {
            key: mobileRoomModeRequesterKey(viewerId ?? `device:${deviceId ?? ""}`),
            channel: "mobile",
            ...(requestId ? { openRequestId: requestId } : {}),
            assertCurrent: () => {
              if (!viewerId || !deviceId || !ctx.remote.hasAuthenticatedViewer(viewerId, deviceId))
                throw new Error("requester disconnected");
            },
          },
        });
        await ctx.opened?.(result.roomId, result.status);
        reply({
          type: "session-v2/rooms/cli/opened",
          roomId: result.roomId,
          sessionId: event.sessionId,
          status: result.status,
          // The mode the process actually runs in, never just the request.
          permissionMode: result.mode,
          modelKey: result.modelKey ?? null,
          changed: result.changed,
          ...(requestId ? { requestId } : {}),
        });
        // Other phones and Desktop windows must not keep showing the old mode.
        if (result.changed) ctx.broadcastRoomState?.(result.roomId);
        replayPendingApprovals(result.roomId);
      } catch (error) {
        reply({
          type: "session-v2/rooms/error",
          message: error instanceof Error ? error.message : String(error),
          ...(requestId ? { requestId } : {}),
        });
      }
      return;
    }
    if (event.type === "session-v2/rooms/cli/takeOver") {
      // Desktop's take-over, through the same Host function and refusals.
      try {
        const requirePath = ctx.requireLinkedSessionPath;
        if (!requirePath) throw new Error("此电脑不支持从远程接管 CLI 会话，请更新桌面端。");
        const result = await takeOverLinkedSessionAtHost(
          {
            roomManager: ctx.roomManager,
            requirePath,
            assertCurrent: ctx.assertCurrent,
            broadcastRoomState: ctx.broadcastRoomState,
          },
          event.roomId,
          event.sessionId,
          event.cwd,
          event.kind,
        );
        reply({
          type: "session-v2/rooms/cli/opened",
          roomId: result.roomId,
          sessionId: event.sessionId,
          status: result.status,
          permissionMode: result.mode,
          modelKey: ctx.roomManager.getRoom(result.roomId)?.modelKey ?? null,
          changed: true,
          requestId: event.requestId,
        });
        replayPendingApprovals(result.roomId);
      } catch (error) {
        reply({
          type: "session-v2/rooms/error",
          roomId: event.roomId,
          requestId: event.requestId,
          message: `无法接管：${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return;
    }
    if (event.type === "session-v2/rooms/cli/respondApproval") {
      ctx.assertCurrent?.();
      if (!ctx.approvalBridge.respond(event.roomId, event.requestId, event.decision, "mobile")) {
        throw new Error("审批已过期或已处理。");
      }
      return;
    }
  } catch (err) {
    // Carry what identifies the failed operation so the viewer can attach the
    // failure to its card (e.g. re-enable an approval it already hid).
    reply({
      type: "session-v2/rooms/error",
      message: err instanceof Error ? err.message : String(err),
      ...("roomId" in event && event.roomId ? { roomId: event.roomId } : {}),
      ...(event.type === "session-v2/rooms/cli/respondApproval" ? { approvalRequestId: event.requestId } : {}),
    });
  }
}
