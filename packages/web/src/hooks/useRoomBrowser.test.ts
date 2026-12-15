import { describe, expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  ROOM_BROWSER_LIST_TIMEOUT_MS,
  ROOM_BROWSER_LIVE_BUFFER,
  ROOM_BROWSER_MAX_ENTRIES,
  ROOM_BROWSER_READ_TIMEOUT_MS,
  ROOM_BROWSER_SLOW_MS,
  RoomBrowserModel,
  roomBrowserEntry,
} from "./useRoomBrowser";

class FakeTimers {
  private next = 1;
  readonly pending = new Map<number, { at: number; run: () => void }>();
  now = 0;
  set = (run: () => void, ms: number) => {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, run });
    return id;
  };
  clear = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  advance(ms: number) {
    this.now += ms;
    for (const [id, timer] of [...this.pending].sort(([, a], [, b]) => a.at - b.at)) {
      if (timer.at > this.now || !this.pending.has(id)) continue;
      this.pending.delete(id);
      timer.run();
    }
  }
}

const room = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    name: id,
    cwd: "/repo",
    kind: "codex",
    permissionMode: "default",
    createdAt: 1,
    lastActiveAt: 1,
    open: true,
    observing: false,
    pendingApprovalIds: [],
    ...extra,
  }) as never;
const text = (seq: number) => ({ seq, ts: seq, from: "agent", type: "text", text: `m${seq}` });

function setup(options: { online?: boolean } = {}) {
  const timers = new FakeTimers();
  const sent: MobileClientEvent[] = [];
  let online = options.online ?? true;
  const model = new RoomBrowserModel((event) => {
    if (!online) return false;
    sent.push(event);
    return true;
  }, timers);
  const emit = (event: unknown, generation = 1) =>
    model.observe(event as MobileServerEvent, generation);
  model.setEnabled(true);
  emit({
    type: "auth.ok",
    device: { id: "d", name: "d" },
    host: { environmentId: "h", name: "h" },
  });
  emit({ type: "room.list.ok", rooms: [room("a"), room("b")] });
  const history = () =>
    sent.filter(
      (event): event is Extract<MobileClientEvent, { type: "room.history" }> =>
        event.type === "room.history",
    );
  const reply = (messages: unknown[], throughSeq: number, nextCursor?: string, generation = 1) => {
    const request = history().at(-1)!;
    return emit(
      {
        type: "room.history.ok",
        roomId: request.roomId,
        requestId: request.requestId,
        messages,
        latestSeq: throughSeq,
        page: {
          snapshotId: "snap",
          throughSeq,
          complete: !nextCursor,
          ...(nextCursor ? { nextCursor } : {}),
        },
      },
      generation,
    );
  };
  return {
    model,
    timers,
    sent,
    emit,
    history,
    reply,
    setOnline(value: boolean) {
      online = value;
    },
    detail: () => model.getSnapshot().detail,
    list: () => model.getSnapshot().list,
  };
}

