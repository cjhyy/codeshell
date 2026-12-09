import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager } from "../../../../server/src/mobile-remote/room-manager.js";
import { handleRoomEvent } from "./handle-room-event.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test("room pages and failures reply only to the requesting viewer even on a shared device", async () => {
  const root = mkdtempSync(join(tmpdir(), "room-page-viewer-"));
  roots.push(root);
  const manager = new RoomManager({
    rootDir: root,
    createAgent: () => {
      throw new Error("unused");
    },
    onMessage() {},
  });
  const room = manager.createRoom({ cwd: "/fixture" });
  const viewers: unknown[][] = [];
  const devices: unknown[][] = [];
  const broadcast: unknown[] = [];
  const ctx = {
    roomManager: manager,
    remote: {
      sendToViewer: (...args: unknown[]) => viewers.push(args),
      sendToDevice: (...args: unknown[]) => devices.push(args),
      broadcast: (event: unknown) => broadcast.push(event),
    },
  } as any;
  await handleRoomEvent(ctx, {
    type: "room.history",
    roomId: room.id,
    page: true,
    sinceSeq: 0,
    requestId: "same-local-counter",
    deviceId: "shared-device",
    viewerId: "first",
  });
  await handleRoomEvent(ctx, {
    type: "room.history",
    roomId: room.id,
    page: true,
    sinceSeq: 1,
    requestId: "same-local-counter",
    deviceId: "shared-device",
    viewerId: "second",
  });
  expect(viewers).toMatchObject([
    [
      "first",
      {
        type: "room.history.ok",
        roomId: room.id,
        messages: [{ seq: 1 }],
        page: { complete: true, throughSeq: 1 },
      },
    ],
    [
      "second",
      {
        type: "room.history.ok",
        roomId: room.id,
        messages: [],
        page: { complete: true, throughSeq: 1 },
      },
    ],
  ]);
  await handleRoomEvent(ctx, {
    type: "room.history",
    roomId: room.id,
    page: true,
    cursor: "invalid",
    requestId: "same-local-counter",
    deviceId: "shared-device",
    viewerId: "first",
  });
  expect(viewers[2]).toMatchObject([
    "first",
    { type: "room.error", roomId: room.id, requestId: "same-local-counter" },
  ]);
  expect(devices).toEqual([]);
  expect(broadcast).toEqual([]);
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
    onMessage() {},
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
  await handleRoomEvent(ctx, { ...base, type: "room.create", requestId: "create-1" });
  const [created] = manager.listRooms();
  expect(created).toMatchObject({ cwd: "/fixture", kind: "codex", permissionMode: "default" });
  expect(broadcast.at(-1)).toEqual({
    type: "room.opened",
    roomId: created!.id,
    status: "running",
    permissionMode: created!.permissionMode,
    requestId: "create-1",
  });
  // A legacy request without a correlation id still gets an uncorrelated reply.
  await handleRoomEvent(ctx, { ...base, type: "room.create" });
  expect(broadcast.at(-1)).not.toHaveProperty("requestId");
  // Without the Host mode authority a bypass create is refused on the same id.
  await handleRoomEvent(ctx, {
    ...base,
    type: "room.create",
    permissionMode: "bypassPermissions",
    requestId: "create-2",
  });
  expect(viewers.at(-1)).toMatchObject(["tab", { type: "room.error", requestId: "create-2" }]);
  expect(manager.listRooms()).toHaveLength(2);
});
