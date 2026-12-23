import type { MobileClientEvent, MobileServerEvent } from "./mobile-remote-types.js";

type RoomMethod = Extract<
  (MobileClientEvent | MobileServerEvent)["type"],
  `session-v2/rooms/${string}`
>;
const legacy: Record<RoomMethod, string> = {
  "session-v2/rooms/cli/approvalRequest": "ccRoom.approvalRequest",
  "session-v2/rooms/cli/approvalResolved": "ccRoom.approvalResolved",
  "session-v2/rooms/cli/inspectApproval": "ccRoom.inspectApproval",
  "session-v2/rooms/cli/inspectedApproval": "ccRoom.inspectedApproval",
  "session-v2/rooms/cli/listSessions": "ccRoom.listSessions",
  "session-v2/rooms/cli/listSessions/ok": "ccRoom.listSessions.ok",
  "session-v2/rooms/cli/openSession": "ccRoom.openSession",
  "session-v2/rooms/cli/opened": "ccRoom.opened",
  "session-v2/rooms/cli/probe": "ccRoom.probe",
  "session-v2/rooms/cli/probe/ok": "ccRoom.probe.ok",
  "session-v2/rooms/cli/respondApproval": "ccRoom.respondApproval",
  "session-v2/rooms/cli/takeOver": "ccRoom.takeOver",
  "session-v2/rooms/accepted": "room.accepted",
  "session-v2/rooms/check": "room.check",
  "session-v2/rooms/checked": "room.checked",
  "session-v2/rooms/close": "room.close",
  "session-v2/rooms/closed": "room.closed",
  "session-v2/rooms/create": "room.create",
  "session-v2/rooms/error": "room.error",
  "session-v2/rooms/list": "room.list",
  "session-v2/rooms/list/ok": "room.list.ok",
  "session-v2/rooms/open": "room.open",
  "session-v2/rooms/opened": "room.opened",
  "session-v2/rooms/projects": "room.projects",
  "session-v2/rooms/projects/ok": "room.projects.ok",
  "session-v2/rooms/send": "room.send",
};
const canonical = new Map(Object.entries(legacy).map(([key, name]) => [name, key]));

/** Only the authenticated socket boundary knows the previous device vocabulary.
 * This selects names, never validates a payload or grants access to a room. */
export const sessionRoomWire = {
  encode<T extends { type: string }>(frame: T, modern: boolean): T | { type: string } {
    if (modern || !frame.type.startsWith("session-v2/rooms/")) return frame;
    const type = legacy[frame.type as RoomMethod];
    if (!type) throw Error("Unknown room operation");
    return { ...frame, type };
  },
  decode(frame: unknown, modern: boolean): unknown {
    if (!frame || typeof frame !== "object" || !("type" in frame) || typeof frame.type !== "string")
      return frame;
    const name = frame.type;
    if (name.startsWith("session-v2/rooms/"))
      return modern && Object.hasOwn(legacy, name) ? frame : undefined;
    if (!name.startsWith("ccRoom.") && !name.startsWith("room.")) return frame;
    const type = canonical.get(name);
    return !modern && type ? { ...frame, type } : undefined;
  },
};
