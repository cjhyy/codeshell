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
    { ...authenticated, type: "session-v2/rooms/create", cwd: "/repo", requestId: "create-1" } as never,
    new AbortController().signal,
  );
  expect(sent).toEqual([
    {
      scope: "viewer",
      id: "viewer-1",
      event: { type: "session-v2/rooms/error", requestId: "create-1", message: "device is no longer trusted" },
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
      type: "session-v2/rooms/cli/openSession",
      sessionId: "s",
      cwd: "/repo",
      mode: "default",
      requestId: "open-1",
    } as never,
    new AbortController().signal,
  );
  expect(sent.map((entry) => entry.event)).toEqual([
    { type: "session-v2/rooms/error", requestId: "open-1", message: "authorization unavailable" },
  ]);
  actions.close();
});

test("an uncorrelated room command still fails as before", async () => {
  const { actions, sent } = phone(async () => {
    throw new Error("denied");
  });
  await expect(
    actions.handle({ ...authenticated, type: "session-v2/rooms/list" } as never, new AbortController().signal),
  ).rejects.toThrow("denied");
  expect(sent).toEqual([]);
  actions.close();
});

test("a view open starts tracking before the phone can open its v3 session", async () => {
  const tracked: string[] = [];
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
    opened: async (id: string, status: string) => {
      tracked.push(id, status);
    },
    changed: () => undefined,
  };
  const actions = roomPhoneActions(rooms as never, {
    authorize: async () => {},
    send: (scope, id, event) => sent.push({ scope, id, event }),
    uploads: {} as never,
    settle: async () => {},
    projects: async () => {},
    read: async () => ({}) as never,
  });
  const open = {
    ...authenticated,
    type: "session-v2/rooms/cli/openSession",
    sessionId: "s",
    cwd: "/repo",
    mode: "default",
    requestId: "open-v",
    view: true,
  };
  await actions.handle(open as never, new AbortController().signal);
  expect(tracked).toEqual(["room-v", "idle"]);
  expect(sent.at(-1)?.event).toMatchObject({ type: "session-v2/rooms/cli/opened", status: "idle" });
  expect(sent.at(-1)?.event).not.toHaveProperty("transcript");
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
      let boundary!: (id: string, reason: string) => void;
      let terminal = false;
      const room = {
        id: "room",
        kind: "codex",
        cwd: "/fixture",
        claudeSessionId: "thread",
        permissionMode: "default",
      };
      const rooms = {
        changed() {},
        manager: {
          setHostTurnHooks(hooks: any) {
            boundary = hooks.onBoundary;
          },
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
        read: async () => ({}) as never,
      });
      const signal = new AbortController().signal;
      const input = {
        ...authenticated,
        type: "session-v2/rooms/send",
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
        expect(sent.at(-1)).toMatchObject({ type: "session-v2/rooms/error", uncertain: true });
        terminal = true;
        boundary(room.id, "completed");
        for (let i = 0; i < 30 && state()?.entries[0]?.status === "uncertain"; i++)
          await Bun.sleep(5);
        expect(state().entries.map((e) => e.status)).toEqual(
          result === "delivered" ? [] : [result === "absent" ? "draft" : "uncertain"],
        );
        expect(sent.filter((e) => e.type === "session-v2/rooms/accepted")).toHaveLength(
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

/** One room whose CLI takes one message at a time; `hold` keeps its turn running. */
function sharedRoom(busy = false) {
  const room = { id: "r", kind: "codex", cwd: "/repo", permissionMode: "default", createdAt: 1 };
  const state = { busy, accept: true as boolean | Error };
  const run: string[] = [];
  const accepted = new Set<string>();
  const key = (receipt: { clientDeviceId: string; clientMessageId: string }) =>
    JSON.stringify([receipt.clientDeviceId, receipt.clientMessageId]);
  const rooms = {
    manager: {
      setHostTurnHooks() {},
      getRoom: (id: string) => (id === "r" ? room : undefined),
      effectiveMode: () => "default",
      isExecutionBusy: () => state.busy,
      isOpen: () => true,
      assertInputOwnership() {},
      open: () => ({ status: "running" }),
      prepareInputReceipts: async () => {},
      hasAcceptedInput: (_id: string, receipt: never) => accepted.has(key(receipt)),
      interruptTurn: async () => {
        state.busy = false;
        return true;
      },
      async sendTurn(_id: string, text: string, _files: unknown, receipt: never) {
        if (state.accept instanceof Error) throw state.accept;
        if (!state.accept) return false;
        run.push(text);
        accepted.add(key(receipt));
        state.busy = true;
        return true;
      },
    },
    modes: { cancelRequester() {} },
    changed() {},
    approvals: { pendingRequests: () => [] },
  };
  const sent: MobileServerEvent[] = [];
  const actions = roomPhoneActions(rooms as never, {
    authorize: async (device) => {
      if (device === "desktop-room") throw Error("The computer is not a paired device");
    },
    send: (_scope, _id, event) => sent.push(event),
    uploads: {} as never,
    settle: async () => {},
    projects: async () => {},
    read: async () => ({}) as never,
  });
  const say = (text: string, inputId = text) => ({ roomId: "r", text, inputId });
  return { actions, state, run, sent, say, here: () => {} };
}

test("a window's message waits behind the phone's in the same queue", async () => {
  const { actions, state, run, say, here } = sharedRoom(true);
  actions.presence([authenticated.deviceId]);
  await actions.handle(
    {
      ...authenticated,
      type: "session-v2/rooms/send",
      queue: true,
      roomId: "r",
      text: "phone first",
      clientMessageId: "p1",
    } as never,
    new AbortController().signal,
  );
  expect(await actions.computer.send(say("computer second"), here)).toEqual({ status: "queued" });
  expect(await actions.computer.check(say("computer second"))).toEqual({ status: "queued" });
  expect(
    actions.computer.queue("r").entries.map(({ text, ownDevice }) => [text, ownDevice]),
  ).toEqual([
    ["phone first", false],
    ["computer second", true],
  ]);
  // Stopping the turn holds what waits; continuing keeps the order.
  expect(await actions.computer.stopTurn("r")).toBe(true);
  expect(actions.computer.queue("r").paused).toBe("stopped");
  expect(run).toEqual([]);
  actions.computer.control("r", { kind: "resume" });
  await Bun.sleep(20);
  expect(run).toEqual(["phone first"]);
  state.busy = false;
  for (let i = 0; i < 100 && run.length < 2; i++) await Bun.sleep(50);
  expect(run).toEqual(["phone first", "computer second"]);
  actions.close();
});

test("the same message never runs twice, and a refusal is told apart from a lost answer", async () => {
  const { actions, state, run, say, here } = sharedRoom();
  expect(await actions.computer.send(say("once"), here)).toEqual({ status: "accepted" });
  state.busy = false;
  await Bun.sleep(0);
  expect(await actions.computer.send(say("once"), here)).toEqual({ status: "accepted" });
  expect(run).toEqual(["once"]);
  expect(await actions.computer.check(say("once"))).toEqual({ status: "accepted" });
  expect(await actions.computer.check(say("never"))).toMatchObject({ status: "rejected" });

  state.accept = false;
  await Bun.sleep(800);
  expect(await actions.computer.send(say("refused"), here)).toMatchObject({ status: "rejected" });
  expect(actions.computer.queue("r").entries).toEqual([]);
  const gone = () => {
    throw Error("document changed");
  };
  state.accept = true;
  expect(await actions.computer.send(say("gone"), gone)).toMatchObject({ status: "rejected" });
  expect(run).toEqual(["once"]);

  state.accept = Object.assign(Error("reply lost"), { code: "ROOM_INPUT_ACCEPTED" });
  expect(await actions.computer.send(say("unsure"), here)).toMatchObject({ status: "unknown" });
  expect(await actions.computer.check(say("unsure"))).toEqual({ status: "unknown" });
  expect(await actions.computer.send(say("unsure"), here)).toMatchObject({ status: "unknown" });
  actions.close();
});

test("a stopped room with nothing waiting takes the computer's next message", async () => {
  const { actions, run, say, here } = sharedRoom(true);
  await actions.computer.stopTurn("r");
  expect(await actions.computer.send(say("go on"), here)).toEqual({ status: "accepted" });
  expect(run).toEqual(["go on"]);
  actions.close();
});
