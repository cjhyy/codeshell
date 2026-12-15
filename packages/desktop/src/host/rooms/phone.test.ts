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

for (const kind of ["claude-code", "codex"] as const) {
  test(
    kind + " composer checks the bound room, a live approval and the returned mode",
    async () => {
      const room = {
        id: "r",
        kind,
        claudeSessionId: "ext",
        cwd: "/repo",
        permissionMode: "default",
        linkedSessionMode: "",
      };
      let revision = 4,
        changes = 0,
        busy = false,
        pending = false,
        denied = true;
      const target = { id: "r", kind, sessionId: "ext" };
      const sent: MobileServerEvent[] = [];
      const rooms = {
        manager: {
          setHostTurnHooks() {},
          getRoom: () => room,
          effectiveMode: () => room.permissionMode,
          roomRevision: () => revision,
          isExecutionBusy: () => busy,
        },
        modes: {
          cancelRequester() {},
          inspect: async () => {},
          openSession: async (request) => {
            expect(request).toMatchObject({
              roomId: "r",
              sessionId: "ext",
              kind,
              mode: "bypassPermissions",
              expectedRevision: revision,
            });
            if (denied) throw Error("rejected");
            request.requester.assertCurrent();
            changes++;
            revision++;
            room.permissionMode = "bypassPermissions";
            return { roomId: "r", mode: room.permissionMode, changed: true, status: "idle" };
          },
        },
        changed() {},
        approvals: { pendingRequests: () => (pending ? [{}] : []) },
      };
      const actions = roomPhoneActions(rooms as never, {
        authorize: async () => {},
        send: (_, __, e) => sent.push(e),
        uploads: {} as never,
        settle: async () => {},
        projects: async () => {},
        history: {} as never,
        read: async () => ({}) as never,
      });
      const run = async (params = {}) => {
        await actions.handle(
          { ...authenticated, type: "composer.read", requestId: "r1", target, ...params } as never,
          new AbortController().signal,
        );
        const reply = sent.at(-1);
        expect(reply?.type).toBe("composer.result");
        return reply?.type === "composer.result" ? reply.catalog.approval : undefined;
      };
      const change = (revision: string) =>
        run({ type: "composer.setMode", confirmed: true, revision, mode: "bypassPermissions" });
      try {
        room.linkedSessionMode = "observe-only";
        expect(await run()).toBeUndefined();
        room.linkedSessionMode = "";
        expect(await run({ target: { ...target, sessionId: "elsewhere" } })).toBeUndefined();
        const first = await run();
        expect(first?.current).toBe("default");
        revision++;
        await change(first!.revision);
        busy = true;
        expect(await run()).toBeUndefined();
        busy = false;
        pending = true;
        expect(await run()).toBeUndefined();
        pending = false;
        await change((await run())!.revision);
        expect(sent.at(-1)).toHaveProperty("error");
        denied = false;
        const old = await run();
        actions.cancel(authenticated.viewerId);
        await change(old!.revision);
        expect(changes).toBe(0);
        const grant = await run();
        expect((await change(grant!.revision))?.current).toBe("bypassPermissions");
        await change(grant!.revision);
        expect(changes).toBe(1);
      } finally {
        actions.close();
      }
    },
  );
}

for (const result of ["delivered", "absent", "unknown"]) {
  test(
    "owned room Host reconciles the original device's uncertain admission on terminal: " + result,
    async () => {
      const sent: MobileServerEvent[] = [];
      let attempts = 0;
      let terminal = false;
      const room = {
        id: "room",
        kind: "codex",
        cwd: "/fixture",
        claudeSessionId: "thread",
        permissionMode: "default",
      };
      const rooms = {
        manager: {
          setHostTurnHooks() {},
          getRoom: () => room,
          effectiveMode: () => room.permissionMode,
          assertInputOwnership() {},
          isExecutionBusy: () => false,
          prepareInputReceipts: async () => {},
          hasAcceptedInput: (_id: string, receipt: any) => {
            expect(receipt.clientDeviceId).toBe(authenticated.deviceId);
            if (!terminal) return false;
            if (result === "unknown") throw Error("incomplete proof");
            return result === "delivered";
          },
          sendTurn: async () => {
            attempts++;
            throw Object.assign(Error("no response"), { code: "ROOM_INPUT_ACCEPTED" });
          },
        },
      };
      const actions = roomPhoneActions(rooms as never, {
        authorize: async () => {},
        send: (_, __, event) => sent.push(event),
        uploads: {} as never,
        settle: async () => {},
        projects: async () => {},
        history: {} as never,
        read: async () => ({}) as never,
      });
      const signal = new AbortController().signal;
      const input = {
        ...authenticated,
        type: "room.send",
        roomId: room.id,
        clientMessageId: "input",
        text: "same",
        queue: true,
      } as const;
      const state = () =>
        sent.findLast((event) => event.type === "queue.state") as Extract<
          MobileServerEvent,
          { type: "queue.state" }
        >;
      try {
        actions.presence([authenticated.deviceId]);
        await actions.handle(input, signal);
        for (let i = 0; i < 100 && state()?.entries[0]?.status !== "uncertain"; i++)
          await Bun.sleep(5);
        expect(state()?.entries[0]?.status).toBe("uncertain");
        await actions.handle(input, signal);
        expect(sent.at(-1)).toMatchObject({ type: "room.error", uncertain: true });
        terminal = true;
        actions.observed(room.id, { from: "agent", type: "turn_end", reason: "completed" });
        for (let i = 0; i < 30 && state()?.entries[0]?.status === "uncertain"; i++)
          await Bun.sleep(5);
        expect(state().entries.map((e) => e.status)).toEqual(
          result === "delivered" ? [] : [result === "absent" ? "draft" : "uncertain"],
        );
        expect(sent.filter((e) => e.type === "room.accepted")).toHaveLength(
          result === "delivered" ? 1 : 0,
        );
        if (result === "absent") {
          const entryId = state().entries[0]!.id;
          await actions.handle(
            {
              ...authenticated,
              deviceId: "other",
              viewerId: "other",
              type: "queue.retry",
              target: { kind: "room", roomId: room.id },
              entryId,
            },
            signal,
          );
          expect(sent.at(-1)?.type).toBe("queue.state");
          expect(sent.some((e) => e.type === "queue.error")).toBe(true);
        }
        expect(attempts).toBe(1);
      } finally {
        actions.close();
      }
    },
  );
}
