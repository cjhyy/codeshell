import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import type { AuthenticatedRoomPhoneEvent } from "./phone-contracts.js";

type ItemDetailEvent = Extract<AuthenticatedRoomPhoneEvent, { type: "room.itemDetail" }>;

/**
 * Answer one `room.itemDetail` read. Authorization is checked again after the
 * read and before the reply, so a body read while the device was being revoked
 * or the room removed is not sent. Reading never starts or resumes the room.
 */
export async function replyRoomItemDetail(
  rooms: Pick<RoomManager, "getRoom" | "readItemDetail">,
  event: ItemDetailEvent,
  authorize: (() => Promise<void>) | undefined,
  reply: (event: MobileServerEvent) => void,
): Promise<void> {
  if (!authorize) throw new Error("条目详情需要已授权的设备。");
  await authorize();
  const room = rooms.getRoom(event.roomId);
  if (!room) throw new Error("房间不存在");
  const chunk = await rooms.readItemDetail(event.roomId, {
    detailId: event.detailId,
    toolId: event.toolId,
    part: event.part,
    offset: event.offset,
  });
  await authorize();
  const current = rooms.getRoom(event.roomId);
  if (!current) throw new Error("房间不存在");
  if (current.cwd !== room.cwd || current.kind !== room.kind) throw new Error("房间已变更");
  reply({ type: "room.itemDetail.ok", roomId: event.roomId, requestId: event.requestId, ...chunk });
}