describe("RoomBrowserModel", () => {
  test("a slow page is flagged, a stuck one fails, and its late answer is dropped", () => {
    const f = setup();
    f.model.open("a");
    f.timers.advance(ROOM_BROWSER_SLOW_MS);
    expect(f.detail()).toMatchObject({ phase: "loading", slow: true });
    f.timers.advance(ROOM_BROWSER_READ_TIMEOUT_MS);
    expect(f.detail()).toMatchObject({ phase: "error", slow: false });
    expect(f.detail()?.error).toContain("超时");
    expect(f.reply([text(1)], 1)).toBe(true);
    expect(f.detail()).toMatchObject({ phase: "error", entries: [] });
    expect(f.model.refresh()).toBe(true);
    expect(f.reply([text(1)], 1)).toBe(true);
    expect(f.detail()).toMatchObject({ phase: "ready", throughSeq: 1 });
    expect(f.timers.pending.size).toBe(0);
  });

  test("a catalog read that never answers becomes a retryable error", () => {
    const f = setup();
    expect(f.model.refreshList()).toBe(true);
    expect(f.list().status).toBe("loading");
    f.timers.advance(ROOM_BROWSER_LIST_TIMEOUT_MS);
    expect(f.list()).toMatchObject({ status: "error", stale: false });
    expect(f.list().rooms).toHaveLength(2);
    expect(f.model.refreshList()).toBe(true);
    f.emit({ type: "room.list.ok", rooms: [room("a")] });
    expect(f.list()).toMatchObject({ status: "ready" });
    expect(f.list().error).toBeUndefined();
  });

  test("an unsendable read is offline and resumes once a new connection lists the room", () => {
    const f = setup();
    f.setOnline(false);
    f.model.open("a");
    expect(f.detail()).toMatchObject({ phase: "offline" });
    f.setOnline(true);
    f.emit(
      { type: "auth.ok", device: { id: "d", name: "d" }, host: { environmentId: "h", name: "h" } },
      2,
    );
    expect(f.history()).toHaveLength(0);
    f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
    expect(f.history().at(-1)).toMatchObject({ roomId: "a", sinceSeq: 0 });
    f.reply([text(1)], 1, undefined, 2);
    expect(f.detail()).toMatchObject({ phase: "ready", throughSeq: 1 });
  });

  test("a stale disconnect cannot take down the newer connection", () => {
    const f = setup();
    f.emit(
      { type: "auth.ok", device: { id: "d", name: "d" }, host: { environmentId: "h", name: "h" } },
      2,
    );
    f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
    f.model.disconnected(1);
    expect(f.model.open("a")).toBe(true);
    expect(f.history()).toHaveLength(1);
    f.model.disconnected(2);
    expect(f.detail()).toMatchObject({ phase: "offline" });
    // Events of the closed connection are not applied.
    f.emit({ type: "room.closed", roomId: "a" }, 1);
    expect(f.list().rooms[0]?.status).toBe("running");
  });

  test("an overflowing live buffer and a never-ending page sequence stay bounded", () => {
    const f = setup();
    f.model.open("a");
    for (let seq = 3; seq < 3 + ROOM_BROWSER_LIVE_BUFFER + 5; seq++)
      f.emit({ type: "room.message", roomId: "a", msg: text(seq) });
    f.reply([text(1), text(2)], 2);
    expect(f.detail()).toMatchObject({ phase: "ready", newerAvailable: true });
    expect(f.detail()!.entries.length).toBe(2 + ROOM_BROWSER_LIVE_BUFFER);

    const g = setup();
    g.model.open("b");
    let seq = 0;
    for (let page = 0; page < 40 && g.detail()?.phase === "loading"; page++) {
      seq++;
      g.reply([text(seq)], 900, `cursor-${seq}`);
    }
    expect(g.detail()).toMatchObject({ phase: "error", entries: [] });
    expect(g.history().length).toBeLessThan(20);
  });

  test("live appends keep only the newest window", () => {
    const f = setup();
    f.model.open("a");
    f.reply([text(1)], 1);
    for (let seq = 2; seq <= ROOM_BROWSER_MAX_ENTRIES + 10; seq++)
      f.emit({ type: "room.message", roomId: "a", msg: text(seq) });
    const detail = f.detail()!;
    expect(detail.entries).toHaveLength(ROOM_BROWSER_MAX_ENTRIES);
    expect(detail.entries[0]!.seq).toBe(11);
    expect(detail.omittedBefore).toBe(10);
    expect(detail.throughSeq).toBe(ROOM_BROWSER_MAX_ENTRIES + 10);
  });

  test("a rebuilt room log rereads from the start; mode-approval cards are not room approvals", () => {
    const f = setup();
    f.model.open("a");
    f.reply([text(1), text(2)], 2);
    f.emit({ type: "room.recovery", roomId: "a", message: "rebuilt" });
    expect(f.detail()).toMatchObject({ phase: "loading", entries: [] });
    expect(f.history().at(-1)).toMatchObject({ sinceSeq: 0 });
    f.emit({
      type: "ccRoom.approvalRequest",
      roomId: "b",
      req: { requestId: "mode", purpose: "room-permission-mode" },
    });
    expect(f.list().rooms.find((item) => item.roomId === "b")?.pendingApprovals).toMatchObject({
      count: 0,
    });
  });

  test("while disabled it sends nothing yet still swallows its own late replies", () => {
    const f = setup();
    f.model.open("a");
    const request = f.history().at(-1)!;
    f.model.setEnabled(false);
    expect(f.model.getSnapshot()).toEqual({ list: { status: "idle", stale: false, rooms: [] } });
    expect(f.model.open("a")).toBe(false);
    expect(f.model.refreshList()).toBe(false);
    expect(
      f.emit({ type: "room.error", roomId: "a", requestId: request.requestId, message: "late" }),
    ).toBe(true);
    expect(
      f.emit({ type: "room.error", roomId: "a", requestId: "room-history:1", message: "x" }),
    ).toBe(false);
    expect(f.emit({ type: "room.history.ok", roomId: "a", messages: [], latestSeq: 0 })).toBe(
      false,
    );
    expect(f.sent).toHaveLength(1);
    expect(f.timers.pending.size).toBe(0);
  });

  test("entries carry typed fields only", () => {
    expect(roomBrowserEntry({ seq: 1, ts: 2, from: "system", type: "status", text: "  " })).toEqual(
      {
        kind: "other",
        seq: 1,
        ts: 2,
        from: "system",
        type: "status",
      },
    );
    expect(
      roomBrowserEntry({ seq: 1, ts: 2, from: "system", type: "status", text: "busy" }),
    ).toEqual({
      kind: "status",
      seq: 1,
      ts: 2,
      text: "busy",
    });
    expect(
      roomBrowserEntry({
        seq: 2,
        ts: "x",
        from: "system",
        type: "error",
        text: "occupied",
        reason: "thread_occupied",
        summary: "diag",
      }),
    ).toEqual({ kind: "error", seq: 2, ts: 0, text: "occupied", diagnostic: "diag" });
    expect(
      roomBrowserEntry({ seq: 3, ts: 3, from: "agent", type: "turn_end", reason: "completed" }),
    ).toEqual({
      kind: "turnEnd",
      seq: 3,
      ts: 3,
      reason: "completed",
    });
    expect(
      roomBrowserEntry({ seq: 4, ts: 4, from: "system", type: "agent_exit", reason: "1" }),
    ).toEqual({
      kind: "exit",
      seq: 4,
      ts: 4,
      code: "1",
    });
    const user = roomBrowserEntry({
      seq: 5,
      ts: 5,
      from: "user",
      type: "text",
      text: "x".repeat(200_000),
      attachments: [{ name: "ok", size: 1, path: "/p" }, { name: "bad", size: -1 }, null],
    });
    expect(user).toMatchObject({ kind: "user", attachments: [{ name: "ok", size: 1 }] });
    expect((user as { text: string }).text.length).toBe(100_000);
    expect(
      roomBrowserEntry({
        seq: 6,
        ts: 6,
        from: "agent",
        type: "tool_result",
        toolId: "t",
        detail: { status: "full", id: "nope" },
      }),
    ).toEqual({ kind: "toolResult", seq: 6, ts: 6, toolId: "t", isError: false });
  });
});

