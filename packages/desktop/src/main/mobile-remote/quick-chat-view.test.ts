import { expect, test } from "bun:test";
import { phoneQuickChatView } from "./quick-chat-view.js";

const parent = { sessionId: "parent", projectId: "project", hostId: "host" };
const open = "session-v2/sessions/openQuickChat";
const submit = "session-v2/sessions/submitInput";
const viewer = { deviceId: "device", viewerId: "a", sessionVersion: 3 as const };
const input = { ...viewer, method: open, params: parent } as const;
const child = {
  ...viewer,
  method: submit,
  params: { channel: "session", sessionId: "qchat-host-1" },
} as const;

test("the first queue read waits for its own viewer and checks the live selection again", async () => {
  const socket = new AbortController();
  const other = new AbortController();
  const pending = Promise.withResolvers<void>();
  const captured: string[] = [];
  const route = phoneQuickChatView({
    capture(viewerId, device, id) {
      if (device !== "phone" || id !== "parent") throw Error("wrong selection");
      captured.push(viewerId);
      return { key: viewerId, signal: socket.signal, assertCurrent() {} };
    },
    async read() { throw Error("unexpected command"); },
    async drop() {},
  });
  const selecting = route.selecting("a", pending.promise);
  const first = route.captureForRead("a", "phone", "parent", socket.signal);
  const closed = route.captureForRead("a", "phone", "parent", other.signal);
  other.abort();
  await route.captureForRead("b", "phone", "parent", socket.signal);
  expect(captured).toEqual(["b"]);
  pending.resolve();
  await selecting;
  await expect(closed).rejects.toBeDefined();
  expect((await first).key).toBe("a");
  await expect(route.captureForRead("a", "phone", "old", socket.signal)).rejects.toThrow();
  expect(captured).toEqual(["b", "a"]);
});

test("Main binds every side operation to a live socket and its selected parent", async () => {
  let selection = new AbortController();
  let key = "selection-1";
  let valid = true;
  const reads: string[] = [];
  const drops: string[] = [];
  const route = phoneQuickChatView({
    capture(viewerId, deviceId, sessionId) {
      expect([viewerId, deviceId, sessionId]).toEqual(["a", "device", "parent"]);
      return {
        signal: selection.signal,
        key,
        assertCurrent() {
          if (!valid) throw Error("revoked");
        },
      };
    },
    async read(request, signal) {
      signal.throwIfAborted();
      reads.push(request.view!.parentId);
      return { result: {} };
    },
    async drop(view) {
      drops.push(view.key);
    },
  });
  const socket = new AbortController();
  expect(
    route({ ...child, params: { channel: "mobile", sessionId: "parent" } }, socket.signal),
  ).toBeUndefined();
  expect(await route(child, socket.signal)).toHaveProperty("error");
  const pending = Promise.withResolvers<void>();
  const selecting = route.selecting("a", pending.promise);
  const opening = route(input, socket.signal);
  await Promise.resolve();
  expect(reads).toEqual([]);
  pending.resolve();
  await selecting;
  expect(await opening).toHaveProperty("result");
  expect(await route(child, socket.signal)).toHaveProperty("result");
  expect(await route({ ...child, viewerId: "b" }, socket.signal)).toHaveProperty("error");
  expect(await route(child, new AbortController().signal)).toHaveProperty("error");
  valid = false;
  expect(await route(child, socket.signal)).toHaveProperty("error");
  selection.abort();
  expect(await route(child, socket.signal)).toHaveProperty("error");
  valid = true;
  selection = new AbortController();
  key = "selection-2";
  expect(await route(input, socket.signal)).toHaveProperty("result");
  socket.abort();
  expect(drops).toEqual(["selection-1", "selection-2"]);
  expect(reads).toEqual(["parent", "parent", "parent"]);
});
