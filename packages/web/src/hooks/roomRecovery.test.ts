import { expect, test } from "bun:test";
import { RoomRecovery } from "./roomRecovery.js";

test("room delivery checks never send or settle through a changed device, socket, intent, room or thread", async () => {
  const recovery = new RoomRecovery();
  const auth = { type: "auth.ok", device: { id: "a" }, capabilities: { roomRecovery: 1 } };
  const scope = { roomId: "r", sessionId: "s", input: { text: "one", clientMessageId: "i" } };
  let requestId = "";
  let sent = 0;
  let current = true;
  const read = () =>
    recovery.read(
      scope,
      1,
      (event) => {
        expect(event.type).toBe("session-v2/rooms/check");
        requestId = event.requestId;
        sent++;
        return true;
      },
      () => current,
    );
  const reply = (fields = {}, generation = 1) =>
    recovery.receive(
      {
        type: "session-v2/rooms/checked",
        requestId,
        roomId: "r",
        sessionId: "s",
        writer: "busy",
        delivery: "accepted",
        clientMessageId: "i",
        ...fields,
      },
      generation,
    );
  recovery.connect({ ...auth, capabilities: {} } as never, 1);
  expect(await read()).toBeUndefined();
  expect(sent).toBe(0);
  recovery.connect(auth as never, 1);
  for (const field of [{ roomId: "other" }, { sessionId: "other" }, { clientMessageId: "other" }]) {
    const pending = read();
    reply(field);
    expect(await pending).toBeUndefined();
  }
  const moved = read();
  current = false;
  reply();
  expect(await moved).toBeUndefined();
  current = true;
  const exact = read();
  expect(reply({}, 2)).toBe(false);
  reply();
  expect((await exact)?.delivery).toBe("accepted");
  const original = recovery.authority;
  const interrupted = read();
  recovery.connect({ ...auth, device: { id: "b" } } as never, 2);
  expect(recovery.authority).not.toBe(original);
  expect(await interrupted).toBeUndefined();
  expect(reply()).toBe(false);
});