describe("RoomBrowserModel reconnect catalog gate", () => {
  const auth = (f: ReturnType<typeof setup>, generation: number, host = "h", device = "d") =>
    f.emit(
      {
        type: "auth.ok",
        device: { id: device, name: device },
        host: { environmentId: host, name: host },
      },
      generation,
    );
  /** Room "a" shown with verified seqs 1–2, then the connection drops. */
  const shownThenOffline = () => {
    const f = setup();
    f.emit({
      type: "room.list.ok",
      rooms: [room("a", { pendingApprovalIds: ["ask"] }), room("b")],
    });
    f.model.open("a");
    f.reply([text(1), text(2)], 2);
    f.model.disconnected(1);
    return f;
  };

  test("a shown detail goes offline at once, keeps its verified entries and clears timers", () => {
    const f = shownThenOffline();
    expect(f.detail()).toMatchObject({ roomId: "a", phase: "offline", stale: true, throughSeq: 2 });
    expect(f.detail()?.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(f.list()).toMatchObject({ status: "idle", stale: true });
    expect(f.list().rooms.find((item) => item.roomId === "a")?.pendingApprovals).toEqual({
      known: false,
    });
    expect(f.timers.pending.size).toBe(0);
    // Same-generation events after the drop cannot revive or change anything.
    const frozen = f.model.getSnapshot();
    f.emit({ type: "room.message", roomId: "a", msg: text(3) });
    f.emit({ type: "room.closed", roomId: "b" });
    f.emit({ type: "ccRoom.approvalRequest", roomId: "b", req: { requestId: "late" } });
    f.emit({ type: "room.list.ok", rooms: [room("a")] });
    f.emit({ type: "room.recovery", roomId: "a", message: "late" });
    expect(f.model.getSnapshot()).toBe(frozen);
    expect(f.model.refresh()).toBe(true);
    expect(f.model.open("b")).toBe(true);
    expect(f.history()).toHaveLength(1);
  });

  for (const action of ["none", "refresh", "open-other", "recovery", "open-same"] as const)
    test(`after a reconnect, ${action} reads nothing until this connection's catalog confirms the room`, () => {
      const f = shownThenOffline();
      auth(f, 2);
      expect(f.detail()).toMatchObject({ stale: true });
      expect(f.list()).toMatchObject({ status: "loading", stale: true });
      if (action === "refresh") expect(f.model.refresh()).toBe(true);
      if (action === "open-other") expect(f.model.open("b")).toBe(true);
      if (action === "open-same") expect(f.model.open("a")).toBe(true);
      if (action === "recovery") f.emit({ type: "room.recovery", roomId: "a", message: "x" }, 2);
      // A live message before the catalog is not appended to unconfirmed content.
      f.emit({ type: "room.message", roomId: "a", msg: text(3) }, 2);
      expect(f.history()).toHaveLength(1);
      const target = action === "open-other" ? "b" : "a";
      const full = action === "open-other" || action === "recovery";
      expect(f.detail()).toMatchObject({ roomId: target, stale: true });
      expect(f.detail()?.entries).toHaveLength(full ? 0 : 2);

      f.emit({ type: "room.list.ok", rooms: [room("a"), room("b")] }, 2);
      expect(f.history()).toHaveLength(2);
      expect(f.history().at(-1)).toMatchObject({ roomId: target, sinceSeq: full ? 0 : 2 });
      f.reply(full ? [text(1), text(2), text(3)] : [text(3)], 3, undefined, 2);
      expect(f.detail()).toMatchObject({
        roomId: target,
        phase: "ready",
        stale: false,
        throughSeq: 3,
      });
      expect(f.detail()?.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
      // Same connection: a manual refresh reads at once.
      expect(f.model.refresh()).toBe(true);
      expect(f.history()).toHaveLength(3);
      expect(f.history().at(-1)).toMatchObject({ roomId: target, sinceSeq: 3 });
    });

  for (const action of ["refresh", "open-other", "recovery"] as const)
    test(`a room removed while offline is never read (${action})`, () => {
      const f = shownThenOffline();
      auth(f, 2);
      if (action === "refresh") f.model.refresh();
      if (action === "open-other") f.model.open("b");
      if (action === "recovery") f.emit({ type: "room.recovery", roomId: "a", message: "x" }, 2);
      f.emit({ type: "room.list.ok", rooms: [] }, 2);
      expect(f.history()).toHaveLength(1);
      expect(f.detail()).toMatchObject({ phase: "removed", entries: [] });
      expect(f.model.refresh()).toBe(false);
    });

  test("repeated intents collapse to one read of the final choice", () => {
    const f = shownThenOffline();
    auth(f, 2);
    f.model.open("b");
    f.model.refresh();
    f.model.open("a");
    f.model.refresh();
    f.model.open("b");
    f.model.refresh();
    expect(f.history()).toHaveLength(1);
    f.emit({ type: "room.list.ok", rooms: [room("a"), room("b")] }, 2);
    f.emit({ type: "room.list.ok", rooms: [room("a"), room("b")] }, 2);
    expect(f.history()).toHaveLength(2);
    expect(f.history().at(-1)).toMatchObject({ roomId: "b", sinceSeq: 0 });
  });

  for (const action of [
    "close",
    "disable",
    "other-computer",
    "other-device",
    "drop-again",
  ] as const)
    test(`an intent withdrawn by ${action} is never read`, () => {
      const f = shownThenOffline();
      auth(f, 2);
      f.model.open("b");
      if (action === "close") f.model.close();
      if (action === "disable") f.model.setEnabled(false);
      if (action === "other-computer") auth(f, 3, "other");
      if (action === "other-device") auth(f, 3, "h", "other-device");
      if (action === "drop-again") f.model.disconnected(2);
      const generation = action.startsWith("other") ? 3 : 2;
      f.emit({ type: "room.list.ok", rooms: [room("a"), room("b")] }, generation);
      expect(f.history()).toHaveLength(1);
      if (action === "drop-again") {
        expect(f.detail()).toMatchObject({ roomId: "b", phase: "offline", stale: true });
        auth(f, 3);
        f.emit({ type: "room.list.ok", rooms: [room("a"), room("b")] }, 3);
        expect(f.history()).toHaveLength(2);
        expect(f.history().at(-1)).toMatchObject({ roomId: "b" });
      } else expect(f.detail()).toBeUndefined();
    });

  test("a failed resume is retryable; an error shown before the drop is not replayed", () => {
    const f = shownThenOffline();
    auth(f, 2);
    f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
    const resume = f.history().at(-1)!;
    f.emit({ type: "room.error", roomId: "a", requestId: resume.requestId, message: "busy" }, 2);
    expect(f.detail()).toMatchObject({ phase: "error", error: "busy", stale: true });
    expect(f.detail()?.entries).toHaveLength(2);
    expect(f.model.refresh()).toBe(true);
    expect(f.history()).toHaveLength(3);
    f.reply([text(3)], 3, undefined, 2);
    expect(f.detail()).toMatchObject({ phase: "ready", stale: false });

    const g = setup();
    g.model.open("a");
    const failed = g.history().at(-1)!;
    g.emit({ type: "room.error", roomId: "a", requestId: failed.requestId, message: "denied" });
    g.model.disconnected(1);
    auth(g, 2);
    g.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
    expect(g.history()).toHaveLength(1);
    expect(g.detail()).toMatchObject({ phase: "error", stale: true });
    expect(g.model.refresh()).toBe(true);
    expect(g.history()).toHaveLength(2);
  });
});

describe("RoomBrowserModel same-pairing handoff", () => {
  const authAt = (f: ReturnType<typeof setup>, generation: number) =>
    f.emit(
      { type: "auth.ok", device: { id: "d", name: "d" }, host: { environmentId: "h", name: "h" } },
      generation,
    );

  for (const view of ["first-page", "ready"] as const)
    test(`a new generation without a drop suspends the ${view} view until its own catalog`, () => {
      const f = setup();
      f.model.listRequested();
      expect(f.model.catalogMissing()).toBe(false);
      f.model.open("a");
      if (view === "ready") f.reply([text(1)], 1);
      authAt(f, 2);
      expect(f.model.catalogMissing()).toBe(true);
      expect(f.detail()).toMatchObject({ roomId: "a", phase: "loading", stale: true });
      expect(f.detail()?.entries).toHaveLength(view === "ready" ? 1 : 0);
      expect(f.list().rooms[0]?.pendingApprovals).toEqual({ known: false });
      // The first connection's late page and catalog change nothing.
      expect(f.reply([text(1)], 1, undefined, 1)).toBe(true);
      f.emit({ type: "room.list.ok", rooms: [room("a")] }, 1);
      expect(f.history()).toHaveLength(1);
      f.model.listRequested();
      expect(f.model.catalogMissing()).toBe(false);
      f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
      f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
      expect(f.history()).toHaveLength(2);
      expect(f.history().at(-1)).toMatchObject({ sinceSeq: view === "ready" ? 1 : 0 });
    });

  test("an error view is kept as past content across a handoff and not retried", () => {
    const f = setup();
    f.model.open("a");
    const failed = f.history().at(-1)!;
    f.emit({ type: "room.error", roomId: "a", requestId: failed.requestId, message: "denied" });
    authAt(f, 2);
    f.emit({ type: "room.list.ok", rooms: [room("a")] }, 2);
    expect(f.history()).toHaveLength(1);
    expect(f.detail()).toMatchObject({ phase: "error", stale: true });
  });

  test("a disabled browser never reports a missing catalog", () => {
    const f = setup();
    f.model.setEnabled(false);
    authAt(f, 2);
    expect(f.model.catalogMissing()).toBe(false);
  });
});
