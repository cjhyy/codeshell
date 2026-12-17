import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RoomManager,
  RoomStateChangedError,
  type RoomAgent,
  type RoomTurnContext,
} from "./room-manager.js";
import { roomInputReceipt } from "./room-input-receipts.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(beforeTurn?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "async-room-turn-"));
  const launched = new Map<string, RoomTurnContext[]>();
  const deliveries: Array<(value: "accepted" | "rejected" | "unknown") => void> = [];
  const open = () =>
    new RoomManager({
      rootDir: root,
      beforeTurn,
      createAgent(room) {
        return {
          start() {},
          stop() {},
          isRunning: () => true,
          send() {
            throw new Error("async agents must not submit through synchronous send");
          },
          submitTurn(_input, scope) {
            const scopes = launched.get(room.id) ?? [];
            scopes.push(scope);
            launched.set(room.id, scopes);
            return new Promise((resolve) => deliveries.push(resolve));
          },
        } satisfies RoomAgent;
      },
      onMessage() {},
    });
  const rooms = open();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rooms.closeAll());
  const room = rooms.createRoom({ kind: "codex", cwd: root, claudeSessionId: "thread-a" });
  const receipt = roomInputReceipt({ text: "first" }, "first-id", "phone-a");
  const entered = async (roomId = room.id, index = 0) => {
    for (let i = 0; i < 100; i++) {
      const scope = launched.get(roomId)?.[index];
      if (scope) return scope;
      await Bun.sleep(2);
    }
    throw Error("room did not enter the adapter");
  };
  return { rooms, room, receipt, open, entered, deliveries };
}

test("asynchronous receipt records one user before early completion, and cold replay does not send", async () => {
  const h = setup();
  const id = h.room.id;
  await h.rooms.prepareInputReceipts(id);
  const work = h.rooms.sendTurn(id, "first", [], h.receipt);
  const scope = await h.entered();
  await scope.authorize();
  scope.handoff("thread-a");
  scope.emit({ type: "text", text: "early" });
  scope.emit({ type: "turn_end", reason: "completed" });
  const replay = h.rooms.sendTurn(id, "first", [], h.receipt);
  const conflict = roomInputReceipt({ text: "changed" }, "first-id", "phone-a");
  await expect(h.rooms.sendTurn(id, "changed", [], conflict)).rejects.toThrow("内容已改变");
  await expect(h.rooms.sendTurn(id, "another")).resolves.toBe(false);
  expect(h.rooms.send(id, "sync caller")).toBe(false);
  expect(h.rooms.isExecutionBusy(id)).toBe(true);
  expect(h.rooms.getMessages(id).filter((row) => row.type !== "room_created")).toEqual([]);
  h.deliveries[0]!("accepted");
  expect(await Promise.all([work, replay])).toEqual([true, true]);
  expect(h.rooms.getMessages(id).filter((row) => row.type !== "room_created").map(({ type, text }) => [type, text])).toEqual([
    ["text", "first"],
    ["text", "early"],
    ["turn_end", undefined],
  ]);
  const cold = h.open();
  await cold.prepareInputReceipts(id);
  await expect(cold.sendTurn(id, "first", [], h.receipt)).resolves.toBe(true);
  expect(h.deliveries).toHaveLength(1);
});

test("Stop before handoff refuses it, and Stop after handoff protects the unresolved receipt", async () => {
  const h = setup();
  const id = h.room.id;
  await h.rooms.prepareInputReceipts(id);
  const stopped = h.rooms.sendTurn(id, "first", [], h.receipt);
  const early = await h.entered();
  h.rooms.close(id);
  expect(() => early.handoff("thread-a")).toThrow();
  h.deliveries[0]!("rejected");
  await expect(stopped).resolves.toBe(false);

  const waiting = h.rooms.sendTurn(id, "first", [], h.receipt);
  const late = await h.entered(id, 1);
  late.handoff("thread-a");
  h.rooms.close(id);
  expect(() => h.rooms.open(id)).toThrow();
  late.emit({ type: "turn_end", reason: "completed" });
  h.deliveries[1]!("unknown");
  await expect(waiting).rejects.toMatchObject({ code: "ROOM_INPUT_ACCEPTED" });
  const cold = h.open();
  await cold.prepareInputReceipts(id);
  await expect(cold.sendTurn(id, "first", [], h.receipt)).rejects.toMatchObject({
    code: "ROOM_INPUT_ACCEPTED",
  });
  expect(h.rooms.getMessages(id).filter((row) => row.type !== "room_created")).toEqual([]);
  expect(h.deliveries).toHaveLength(2);
});

