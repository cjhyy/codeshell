import { expect, test } from "bun:test";
import type { MobileClientEvent, MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { MobileMessageDraft } from "../src/message-draft";
import { RoomQueueFrame, roomQueueView, sessionQueueView } from "../src/room-queue-view";
import {
  invokeRoomQueueControl,
  RoomQueueControlFence,
} from "../../../packages/web/src/hooks/roomQueueControl";
import { MobileTurnQueue } from "../../../packages/server/src/mobile-remote/turn-queue";

const target = { kind: "room", roomId: "room-a" } as const;
const entry = (status: MobileTurnQueueState["entries"][number]["status"] = "queued") => ({
  id: "entry-1",
  clientMessageId: "fresh-id",
  text: "Use these pictures",
  attachments: [0, 1, 2].map((n) => ({ name: `photo-${n}.png`, size: 73, clientId: String(n) })),
  status,
  createdAt: 1,
  ownDevice: true,
});
const snapshot = (extra: Partial<MobileTurnQueueState> = {}): MobileTurnQueueState => ({
  target,
  epoch: "one",
  revision: 4,
  paused: "stopped",
  entries: [entry()],
  ...extra,
});
const app = (state = snapshot()) => ({
  turnQueue: state,
  activeRoomId: "room-a",
  activeRoom: {
    id: "room-a",
    name: "Original",
    cwd: "/fixture",
    kind: "codex" as const,
    observing: false,
    open: true,
    createdAt: 1,
    lastActiveAt: 2,
    permissionMode: "default" as const,
  },
  status: "online" as const,
  loading: { sessions: false, sessionHistory: false },
});

test("a stopped room exposes its complete local input and never projects another device's entry", () => {
  const other = { ...entry(), id: "unrelated", text: "Unrelated", ownDevice: false };
  const view = roomQueueView(app(snapshot({ entries: [other, entry()] })), "room-a");
  expect(view?.entries).toEqual([entry()]);
  expect(view?.canResume).toBe(true);
  expect(view?.canControl).toBe(true);
  expect(roomQueueView(app(snapshot({ entries: [other] })), "room-a")?.canResume).toBe(false);
  expect(roomQueueView(app(), "other")).toBeUndefined();
  expect(roomQueueView({ ...app(), activeRoomId: "other" }, "room-a")).toBeUndefined();
});

test("stop, failed, uncertain and dispatching inputs use the Host's original resume rules", () => {
  for (const state of ["queued", "waiting", "failed"] as const)
    expect(roomQueueView(app(snapshot({ entries: [entry(state)] })), "room-a")?.canResume).toBe(
      true,
    );
  for (const state of ["draft", "uncertain", "dispatching"] as const)
    expect(roomQueueView(app(snapshot({ entries: [entry(state)] })), "room-a")?.canResume).toBe(
      false,
    );
  expect(
    roomQueueView(
      app(snapshot({ entries: [entry(), { ...entry("uncertain"), ownDevice: false }] })),
      "room-a",
    )?.canResume,
  ).toBe(false);
  expect(roomQueueView({ ...app(), status: "offline" }, "room-a")?.canControl).toBe(false);
  expect(roomQueueView({ ...app(), accountAccessRequired: true }, "room-a")?.canControl).toBe(
    false,
  );
  expect(
    roomQueueView({ ...app(), loading: { ...app().loading, roomHistory: true } }, "room-a")
      ?.canControl,
  ).toBe(false);
  expect(
    roomQueueView({ ...app(), activeRoom: { ...app().activeRoom, observing: true } }, "room-a")
      ?.canControl,
  ).toBe(false);
});

test("the actual transport command cannot retarget to B, to a Session, or to an unconfirmed generation", () => {
  const fence = new RoomQueueControlFence();
  const sent: MobileClientEvent[] = [];
  const resume = (next: MobileTurnQueueState["target"]) =>
    fence.send({ type: "queue.resume", target: next }, () => {
      sent.push({ type: "queue.resume", target: next });
      return true;
    });
  const click = (state: MobileTurnQueueState, next = target as MobileTurnQueueState["target"]) =>
    invokeRoomQueueControl(state, { type: "queue.resume" }, () => {
      resume(next);
      resume(next);
    });

  fence.observe(snapshot());
  expect(click(snapshot(), { kind: "room", roomId: "room-b" })).toBe(false);
  expect(click(snapshot(), { kind: "session", sessionId: "local" })).toBe(false);
  expect(click(snapshot())).toBe(true);
  expect(sent).toEqual([{ type: "queue.resume", target }]);
  fence.observe(snapshot({ revision: 9 }));
  fence.observe(snapshot({ revision: 4 }));
  expect(click(snapshot())).toBe(false);
  fence.observe(snapshot({ epoch: "next-host", revision: 1 }));
  expect(fence.observe(snapshot({ revision: 99 }))).toBe(false);
  expect(click(snapshot({ revision: 99 }))).toBe(false);
  fence.reset();
  expect(click(snapshot({ revision: 9 }))).toBe(false);
  fence.observe(snapshot({ epoch: "restarted", revision: 9 }));
  expect(click(snapshot({ revision: 9 }))).toBe(false);
  expect(click(snapshot({ epoch: "restarted", revision: 9 }))).toBe(true);
  expect(sent).toHaveLength(2);
  // Ordinary callers keep their existing unscoped behavior.
  expect(resume({ kind: "session", sessionId: "local" })).toBe(true);
  expect(sent).toHaveLength(3);
});

const backgroundTarget = (index: number) => ({
  kind: "room" as const,
  roomId: `background-${index}`,
});

for (const count of [127, 128, 160]) {
  test(`the selected room supports explicit resume and removal after ${count} other rooms update`, () => {
    const fence = new RoomQueueControlFence();
    const sent: MobileClientEvent[] = [];
    const send = (event: MobileClientEvent) =>
      fence.send(event, () => {
        sent.push(event);
        return true;
      });
    send({ type: "queue.sync", target });
    fence.observe(snapshot());
    for (let index = 0; index < count; index++)
      fence.observe(snapshot({ target: backgroundTarget(index) }));

    const cancel = { type: "queue.cancel", entryId: "entry-1" } as const;
    expect(
      invokeRoomQueueControl(snapshot(), cancel, () => {
        send({ ...cancel, target });
        send({ ...cancel, target });
      }),
    ).toBe(true);
    fence.observe(snapshot({ revision: 5 }));
    const resume = { type: "queue.resume" } as const;
    expect(invokeRoomQueueControl(snapshot(), resume, () => send({ ...resume, target }))).toBe(
      false,
    );
    expect(
      invokeRoomQueueControl(snapshot({ revision: 5 }), resume, () => send({ ...resume, target })),
    ).toBe(true);
    expect(sent).toEqual([
      { type: "queue.sync", target },
      { ...cancel, target },
      { ...resume, target },
    ]);

    // Keep the same bound even while the selected room is protected.
    const oldest = backgroundTarget(0);
    if (count >= 128)
      expect(
        invokeRoomQueueControl(snapshot({ target: oldest }), resume, () =>
          send({ ...resume, target: oldest }),
        ),
      ).toBe(false);
  });
}

test("switching rooms or resetting the socket releases the selected room's protection", () => {
  const fence = new RoomQueueControlFence();
  const other = backgroundTarget(-1);
  const state = snapshot();
  const send = () => true;
  const sync = (next: MobileTurnQueueState["target"]) =>
    fence.send({ type: "queue.sync", target: next }, send);
  const resume = { type: "queue.resume" } as const;
  const click = (frame: MobileTurnQueueState) =>
    invokeRoomQueueControl(frame, resume, () =>
      fence.send({ ...resume, target: frame.target }, send),
    );

  sync(target);
  fence.observe(state);
  // A failed synchronization of another room does not unpin the actual open room.
  fence.send({ type: "queue.sync", target: other }, () => false);
  for (let index = 0; index < 128; index++)
    fence.observe(snapshot({ target: backgroundTarget(index) }));
  expect(click(state)).toBe(true);

  fence.send({ type: "ccRoom.unsubscribeTranscript", roomId: target.roomId }, send);
  sync(other);
  fence.observe(snapshot({ target: other }));
  for (let index = 128; index < 256; index++)
    fence.observe(snapshot({ target: backgroundTarget(index) }));
  sync(target);
  expect(click(state)).toBe(false);
  fence.observe(snapshot({ revision: 6 }));
  expect(click(state)).toBe(false);
  expect(click(snapshot({ revision: 6 }))).toBe(true);

  fence.reset();
  expect(click(snapshot({ revision: 6 }))).toBe(false);
  fence.observe(snapshot({ epoch: "reconnected", revision: 1 }));
  for (let index = 0; index < 128; index++)
    fence.observe(snapshot({ target: backgroundTarget(index) }));
  expect(click(snapshot({ epoch: "reconnected", revision: 1 }))).toBe(false);
});

for (const outcome of ["failed", "uncertain"] as const) {
  test(`removing the last ${outcome} room entry leaves later inputs paused until explicit resume`, async () => {
    const calls: string[] = [];
    const queue = new MobileTurnQueue<string>({
      isBusy: () => false,
      canDispatch: () => ({ ok: true }),
      dispatch: async (entry) => {
        calls.push(entry.clientMessageId);
        return entry.clientMessageId === "head"
          ? { ok: false, uncertain: outcome === "uncertain", message: outcome }
          : { ok: true };
      },
      publish() {},
      intervalMs: 0,
      settleMs: 0,
    });
    const add = (clientMessageId: string) =>
      queue.enqueue({
        target,
        clientMessageId,
        deviceId: "phone",
        text: "text",
        attachments: [],
        uploadIds: [],
        payload: clientMessageId,
      });
    try {
      const head = add("head");
      if (head.kind !== "queued") throw Error("head fixture not queued");
      add("tail");
      await queue.pump(target);
      expect(queue.snapshot(target).paused).toBe(outcome);
      expect(queue.cancel(target, head.entry.id).ok).toBe(true);
      await queue.pump(target);
      expect(queue.snapshot(target).paused).toBe("stopped");
      expect(calls).toEqual(["head"]);
      expect(queue.resume(target)).toEqual({ ok: true });
      await queue.pump(target);
      expect(calls).toEqual(["head", "tail"]);
    } finally {
      queue.dispose();
    }
  });
}

test("an old click cannot become current after an A/B/A page revisit or loss of permission", () => {
  const first = new RoomQueueFrame(true);
  const leaveA = first.mount();
  const oldClick = () => first.canRun();
  expect(oldClick()).toBe(true);

  leaveA();
  const second = new RoomQueueFrame(true);
  const leaveB = second.mount();
  expect(oldClick()).toBe(false);
  leaveB();

  const revisit = new RoomQueueFrame(true);
  const leaveRevisit = revisit.mount();
  expect(revisit.canRun()).toBe(true);
  expect(oldClick()).toBe(false);
  leaveRevisit();
  const revoked = new RoomQueueFrame(false);
  revoked.mount();
  expect(revoked.canRun()).toBe(false);
  expect(revisit.canRun()).toBe(false);
});

test("the original room composer releases accepted inputs to the visible Host queue", async () => {
  const draft = new MobileMessageDraft();
  draft.edit("Use these pictures");
  draft.addAttachments(
    entry().attachments.map(({ name, clientId, size }) => ({
      clientId,
      file: {
        kind: "native-image",
        name,
        size,
        type: "image/png",
        arrayBuffer: async () => new ArrayBuffer(size),
      },
    })),
  );
  let sent: Parameters<Parameters<MobileMessageDraft["send"]>[0]>[0] | undefined;
  await draft.send(
    async (input) => {
      sent = input;
      return true;
    },
    "room-a",
    () => {},
    "default",
    "room",
  );
  expect(draft.empty).toBe(true);
  expect(sent?.text).toBe("Use these pictures");
  const original = entry();
  const accepted = { ...original, clientMessageId: sent!.clientMessageId! };
  const view = roomQueueView(app(snapshot({ entries: [accepted] })), "room-a");
  expect(view?.entries).toEqual([accepted]);
  expect(view?.canResume).toBe(true);
});

test("a Session lists every input this device queued, including why one is waiting", () => {
  const sessionTarget = { kind: "session", sessionId: "session-a" } as const;
  const own = (status: MobileTurnQueueState["entries"][number]["status"], id: string) => ({
    ...entry(status),
    id,
    clientMessageId: id,
  });
  const waiting = {
    ...own("waiting", "waiting-1"),
    message: "外部运行时或所选模型需要提交设备在此会话中在线后才能继续；Host 不会代为授权。",
  };
  const state = snapshot({
    target: sessionTarget,
    paused: undefined,
    entries: [
      own("queued", "queued-1"),
      waiting,
      own("failed", "failed-1"),
      own("dispatching", "dispatching-1"),
      { ...own("queued", "other-device"), ownDevice: false },
    ],
  });
  const sessionApp = {
    turnQueue: state,
    activeSessionId: "session-a",
    status: "online" as const,
    loading: { sessions: false, sessionHistory: false },
  };

  const view = sessionQueueView(sessionApp, "session-a");
  // Previously only draft and uncertain inputs were shown: a queued, waiting or
  // failed input vanished from the phone with no reason and no way to remove it.
  expect(view?.entries.map((row) => row.status)).toEqual([
    "queued",
    "waiting",
    "failed",
    "dispatching",
  ]);
  expect(view?.entries.find((row) => row.status === "waiting")?.message).toBe(waiting.message);
  expect(view?.canControl).toBe(true);
  expect(view?.canResume).toBe(false);

  expect(sessionQueueView(sessionApp, "session-b")).toBeUndefined();
  expect(
    sessionQueueView({ ...sessionApp, activeSessionId: "session-b" }, "session-a"),
  ).toBeUndefined();
  expect(sessionQueueView({ ...app(), activeSessionId: "room-a" }, "room-a")).toBeUndefined();
  expect(
    sessionQueueView({ ...sessionApp, status: "offline" as const }, "session-a")?.canControl,
  ).toBe(false);
  expect(
    sessionQueueView({ ...sessionApp, accountAccessRequired: true }, "session-a")?.canControl,
  ).toBe(false);
  expect(
    sessionQueueView(
      { ...sessionApp, loading: { sessions: false, sessionHistory: true } },
      "session-a",
    )?.canControl,
  ).toBe(false);
});

test("a stopped or failed Session queue offers resume on the Host's rules", () => {
  const sessionTarget = { kind: "session", sessionId: "session-a" } as const;
  const view = (
    paused: MobileTurnQueueState["paused"],
    status: MobileTurnQueueState["entries"][number]["status"],
  ) =>
    sessionQueueView(
      {
        turnQueue: snapshot({ target: sessionTarget, paused, entries: [entry(status)] }),
        activeSessionId: "session-a",
        status: "online" as const,
        loading: { sessions: false, sessionHistory: false },
      },
      "session-a",
    );
  expect(view("failed", "failed")?.canResume).toBe(true);
  expect(view("stopped", "queued")?.canResume).toBe(true);
  expect(view(undefined, "queued")?.canResume).toBe(false);
  expect(view("failed", "uncertain")?.canResume).toBe(false);
});
