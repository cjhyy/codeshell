import type { AuthenticatedRoomPhoneEvent } from "./phone-contracts.js";
export function isRoomPhoneEvent(event: AuthenticatedRoomPhoneEvent) {
  return (
    event.type.startsWith("ccRoom.") ||
    event.type.startsWith("room.") ||
    (event.type.startsWith("queue.") && "target" in event && event.target?.kind === "room")
  );
}
