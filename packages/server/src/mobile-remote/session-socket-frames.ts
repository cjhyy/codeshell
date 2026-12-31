import { sessionRoomWire } from "@cjhyy/code-shell-core/session-v2";
import { parseMobileClientEvent } from "./mobile-client-event-validator.js";

export function parseSocketCommand(input: unknown, modernRooms = false) {
  return parseMobileClientEvent(sessionRoomWire.decode(input, modernRooms));
}

/** Select the socket's event dialect before measuring its outbound backlog.
 * Raw worker frames and room notifications may share a broadcast. */
export function workerFrameForSocket(
  payload: string,
  version3: boolean,
  modernRooms = false,
): string | undefined {
  const stream = version3 && payload.includes("agent/streamEvent");
  const room = !modernRooms && payload.includes('"session-v2/rooms/');
  // A worker's JSON-RPC response belongs to the desktop request that issued it.
  // The phone only consumes worker notifications/requests and typed mobile events.
  const reply =
    payload.includes('"id"') && (payload.includes('"result"') || payload.includes('"error"'));
  if (!stream && !room && !reply) return payload;
  try {
    const frame = JSON.parse(payload);
    if (
      reply &&
      frame?.id !== undefined &&
      frame.method === undefined &&
      frame.type === undefined &&
      ("result" in frame || "error" in frame)
    )
      return;
    if (stream && frame?.method === "agent/streamEvent" && frame.id === undefined) return;
    if (room && typeof frame?.type === "string" && frame.type.startsWith("session-v2/rooms/"))
      return JSON.stringify(sessionRoomWire.encode(frame, false));
  } catch {
    // Never deliver an undecodable new room command on an older channel.
    if (room) return;
  }
  return payload;
}
