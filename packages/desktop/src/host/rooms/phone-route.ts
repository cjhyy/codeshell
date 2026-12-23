import type { AuthenticatedRoomPhoneEvent } from "./phone-contracts.js";
export function isRoomPhoneEvent(event: AuthenticatedRoomPhoneEvent) {
  return (
    ((event.type === "composer.read" || event.type === "composer.setMode") &&
      event.target.kind !== "work") ||
    event.type.startsWith("session-v2/rooms/") ||
    (event.type.startsWith("queue.") && "target" in event && event.target?.kind === "room")
  );
}
