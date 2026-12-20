import { expect, mock, test } from "bun:test";

test("only paired clients receive room messages, desktop still receives room state", async () => {
  mock.module("../cc-room/room-mode-ipc.js", () => ({ confirmOnDesktop: () => {} }));
  const { bindNativeRooms } = await import("./native-rooms.js").finally(() => mock.restore());
  const broadcasts: unknown[] = [];
  const sent: unknown[] = [];
  const room = { id: "r" };
  const message = { type: "room.message", roomId: room.id, msg: { seq: 1 } };
  const host = {
    remote: {
      createRooms({ publish }: { publish(event: unknown): void }) {
        publish(message);
        publish({ type: "room.changed", room });
        return {};
      },
    },
  };
  const window = {
    isDestroyed: () => false,
    webContents: { send: (...args: unknown[]) => sent.push(args) },
  };
  bindNativeRooms(
    host as never,
    { broadcast: (event: unknown) => broadcasts.push(event) } as never,
    {} as never,
    new Set([window as never]),
    () => null,
    async () => {},
  );
  expect(broadcasts).toEqual([message]);
  expect(sent).toEqual([["ccRoom:roomState", room]]);
});
