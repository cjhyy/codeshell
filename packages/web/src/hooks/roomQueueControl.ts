import { sessionRoomWire } from "@cjhyy/code-shell-core/session-v2";
import { SessionRooms } from "../session/client.js";

export { invokeRoomQueueControl } from "../session/client.js";

export function createSessionRooms() {
  return new SessionRooms(sessionRoomWire);
}