test("revocation before handoff blocks only that attempt and an explicit retry can proceed", async () => {
  const h = setup();
  const id = h.room.id;
  const other = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd, claudeSessionId: "thread-b" });
  let authorized = true;
  await h.rooms.prepareInputReceipts(id);
  const initial = h.rooms.sendTurn(id, "first", [], h.receipt, {
    assertCurrent() {
      if (!authorized) throw new Error("revoked");
    },
  });
  const first = await h.entered();
  await first.authorize();
  authorized = false;
  expect(() => first.handoff("thread-a")).toThrow("revoked");

  const independent = h.rooms.sendTurn(other.id, "second");
  const second = await h.entered(other.id);
  second.handoff("thread-b");
  second.emit({ type: "turn_end", reason: "completed" });
  h.deliveries[1]!("accepted");
  await expect(independent).resolves.toBe(true);
  expect(h.rooms.isExecutionBusy(id)).toBe(true);

  h.deliveries[0]!("rejected");
  await expect(initial).resolves.toBe(false);
  const retry = h.rooms.sendTurn(id, "first", [], h.receipt);
  const next = await h.entered(id, 1);
  next.handoff("thread-a");
  first.emit({ type: "text", text: "from retired attempt" });
  next.emit({ type: "turn_end", reason: "completed" });
  h.deliveries[2]!("accepted");
  await expect(retry).resolves.toBe(true);
  expect(h.rooms.getMessages(id).filter(({ type }) => type !== "room_created").map(({ text }) => text))
    .toEqual(["first", undefined]);
});

test("a late accepted receipt stays on the closed room, with no late output on its replacement", async () => {
  const h = setup();
  const id = h.room.id;
  await h.rooms.prepareInputReceipts(id);
  const first = h.rooms.sendTurn(id, "first", [], h.receipt);
  const stopped = await h.entered();
  stopped.handoff("thread-a");
  h.rooms.close(id);
  stopped.emit({ type: "text", text: "late output" });
  h.deliveries[0]!("accepted");
  await expect(first).resolves.toBe(true);
  expect(h.rooms.getMessages(id).filter(({ type }) => type !== "room_created").map(({ text }) => text))
    .toEqual(["first"]);

  const next = h.rooms.sendTurn(id, "next");
  const scope = await h.entered(id, 1);
  scope.handoff("thread-a");
  stopped.emit({ type: "turn_end", reason: "completed" });
  for (let i = 0; i < 200; i++) scope.emit({ type: "text", text: `item ${i}` });
  scope.emit({ type: "turn_end", reason: "completed" });
  h.deliveries[1]!("accepted");
  await expect(next).resolves.toBe(true);
  const rows = h.rooms.getMessages(id);
  expect(rows.filter((row) => row.from === "agent" && row.type === "text")).toHaveLength(128);
  expect(rows.filter((row) => row.type === "error")).toHaveLength(1);
  expect(rows.filter((row) => row.type === "turn_end")).toHaveLength(1);
  expect(rows.at(-1)?.reason).toBe("completed");
});

test("a provider refusal releases its reservation, while a post-acceptance write fault does not", async () => {
  const h = setup();
  const id = h.room.id;
  await h.rooms.prepareInputReceipts(id);
  const refused = h.rooms.sendTurn(id, "first", [], h.receipt);
  (await h.entered()).handoff("thread-a");
  h.deliveries[0]!("rejected");
  await expect(refused).resolves.toBe(false);
  expect(h.rooms.hasAcceptedInput(id, h.receipt)).toBe(false);

  const retried = h.rooms.sendTurn(id, "first", [], h.receipt);
  (await h.entered(id, 1)).handoff("thread-a");
  const manager = h.rooms as unknown as { append: () => unknown };
  const append = manager.append;
  manager.append = () => { throw new Error("test persistence fault"); };
  try {
    h.deliveries[1]!("accepted");
    await expect(retried).rejects.toMatchObject({ code: "ROOM_INPUT_ACCEPTED" });
  } finally {
    manager.append = append;
  }
  const cold = h.open();
  await cold.prepareInputReceipts(id);
  await expect(cold.sendTurn(id, "first", [], h.receipt)).rejects.toMatchObject({
    code: "ROOM_INPUT_ACCEPTED",
  });
  expect(h.deliveries).toHaveLength(2);
});

