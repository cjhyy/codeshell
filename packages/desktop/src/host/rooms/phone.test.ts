import { expect, test } from "bun:test";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import { roomPhoneActions, type RoomPhoneEffects } from "./phone.js";

function phone(authorize: RoomPhoneEffects["authorize"]) {
  const sent: Array<{ scope: string; id?: string; event: MobileServerEvent }> = [];
  const cancelled: string[] = [];
  const rooms = {
    manager: { setHostTurnHooks() {} },
    modes: { cancelRequester: (key: string) => cancelled.push(key) },
  };
  const actions = roomPhoneActions(rooms as never, {
    authorize,
    send: (scope, id, event) => sent.push({ scope, id, event }),
    uploads: {} as never,
    settle: async () => {},
    projects: async () => {},
    history: {} as never,
    read: async () => ({}) as never,
  });
  return { actions, sent, cancelled };
}

const authenticated = { deviceId: "device-1", viewerId: "viewer-1" };

test("a failed authorization answers a room.create on its correlation id", async () => {
  const { actions, sent } = phone(async () => {
    throw new Error("device is no longer trusted");
  });
  await actions.handle(
    { ...authenticated, type: "room.create", cwd: "/repo", requestId: "create-1" } as never,
    new AbortController().signal,
  );
  expect(sent).toEqual([
    {
      scope: "viewer",
      id: "viewer-1",
      event: { type: "room.error", requestId: "create-1", message: "device is no longer trusted" },
    },
  ]);
  actions.close();
});

test("a failed authorization answers a CLI open on its correlation id", async () => {
  const { actions, sent } = phone(async () => {
    throw new Error("authorization unavailable");
  });
  await actions.handle(
    {
      ...authenticated,
      type: "ccRoom.openSession",
      sessionId: "s",
      cwd: "/repo",
      mode: "default",
      requestId: "open-1",
    } as never,
    new AbortController().signal,
  );
  expect(sent.map((entry) => entry.event)).toEqual([
    { type: "room.error", requestId: "open-1", message: "authorization unavailable" },
  ]);
  actions.close();
});

test("an uncorrelated room command still fails as before", async () => {
  const { actions, sent } = phone(async () => {
    throw new Error("denied");
  });
  await expect(
    actions.handle({ ...authenticated, type: "room.list" } as never, new AbortController().signal),
  ).rejects.toThrow("denied");
  expect(sent).toEqual([]);
  actions.close();
});

test("a view open that subscribed on open tells Native which room to re-subscribe", async () => {
  const status = { seq: 1, ts: 10, from: "system", type: "status", text: "waiting" };
  const sent: Array<{ scope: string; id?: string; event: MobileServerEvent }> = [];
  const rooms = {
    manager: { setHostTurnHooks() {} },
    modes: {
      cancelRequester() {},
      openSession: async () => ({
        roomId: "room-v",
        status: "idle",
        mode: "default",
        changed: true,
      }),
    },
    approvals: { pendingRequests: () => [] },
    transcripts: {
      subscribe: () => ({
        active: true,
        messages: [],
        hasMore: false,
        totalCount: 0,
        roomCursor: 1,
        roomActivity: [status],
      }),
    },
    matches: () => true,
    changed: () => undefined,
  };
  const actions = roomPhoneActions(rooms as never, {
    authorize: async () => {},
    send: (scope, id, event) => sent.push({ scope, id, event }),
    uploads: {} as never,
    settle: async () => {},
    projects: async () => {},
    history: {} as never,
    read: async () => ({}) as never,
  });
  const open = {
    ...authenticated,
    type: "ccRoom.openSession",
    sessionId: "s",
    cwd: "/repo",
    mode: "default",
    requestId: "open-v",
    view: true,
  };
  await expect(
    actions.handle({ ...open, transcriptLimit: 150 } as never, new AbortController().signal),
  ).resolves.toEqual({ transcriptRoomId: "room-v" });
  expect(sent.at(-1)?.event).toMatchObject({ type: "ccRoom.opened", status: "idle" });
  expect(sent.at(-1)?.event).toMatchObject({
    transcript: { roomCursor: 1, roomActivity: [status] },
  });
  // Without subscribe-on-open there is nothing for Native to resume.
  await expect(
    actions.handle(open as never, new AbortController().signal),
  ).resolves.toBeUndefined();
  actions.close();
});
