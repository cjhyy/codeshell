import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import { handleRoomEvent } from "../../host/rooms/phone-events.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test("room.create echoes its requestId on room.opened and on a refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), "room-create-echo-"));
  roots.push(root);
  let running = false;
  const manager = new RoomManager({
    rootDir: root,
    createAgent: () => ({
      start: () => void (running = true),
      send: () => true,
      isRunning: () => running,
      stop: () => void (running = false),
    }),
  });
  const viewers: unknown[][] = [];
  const broadcast: unknown[] = [];
  const ctx = {
    roomManager: manager,
    roomToPublic: (room: { id: string }) => ({ id: room.id }),
    remote: {
      sendToViewer: (...args: unknown[]) => viewers.push(args),
      sendToDevice: () => undefined,
      broadcast: (event: unknown) => broadcast.push(event),
    },
  } as any;
  const base = { cwd: "/fixture", kind: "codex", deviceId: "phone", viewerId: "tab" } as const;
  await handleRoomEvent(ctx, { ...base, type: "session-v2/rooms/create", requestId: "create-1" });
  const [created] = manager.listRooms();
  expect(created).toMatchObject({ cwd: "/fixture", kind: "codex", permissionMode: "default" });
  expect(broadcast.at(-1)).toEqual({
    type: "session-v2/rooms/opened",
    roomId: created!.id,
    status: "running",
    permissionMode: created!.permissionMode,
    requestId: "create-1",
  });
  // A legacy request without a correlation id still gets an uncorrelated reply.
  await handleRoomEvent(ctx, { ...base, type: "session-v2/rooms/create" });
  expect(broadcast.at(-1)).not.toHaveProperty("requestId");
  // Without the Host mode authority a bypass create is refused on the same id.
  await handleRoomEvent(ctx, {
    ...base,
    type: "session-v2/rooms/create",
    permissionMode: "bypassPermissions",
    requestId: "create-2",
  });
  expect(viewers.at(-1)).toMatchObject(["tab", { type: "session-v2/rooms/error", requestId: "create-2" }]);
  expect(manager.listRooms()).toHaveLength(2);
});