for (const decision of ["accepted", "rejected"] as const) {
  test(`a cold receipt stays readable while another device's input awaits ${decision}`, async () => {
    const h = setup();
    const { id, cwd } = h.room;
    const files = [{ path: "one.png", size: 1 }, { path: "two.png", size: 2 }];
    const a = roomInputReceipt({ text: "old", attachments: files }, "shared-id", "phone-a");
    const b = roomInputReceipt({ text: "pending" }, "shared-id", "phone-b");
    await h.rooms.prepareInputReceipts(id);
    const first = h.rooms.sendTurn(id, "old", files, a);
    const initial = await h.entered();
    initial.handoff("thread-a");
    initial.emit({ type: "turn_end", reason: "completed" });
    h.deliveries[0]!("accepted");
    expect(await first).toBe(true);
    h.rooms.closeAll();

    const cold = h.open();
    cleanups.push(() => cold.closeAll());
    await cold.prepareInputReceipts(id);
    const pending = cold.sendTurn(id, "pending", [], b);
    const scope = await h.entered(id, 1);
    scope.handoff("thread-a");
    scope.emit({ type: "text", text: "early output for pending" });
    scope.emit({ type: "turn_end", reason: "completed" });
    const same = cold.sendTurn(id, "pending", [], b);
    const conflict = (receipt: typeof a, text: string, attachments = files) =>
      roomInputReceipt({ text, attachments }, receipt.clientMessageId, receipt.clientDeviceId);
    await expect(cold.sendTurn(id, "changed", [], conflict(b, "changed", []))).rejects.toThrow(
      "内容已改变",
    );

    const before = cold.getMessages(id);
    expect(cold.hasAcceptedInput(id, a)).toBe(true);
    expect(cold.send(id, "old", files, a)).toBe(true);
    await expect(cold.sendTurn(id, "old", files, a)).resolves.toBe(true);
    await expect(cold.sendTurn(id, "changed", files, conflict(a, "changed"))).rejects.toThrow(
      "内容已改变",
    );
    const reversed = [...files].reverse();
    await expect(
      cold.sendTurn(id, "old", reversed, conflict(a, "old", reversed)),
    ).rejects.toThrow("内容已改变");
    const fresh = roomInputReceipt({ text: "fresh" }, "another-id", "phone-a");
    await expect(cold.sendTurn(id, "fresh", [], fresh)).resolves.toBe(false);
    await expect(cold.sendTurn(id, "fresh")).resolves.toBe(false);
    expect(cold.getMessages(id)).toEqual(before);
    expect(h.deliveries).toHaveLength(2);
    expect(cold.isExecutionBusy(id)).toBe(true);

    const other = cold.createRoom({ kind: "codex", cwd, claudeSessionId: "thread-b" });
    await cold.prepareInputReceipts(other.id);
    expect(cold.hasAcceptedInput(other.id, a)).toBe(false);
    const separate = cold.sendTurn(other.id, "old", files, a);
    const otherScope = await h.entered(other.id);
    otherScope.handoff("thread-b");
    otherScope.emit({ type: "turn_end", reason: "completed" });
    h.deliveries[2]!("accepted");
    expect(await separate).toBe(true);
    expect(cold.getMessages(id)).toEqual(before);

    if (decision === "accepted") cold.close(id); // A provider reply can arrive after Stop.
    h.deliveries[1]!(decision);
    expect(await Promise.all([pending, same])).toEqual([
      decision === "accepted",
      decision === "accepted",
    ]);
    const users = cold.getMessages(id).filter(({ from }) => from === "user");
    expect(users.map(({ clientDeviceId, text }) => [clientDeviceId, text])).toEqual(
      decision === "accepted" ? [["phone-a", "old"], ["phone-b", "pending"]] : [["phone-a", "old"]],
    );
    expect(users[0]?.attachments?.map(({ path }) => path)).toEqual(["one.png", "two.png"]);
    expect(cold.getMessages(id).some(({ text }) => text === "early output for pending")).toBe(false);
    await expect(cold.sendTurn(id, "old", files, a)).resolves.toBe(true);
    expect(h.deliveries).toHaveLength(3);
  });
}

