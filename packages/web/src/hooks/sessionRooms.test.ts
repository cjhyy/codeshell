import { expect, test } from "bun:test";
import { createSessionRooms } from "./roomQueueControl.js";

test("room vocabulary is per connection, never retried on failure or confused with a read", () => {
  const legacy = createSessionRooms();
  const current = createSessionRooms();
  legacy.connect(false);
  current.connect(true);
  const frames: unknown[] = [];
  const write = (frame: unknown) => {
    frames.push(frame);
    return false;
  };
  const command = {
    type: "session-v2/rooms/cli/inspectApproval" as const,
    roomId: "r",
    requestId: "approval",
    readId: "read",
  };
  expect(current.send(command, write)).toBe(false);
  expect(legacy.send(command, write)).toBe(false);
  expect(frames).toEqual([command, { ...command, type: "ccRoom.inspectApproval" }]);
  const old = { type: "ccRoom.approvalResolved", roomId: "r", requestId: "approval" };
  const modern = { ...old, type: "session-v2/rooms/cli/approvalResolved" };
  expect(legacy.receive(old)).toEqual(modern);
  expect(legacy.receive(modern)).toBeUndefined();
  expect(current.receive(modern)).toEqual(modern);
  expect(current.receive(old)).toBeUndefined();
  expect(legacy.receive({ type: "room.cli/inspectApproval" })).toBeUndefined();
  expect(current.receive({ type: "session-v2/rooms/notAnOperation" })).toBeUndefined();
  current.connect(false);
  expect(current.receive(old)).toEqual(modern);
  expect(current.receive(modern)).toBeUndefined();
  expect(frames).toHaveLength(2);
});