test("a new room saves a confirmed thread only together with its accepted input", async () => {
  const h = setup();
  const { id } = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd });
  const work = h.rooms.sendTurn(id, "first");
  const scope = await h.entered(id);
  expect(() => scope.confirmThread("thread-new")).toThrow("not submitted");
  scope.handoff();
  scope.confirmThread("thread-new");
  scope.confirmThread("thread-new");
  expect(() => scope.confirmThread("thread-other")).toThrow(RoomStateChangedError);
  // Pending is not accepted: the identity waits for the receipt.
  expect(h.rooms.getRoom(id)?.claudeSessionId).toBeUndefined();
  h.deliveries[0]!("accepted");
  await expect(work).resolves.toBe(true);
  expect(h.rooms.getRoom(id)?.claudeSessionId).toBe("thread-new");
  expect(h.open().getRoom(id)?.claudeSessionId).toBe("thread-new");
  // Later turns carry it and the room's own thread cannot be replaced.
  expect(() => scope.confirmThread("thread-other")).toThrow(RoomStateChangedError);
  await scope.authorize();
});

for (const decision of ["rejected", "unknown"] as const) {
  test(`a thread confirmed for ${decision} input is discarded`, async () => {
    const h = setup();
    const { id } = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd });
    const work = h.rooms.sendTurn(id, "first");
    const scope = await h.entered(id);
    scope.handoff();
    scope.confirmThread("thread-new");
    h.deliveries[0]!(decision);
    if (decision === "rejected") await expect(work).resolves.toBe(false);
    else await expect(work).rejects.toMatchObject({ code: "ROOM_INPUT_ACCEPTED" });
    expect(h.rooms.getRoom(id)?.claudeSessionId).toBeUndefined();
  });
}

test("a room closed before its confirmed input was reported accepted still saves the thread", async () => {
  const h = setup();
  const { id } = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd });
  const work = h.rooms.sendTurn(id, "first");
  const scope = await h.entered(id);
  scope.handoff();
  scope.confirmThread("thread-new");
  h.rooms.close(id);
  h.deliveries[0]!("accepted");
  await expect(work).resolves.toBe(true);
  expect(h.rooms.getMessages(id).some((row) => row.text === "first")).toBe(true);
  expect(h.rooms.getRoom(id)?.claudeSessionId).toBe("thread-new");
});

test("a confirmation after acceptance binds only the same live room generation", async () => {
  const h = setup();
  const live = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd }).id;
  const first = h.rooms.sendTurn(live, "first");
  const scope = await h.entered(live);
  scope.handoff();
  h.deliveries[0]!("accepted");
  await expect(first).resolves.toBe(true);
  scope.confirmThread("thread-late");
  expect(h.rooms.getRoom(live)?.claudeSessionId).toBe("thread-late");

  // Late, after Stop: the room no longer belongs to that agent.
  const closed = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd }).id;
  const second = h.rooms.sendTurn(closed, "first");
  const stopped = await h.entered(closed);
  stopped.handoff();
  h.deliveries[1]!("accepted");
  await expect(second).resolves.toBe(true);
  h.rooms.close(closed);
  expect(() => stopped.confirmThread("thread-late")).toThrow(RoomStateChangedError);
  expect(h.rooms.getRoom(closed)?.claudeSessionId).toBeUndefined();

  // Late, after another generation bound the room.
  const replaced = h.rooms.createRoom({ kind: "codex", cwd: h.room.cwd }).id;
  const third = h.rooms.sendTurn(replaced, "first");
  const old = await h.entered(replaced);
  old.handoff();
  h.deliveries[2]!("accepted");
  await expect(third).resolves.toBe(true);
  h.rooms.setRoomSessionId(replaced, "thread-other");
  expect(() => old.confirmThread("thread-late")).toThrow(RoomStateChangedError);
  expect(h.rooms.getRoom(replaced)?.claudeSessionId).toBe("thread-other");
});

test("archived room refuses new turns at the owner before invoking an adapter", async () => {
  const h = setup(async () => {
    throw Error("archived");
  });
  await h.rooms.prepareInputReceipts(h.room.id);
  await expect(h.rooms.sendTurn(h.room.id, "first", [], h.receipt)).rejects.toThrow("archived");
  expect(h.rooms.send(h.room.id, "first")).toBe(false);
  expect(h.deliveries).toHaveLength(0);
});
