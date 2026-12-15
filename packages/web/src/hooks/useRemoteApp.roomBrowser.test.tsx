import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp, type RemoteAppOptions } from "./useRemoteApp";
import { ROOM_BROWSER_LIST_TIMEOUT_MS } from "./useRoomBrowser";

/**
 * Read-only room browsing (app.roomBrowser) through the real useRemoteApp with
 * a synthetic socket. Every frame the browser causes must be a read: room.list
 * or a paged, correlated room.history.
 */

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(payload: string): void {
    this.sent.push(payload);
  }
  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

let restoreBrowserGlobals: (() => void) | undefined;

function defineTestProperty(target: object, key: PropertyKey, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  };
}

function setupBrowser(): void {
  ensureMiniDom();
  restoreBrowserGlobals?.();
  FakeWebSocket.instances = [];
  const storage = new MemoryStorage();
  storage.setItem("cs.deviceId", "device-1");
  storage.setItem("cs.deviceSecret", "secret-1");
  storage.setItem("cs.deviceName", "Phone");
  const restores = [
    defineTestProperty(globalThis, "localStorage", { value: storage, writable: true }),
    defineTestProperty(globalThis, "WebSocket", { value: FakeWebSocket, writable: true }),
    defineTestProperty(globalThis, "fetch", {
      value: async () => {
        throw new Error("No network in this test");
      },
      writable: true,
    }),
    defineTestProperty(window, "location", {
      value: { origin: "http://127.0.0.1:3000", search: "", pathname: "/mobile" },
      writable: true,
    }),
    defineTestProperty(window, "history", { value: { replaceState() {} }, writable: true }),
    defineTestProperty(document, "visibilityState", { get: () => "visible" }),
  ];
  restoreBrowserGlobals = () => {
    for (const restore of restores.reverse()) restore();
  };
}

afterEach(() => {
  restoreBrowserGlobals?.();
  restoreBrowserGlobals = undefined;
  FakeWebSocket.instances = [];
});

const room = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: "Fixture",
  cwd: "/repo",
  kind: "claude-code",
  permissionMode: "default",
  modelKey: null,
  createdAt: 1,
  lastActiveAt: 10,
  open: true,
  observing: false,
  pendingApprovalIds: [],
  ...extra,
});
const msg = (seq: number, text: string, extra: Record<string, unknown> = {}) => ({
  seq,
  ts: 1_000 + seq,
  from: "agent",
  type: "text",
  text,
  ...extra,
});
const page = (snapshotId: string, throughSeq: number, nextCursor?: string) => ({
  snapshotId,
  throughSeq,
  complete: nextCursor === undefined,
  ...(nextCursor ? { nextCursor } : {}),
});

async function mount(initial: RemoteAppOptions) {
  setupBrowser();
  let options = initial;
  const hook = await renderHook(() => useRemoteApp(options));
  let ws = FakeWebSocket.instances[0]!;
  const frames = () => ws.sent.map((line) => JSON.parse(line));
  const send = async (...payloads: unknown[]) =>
    act(async () => {
      for (const payload of payloads) ws.message(payload);
      await flushMicrotasks();
    });
  const authenticate = async (environmentId?: string) =>
    act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        ...(environmentId ? { host: { environmentId, name: environmentId } } : {}),
      });
      await flushMicrotasks();
    });
  const reconnect = async (environmentId?: string) => {
    await act(async () => {
      ws.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(ws);
    ws = next;
    await authenticate(environmentId);
  };
  const run = async (action: () => unknown) =>
    act(async () => {
      action();
      await flushMicrotasks();
    });
  const setOptions = async (next: RemoteAppOptions) => {
    options = next;
    await hook.rerender();
  };
  const browser = () => hook.result.current.roomBrowser!;
  const historyRequests = () => frames().filter((frame) => frame.type === "room.history");
  const lastHistory = () => historyRequests().at(-1)!;
  return {
    hook,
    frames,
    send,
    authenticate,
    reconnect,
    run,
    setOptions,
    browser,
    historyRequests,
    lastHistory,
    get ws() {
      return ws;
    },
  };
}

/** Frames sent from `from` on: only reads, and only the reads browsing needs. */
function expectReadOnly(frames: Array<Record<string, unknown>>): void {
  for (const frame of frames) {
    if (frame.type === "room.list") {
      expect(frame).toEqual({ type: "room.list", includePendingApprovals: true });
      continue;
    }
    expect(frame.type).toBe("room.history");
    expect(frame.page).toBe(true);
    expect(String(frame.requestId)).toStartWith("room-browser:");
    expect(Object.keys(frame).sort()).toEqual(
      expect.arrayContaining(["limit", "page", "requestId", "roomId", "type"]),
    );
  }
}

describe("useRemoteApp read-only room browser", () => {
  test("stays off unless enabled and adds no request to the existing flows", async () => {
    const f = await mount({ externalCliSessions: false });
    await f.authenticate("host-a");
    expect(f.hook.result.current.roomBrowser).toBeUndefined();
    expect(f.frames().map((frame) => frame.type)).not.toContain("room.list");
    expect(f.frames().map((frame) => frame.type)).not.toContain("room.history");
    await f.hook.unmount();

    const g = await mount({});
    await g.authenticate("host-a");
    expect(g.hook.result.current.roomBrowser).toBeUndefined();
    expect(g.frames().filter((frame) => frame.type === "room.list")).toEqual([
      { type: "room.list", includePendingApprovals: true },
    ]);
    expect(g.frames().map((frame) => frame.type)).not.toContain("room.history");
    await g.hook.unmount();
  });

  test("lists Claude Code and Codex rooms without CLI scanning and only shows confirmed approvals", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    expect(f.browser().list.status).toBe("idle");
    await f.authenticate("host-a");
    expect(f.frames().filter((frame) => frame.type === "room.list")).toEqual([
      { type: "room.list", includePendingApprovals: true },
    ]);
    expect(f.frames().some((frame) => String(frame.type).startsWith("ccRoom."))).toBe(false);
    expect(f.browser().list.status).toBe("loading");

    await f.send(
      {
        type: "room.projects.ok",
        projects: [{ id: "project-repo", path: "/repo", name: "Repo" }],
      },
      {
        type: "room.list.ok",
        rooms: [
          room("cc-old", { lastActiveAt: 5, sessionId: "shared-session" }),
          room("codex-closed", {
            kind: "codex",
            open: false,
            lastActiveAt: 30,
            cwd: "/elsewhere",
            name: "Other",
          }),
          room("cc-waiting", { lastActiveAt: 20, pendingApprovalIds: ["ask-1", "ask-2"] }),
          room("codex-observe", {
            kind: "codex",
            observing: true,
            lastActiveAt: 20,
            sessionId: "shared-session",
          }),
        ],
      },
    );
    const list = f.browser().list;
    expect(list.status).toBe("ready");
    expect(list.rooms.map((item) => item.roomId)).toEqual([
      "codex-closed",
      "cc-waiting",
      "codex-observe",
      "cc-old",
    ]);
    expect(list.rooms.map((item) => item.status)).toEqual([
      "closed",
      "running",
      "observing",
      "running",
    ]);
    expect(list.rooms.find((item) => item.roomId === "cc-waiting")).toMatchObject({
      kind: "claude-code",
      name: "Fixture",
      duplicateName: true,
      project: { id: "project-repo", name: "Repo", path: "/repo" },
      pendingApprovals: { known: true, count: 2, requestIds: ["ask-1", "ask-2"] },
      unreadCount: 0,
    });
    const closed = list.rooms.find((item) => item.roomId === "codex-closed")!;
    expect(closed).toMatchObject({
      duplicateName: false,
      pendingApprovals: { known: true, count: 0 },
    });
    expect("project" in closed).toBe(false);
    expect("sessionId" in closed).toBe(false);
    // The same CLI session id on two rooms stays two distinct entries.
    expect(
      list.rooms.filter((item) => item.sessionId === "shared-session").map((item) => item.roomId),
    ).toEqual(["codex-observe", "cc-old"]);

    // An unsolicited broadcast list has no approval facts: a room first seen
    // there is unknown, never "no approvals".
    await f.send({
      type: "room.list.ok",
      rooms: [
        ...["cc-old", "codex-closed", "cc-waiting", "codex-observe"].map((id) => {
          const current = list.rooms.find((item) => item.roomId === id)!;
          return room(id, {
            kind: current.kind,
            open: current.status !== "closed",
            observing: current.status === "observing",
            lastActiveAt: current.lastActivityAt,
            cwd: current.cwd,
            name: current.name,
            pendingApprovalIds: undefined,
            sessionId: current.sessionId,
          });
        }),
        room("cc-new", { lastActiveAt: 1, pendingApprovalIds: undefined }),
      ],
    });
    const after = f.browser().list.rooms;
    expect(after.find((item) => item.roomId === "cc-new")?.pendingApprovals).toEqual({
      known: false,
    });
    expect(after.find((item) => item.roomId === "cc-waiting")?.pendingApprovals).toMatchObject({
      known: true,
      count: 2,
    });

    await f.send(
      { type: "ccRoom.approvalRequest", roomId: "cc-old", req: { requestId: "ask-3" } },
      { type: "ccRoom.approvalRequest", roomId: "cc-new", req: { requestId: "ask-4" } },
      { type: "ccRoom.approvalResolved", roomId: "cc-waiting", requestId: "ask-1" },
      { type: "room.message", roomId: "cc-old", msg: msg(1, "unseen", { ts: 99 }) },
      { type: "room.closed", roomId: "codex-observe" },
    );
    const live = f.browser().list.rooms;
    expect(live.find((item) => item.roomId === "cc-old")).toMatchObject({
      pendingApprovals: { known: true, count: 1, requestIds: ["ask-3"] },
      unreadCount: 1,
      lastActivityAt: 99,
    });
    expect(live[0]!.roomId).toBe("cc-old");
    expect(live.find((item) => item.roomId === "cc-new")?.pendingApprovals).toEqual({
      known: false,
    });
    expect(live.find((item) => item.roomId === "cc-waiting")?.pendingApprovals).toMatchObject({
      count: 1,
    });
    expect(live.find((item) => item.roomId === "codex-observe")).toMatchObject({
      status: "closed",
      pendingApprovals: { known: true, count: 0 },
    });

    // Browsing never binds a room, a session, a chat or an approval.
    const app = f.hook.result.current;
    expect(app.activeRoomId).toBeUndefined();
    expect(app.activeSessionId).toBeUndefined();
    expect(app.chat.items).toEqual([]);
    expect(app.approvals).toEqual([]);
    expect(app.notice).toBeUndefined();
    await f.hook.unmount();
  });

  test("an older Host without approval snapshots never reports a room as approval-free", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({
      type: "room.list.ok",
      rooms: [room("a", { pendingApprovalIds: undefined }), room("b", { open: false })].map(
        ({ pendingApprovalIds: _omit, ...rest }) => rest,
      ),
    });
    expect(f.browser().list.rooms.map((item) => item.pendingApprovals)).toEqual([
      { known: false },
      { known: true, count: 0, requestIds: [] },
    ]);
    await f.hook.unmount();
  });

  test("reads one room in validated pages, folds live messages and refreshes incrementally", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({ type: "room.list.ok", rooms: [room("a"), room("b", { lastActiveAt: 2 })] });
    const before = f.frames().length;

    let opened = false;
    await f.run(() => (opened = f.browser().open("missing-room")));
    expect(opened).toBe(false);
    expect(f.browser().detail).toBeUndefined();

    await f.run(() => (opened = f.browser().open("a")));
    expect(opened).toBe(true);
    const first = f.lastHistory();
    expect(first).toMatchObject({ type: "room.history", roomId: "a", sinceSeq: 0, page: true });
    expect(f.browser().detail).toMatchObject({ roomId: "a", phase: "loading", entries: [] });
    // Opening the same room again is not a second read.
    await f.run(() => f.browser().open("a"));
    expect(f.historyRequests()).toHaveLength(1);

    await f.send(
      {
        type: "room.history.ok",
        roomId: "a",
        requestId: first.requestId,
        messages: [
          {
            seq: 1,
            ts: 1,
            from: "user",
            type: "text",
            text: "hello",
            attachments: [{ name: "a.png", size: 3, path: "/secret/a.png" }],
          },
          {
            seq: 2,
            ts: 2,
            from: "agent",
            type: "tool",
            tool: "Bash",
            toolId: "t1",
            summary: "ls",
            args: { token: "SECRET-ARG" },
          },
        ],
        latestSeq: 4,
        page: page("snap-1", 4, "cursor-2"),
      },
      // Arrives while the frozen range is still being paged.
      { type: "room.message", roomId: "a", msg: msg(5, "live during paging") },
      { type: "room.message", roomId: "a", msg: msg(3, "duplicate of the snapshot") },
    );
    const second = f.lastHistory();
    expect(second).toMatchObject({ roomId: "a", cursor: "cursor-2", page: true });
    expect(second.sinceSeq).toBeUndefined();
    expect(second.requestId).not.toBe(first.requestId);
    expect(f.browser().detail?.entries).toEqual([]);

    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: second.requestId,
      messages: [
        {
          seq: 3,
          ts: 3,
          from: "agent",
          type: "tool_result",
          toolId: "t1",
          summary: "ok",
          isError: false,
          detail: { status: "withheld" },
        },
        { seq: 4, ts: 4, from: "agent", type: "mystery", payload: { raw: "SECRET-RAW" } },
      ],
      latestSeq: 4,
      page: page("snap-1", 4),
    });
    let detail = f.browser().detail!;
    expect(detail).toMatchObject({
      roomId: "a",
      phase: "ready",
      throughSeq: 5,
      omittedBefore: 0,
      newerAvailable: false,
      coverage: "room-log",
    });
    expect(detail.entries).toEqual([
      { kind: "user", seq: 1, ts: 1, text: "hello", attachments: [{ name: "a.png", size: 3 }] },
      { kind: "tool", seq: 2, ts: 2, toolName: "Bash", toolId: "t1", summary: "ls" },
      {
        kind: "toolResult",
        seq: 3,
        ts: 3,
        toolId: "t1",
        summary: "ok",
        isError: false,
        detail: { status: "withheld" },
      },
      { kind: "other", seq: 4, ts: 4, from: "agent", type: "mystery" },
      { kind: "assistant", seq: 5, ts: 1005, text: "live during paging" },
    ]);
    expect(JSON.stringify(detail)).not.toContain("SECRET");

    await f.send(
      { type: "room.message", roomId: "a", msg: msg(6, "next live") },
      { type: "room.message", roomId: "a", msg: msg(6, "next live again") },
      { type: "room.message", roomId: "a", msg: msg(9, "after a gap") },
    );
    detail = f.browser().detail!;
    expect(detail.entries.at(-1)).toMatchObject({ seq: 6, text: "next live" });
    expect(detail).toMatchObject({ throughSeq: 6, newerAvailable: true });

    await f.run(() => f.browser().refresh());
    const incremental = f.lastHistory();
    expect(incremental).toMatchObject({ roomId: "a", sinceSeq: 6, page: true });
    expect(f.browser().detail).toMatchObject({ phase: "ready", refreshing: true });
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: incremental.requestId,
      messages: [msg(7, "seven"), msg(8, "eight"), msg(9, "after a gap")],
      latestSeq: 9,
      page: page("snap-2", 9),
    });
    detail = f.browser().detail!;
    expect(detail).toMatchObject({
      phase: "ready",
      refreshing: false,
      throughSeq: 9,
      newerAvailable: false,
    });
    expect(detail.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Live output of the viewed room is not unread; another room's is.
    await f.send({ type: "room.message", roomId: "b", msg: msg(1, "elsewhere") });
    expect(f.browser().list.rooms.find((item) => item.roomId === "a")?.unreadCount).toBe(0);
    expect(f.browser().list.rooms.find((item) => item.roomId === "b")?.unreadCount).toBe(1);

    expectReadOnly(f.frames().slice(before));
    const app = f.hook.result.current;
    expect(app.activeRoomId).toBeUndefined();
    expect(app.chat.items).toEqual([]);
    expect(app.notice).toBeUndefined();
    await f.hook.unmount();
  });

  test("a long room is read as a bounded newest window", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({ type: "room.list.ok", rooms: [room("a")] });
    await f.run(() => f.browser().open("a"));
    const probe = f.lastHistory();
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: probe.requestId,
      messages: [msg(1, "oldest")],
      latestSeq: 5_000,
      page: page("snap-1", 5_000, "cursor-old"),
    });
    const tail = f.lastHistory();
    expect(tail).toMatchObject({ roomId: "a", sinceSeq: 4_000, page: true });
    expect(tail.cursor).toBeUndefined();
    const messages = Array.from({ length: 200 }, (_, index) => msg(4_001 + index, `m${index}`));
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: tail.requestId,
      messages,
      latestSeq: 5_000,
      page: page("snap-2", 4_200),
    });
    expect(f.browser().detail).toMatchObject({
      phase: "ready",
      throughSeq: 4_200,
      omittedBefore: 4_000,
    });
    expect(f.browser().detail?.entries).toHaveLength(200);
    await f.hook.unmount();
  });

  test("errors, unsupported Hosts and late replies stay inside the browser", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({ type: "room.list.ok", rooms: [room("a")] });
    const before = f.frames().length;
    await f.run(() => f.browser().open("a"));
    const failed = f.lastHistory();
    await f.send({
      type: "room.error",
      roomId: "a",
      requestId: failed.requestId,
      message: "disk unavailable",
    });
    expect(f.browser().detail).toMatchObject({ phase: "error", error: "disk unavailable" });
    expect(f.hook.result.current.notice).toBeUndefined();

    await f.run(() => f.browser().refresh());
    const retry = f.lastHistory();
    expect(retry.requestId).not.toBe(failed.requestId);
    expect(retry).toMatchObject({ sinceSeq: 0 });
    // A late answer to the failed request is swallowed, not applied.
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: failed.requestId,
      messages: [msg(1, "stale")],
      latestSeq: 1,
      page: page("snap-stale", 1),
    });
    expect(f.browser().detail).toMatchObject({ phase: "loading", entries: [] });
    // A Host that ignores `page` answers without a page: unsupported, not empty.
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: retry.requestId,
      messages: [msg(1, "flat")],
      latestSeq: 1,
    });
    expect(f.browser().detail).toMatchObject({ phase: "unsupported", entries: [] });
    expect(f.browser().detail?.error).toBeString();

    await f.run(() => f.browser().refresh());
    const third = f.lastHistory();
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: third.requestId,
      messages: [msg(2, "gap")],
      latestSeq: 2,
      page: page("snap-3", 2),
    });
    expect(f.browser().detail).toMatchObject({ phase: "error", entries: [] });
    expect(f.browser().detail?.error).toContain("sequence gap");
    expect(f.hook.result.current.notice).toBeUndefined();
    expectReadOnly(f.frames().slice(before));
    await f.hook.unmount();
  });

  test("switching, closing, catalog removal and turning the feature off discard stale reads", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({ type: "room.list.ok", rooms: [room("a"), room("b")] });
    await f.run(() => f.browser().open("a"));
    const readA = f.lastHistory();
    await f.run(() => f.browser().open("b"));
    const readB = f.lastHistory();
    expect(readB).toMatchObject({ roomId: "b" });
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: readA.requestId,
      messages: [msg(1, "from a")],
      latestSeq: 1,
      page: page("snap-a", 1),
    });
    expect(f.browser().detail).toMatchObject({ roomId: "b", phase: "loading", entries: [] });
    await f.send({
      type: "room.history.ok",
      roomId: "b",
      requestId: readB.requestId,
      messages: [msg(1, "from b")],
      latestSeq: 1,
      page: page("snap-b", 1),
    });
    expect(f.browser().detail?.entries).toMatchObject([{ text: "from b" }]);
    // A live message for the other room never lands in this detail.
    await f.send({ type: "room.message", roomId: "a", msg: msg(2, "a live") });
    expect(f.browser().detail?.entries).toHaveLength(1);

    await f.run(() => f.browser().refresh());
    const pending = f.lastHistory();
    await f.run(() => f.browser().close());
    expect(f.browser().detail).toBeUndefined();
    await f.send({
      type: "room.history.ok",
      roomId: "b",
      requestId: pending.requestId,
      messages: [msg(2, "late")],
      latestSeq: 2,
      page: page("snap-late", 2),
    });
    expect(f.browser().detail).toBeUndefined();

    await f.run(() => f.browser().open("a"));
    const removedRead = f.lastHistory();
    await f.send({ type: "room.list.ok", rooms: [room("b")] });
    expect(f.browser().detail).toMatchObject({ roomId: "a", phase: "removed", entries: [] });
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: removedRead.requestId,
      messages: [msg(1, "removed late")],
      latestSeq: 1,
      page: page("snap-removed", 1),
    });
    expect(f.browser().detail).toMatchObject({ phase: "removed", entries: [] });

    await f.run(() => f.browser().open("b"));
    const offRead = f.lastHistory();
    const sentBeforeOff = f.frames().length;
    await f.setOptions({ externalCliSessions: false });
    expect(f.hook.result.current.roomBrowser).toBeUndefined();
    await f.send({
      type: "room.history.ok",
      roomId: "b",
      requestId: offRead.requestId,
      messages: [msg(1, "after off")],
      latestSeq: 1,
      page: page("snap-off", 1),
    });
    expect(f.hook.result.current.chat.items).toEqual([]);
    // Turning it off re-runs only the existing connect reads (the project list).
    expect(
      f
        .frames()
        .slice(sentBeforeOff)
        .map((frame) => frame.type),
    ).toEqual(["room.projects"]);

    await f.setOptions({ externalCliSessions: false, roomBrowser: true });
    expect(f.browser().detail).toBeUndefined();
    expect(f.browser().list).toMatchObject({ status: "loading", rooms: [] });
    expect(f.frames().slice(sentBeforeOff)).toEqual([
      { type: "room.projects" },
      { type: "room.list", includePendingApprovals: true },
      { type: "room.projects" },
    ]);
    expect(f.hook.result.current.notice).toBeUndefined();
    await f.hook.unmount();
  });

  test("a reconnect resumes after the catalog confirms the room; another computer clears it", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    await f.authenticate("host-a");
    await f.send({ type: "room.list.ok", rooms: [room("a", { pendingApprovalIds: ["ask"] })] });
    await f.run(() => f.browser().open("a"));
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: f.lastHistory().requestId,
      messages: [msg(1, "one"), msg(2, "two")],
      latestSeq: 2,
      page: page("snap-1", 2),
    });
    await f.run(() => f.browser().refresh());
    const interrupted = f.lastHistory();

    await f.reconnect("host-a");
    // Verified content stays; nothing is read before the catalog is back.
    expect(f.browser().detail).toMatchObject({
      phase: "loading",
      refreshing: true,
      stale: true,
      throughSeq: 2,
    });
    expect(f.browser().detail?.entries).toHaveLength(2);
    expect(f.browser().list).toMatchObject({ status: "loading", stale: true });
    expect(f.browser().list.rooms[0]?.pendingApprovals).toEqual({ known: false });
    expect(f.historyRequests()).toEqual([]);
    expect(f.frames().filter((frame) => frame.type === "room.list")).toHaveLength(1);

    await f.send({ type: "room.list.ok", rooms: [room("a")] });
    const resumed = f.lastHistory();
    expect(resumed).toMatchObject({ roomId: "a", sinceSeq: 2, page: true });
    expect(resumed.requestId).not.toBe(interrupted.requestId);
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: interrupted.requestId,
      messages: [msg(3, "previous connection")],
      latestSeq: 3,
      page: page("snap-old", 3),
    });
    expect(f.browser().detail?.entries).toHaveLength(2);
    await f.send({
      type: "room.history.ok",
      roomId: "a",
      requestId: resumed.requestId,
      messages: [msg(3, "three")],
      latestSeq: 3,
      page: page("snap-2", 3),
    });
    expect(f.browser().detail?.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);

    await f.reconnect("host-b");
    expect(f.browser().detail).toBeUndefined();
    expect(f.browser().list).toMatchObject({ status: "loading", rooms: [], stale: false });
    await f.hook.unmount();
  });

  for (const present of [true, false])
    test(`a drop goes offline at once and reconnect intents wait for the catalog (room ${present ? "kept" : "removed"})`, async () => {
      const f = await mount({ externalCliSessions: false, roomBrowser: true });
      await f.authenticate("host-a");
      // Two rooms with the same name and kind, told apart only by id.
      const twins = () => [
        room("twin-1", { name: "Same", pendingApprovalIds: ["ask"] }),
        room("twin-2", { name: "Same", lastActiveAt: 9 }),
      ];
      await f.send({ type: "room.list.ok", rooms: twins() });
      expect(f.browser().list.rooms.map((item) => [item.roomId, item.duplicateName])).toEqual([
        ["twin-1", true],
        ["twin-2", true],
      ]);
      await f.run(() => f.browser().open("twin-1"));
      await f.send({
        type: "room.history.ok",
        roomId: "twin-1",
        requestId: f.lastHistory().requestId,
        messages: [msg(1, "one"), msg(2, "two")],
        latestSeq: 2,
        page: page("snap-1", 2),
      });
      const shown = f.lastHistory();

      await act(async () => {
        f.ws.close();
        await flushMicrotasks();
      });
      expect(f.browser().detail).toMatchObject({
        roomId: "twin-1",
        phase: "offline",
        stale: true,
        throughSeq: 2,
      });
      expect(f.browser().detail?.entries.map((entry) => entry.seq)).toEqual([1, 2]);
      expect(f.browser().list).toMatchObject({ status: "idle", stale: true });
      expect(f.browser().list.rooms[0]?.pendingApprovals).toEqual({ known: false });

      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const next = FakeWebSocket.instances.at(-1)!;
      await act(async () => {
        next.open();
        next.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          host: { environmentId: "host-a", name: "host-a" },
        });
        await flushMicrotasks();
      });
      const frames = () => next.sent.map((line) => JSON.parse(line));
      const reads = () => frames().filter((frame) => frame.type === "room.history");
      await act(async () => {
        f.browser().refresh();
        f.browser().open("twin-2");
        f.browser().refresh();
        // Live output and a reply to the dropped connection's read before the catalog.
        next.message({ type: "room.message", roomId: "twin-2", msg: msg(1, "early") });
        next.message({
          type: "room.history.ok",
          roomId: "twin-1",
          requestId: shown.requestId,
          messages: [msg(3, "old")],
          latestSeq: 3,
          page: page("snap-old", 3),
        });
        await flushMicrotasks();
      });
      expect(reads()).toEqual([]);
      expect(f.browser().detail).toMatchObject({ roomId: "twin-2", stale: true, entries: [] });

      await act(async () => {
        next.message({ type: "room.list.ok", rooms: present ? twins() : [twins()[0]] });
        await flushMicrotasks();
      });
      if (present) {
        expect(reads()).toHaveLength(1);
        expect(reads()[0]).toMatchObject({ roomId: "twin-2", sinceSeq: 0, page: true });
        await act(async () => {
          next.message({
            type: "room.history.ok",
            roomId: "twin-2",
            requestId: reads()[0].requestId,
            messages: [msg(1, "early")],
            latestSeq: 1,
            page: page("snap-2", 1),
          });
          await flushMicrotasks();
        });
        expect(f.browser().detail).toMatchObject({
          roomId: "twin-2",
          phase: "ready",
          stale: false,
        });
        expect(f.browser().detail?.entries).toMatchObject([{ seq: 1, text: "early" }]);
      } else {
        expect(reads()).toEqual([]);
        expect(f.browser().detail).toMatchObject({
          roomId: "twin-2",
          phase: "removed",
          entries: [],
        });
      }
      expect(
        f.browser().list.rooms.find((item) => item.roomId === "twin-1")?.pendingApprovals,
      ).toMatchObject({ known: true, count: 1 });
      expectReadOnly(
        frames().filter(
          (frame) => frame.type.startsWith("room.") && frame.type !== "room.projects",
        ),
      );
      const app = f.hook.result.current;
      expect(app.activeRoomId).toBeUndefined();
      expect(app.chat.items).toEqual([]);
      expect(app.notice).toBeUndefined();
      await f.hook.unmount();
    });

  test("browsing the bound CLI room leaves its conversation, catch-up and approvals alone", async () => {
    const f = await mount({ roomBrowser: true });
    await f.authenticate("host-a");
    await f.send(
      { type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] },
      { type: "room.list.ok", rooms: [room("room-1"), room("room-2", { kind: "codex" })] },
    );
    await f.run(() => {
      f.hook.result.current.selectProject("/repo");
      f.hook.result.current.openCcSession("thread-1", "/repo", "default");
    });
    await f.send(
      { type: "ccRoom.opened", roomId: "room-1", sessionId: "thread-1", status: "running" },
      {
        type: "ccRoom.transcriptSubscribed",
        roomId: "room-1",
        sessionId: "thread-1",
        active: true,
        messages: [{ role: "user", text: "initial" }],
        hasMore: false,
        totalCount: 1,
        roomCursor: 5,
      },
    );
    const catchup = f.historyRequests().find((frame) => frame.requestId === "room-history:1");
    expect(catchup).toBeDefined();
    const before = f.frames().length;

    await f.run(() => f.browser().open("room-1"));
    const browse = f.lastHistory();
    expect(browse.requestId).toStartWith("room-browser:");
    await f.send(
      {
        type: "room.history.ok",
        roomId: "room-1",
        requestId: browse.requestId,
        messages: [1, 2, 3, 4, 5, 6].map((seq) => msg(seq, `browse ${seq}`)),
        latestSeq: 6,
        page: page("snap-browse", 6),
      },
      {
        type: "room.history.ok",
        roomId: "room-1",
        requestId: "room-history:1",
        messages: [msg(6, "chat six")],
        latestSeq: 6,
        page: page("snap-chat", 6),
      },
      { type: "room.message", roomId: "room-1", msg: msg(7, "both see seven") },
      {
        type: "ccRoom.approvalRequest",
        roomId: "room-1",
        req: { requestId: "ask", toolName: "Bash" },
      },
    );
    const app = f.hook.result.current;
    expect(app.activeRoomId).toBe("room-1");
    expect(app.chat.items.map((item) => ("text" in item ? item.text : item.kind))).toEqual([
      "initial",
      "chat six",
      "both see seven",
    ]);
    expect(f.browser().detail?.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(f.browser().detail?.entries.at(-1)).toMatchObject({ text: "both see seven" });
    expect(app.approvals.map((approval) => approval.requestId)).toContain("ask");

    await f.run(() => f.browser().open("room-2"));
    const errored = f.lastHistory();
    await f.send({
      type: "room.error",
      roomId: "room-2",
      requestId: errored.requestId,
      message: "browse failed",
    });
    expect(f.hook.result.current.notice).toBeUndefined();
    expect(f.hook.result.current.activeRoomId).toBe("room-1");
    await f.run(() => f.browser().close());
    expect(f.hook.result.current.activeRoomId).toBe("room-1");
    expect(f.hook.result.current.chat.items).toHaveLength(3);
    expectReadOnly(f.frames().slice(before));
    await f.hook.unmount();
  });
});

/**
 * A relay session renews proactively: the replacement socket authenticates
 * before the old one is retired, so status never leaves "online" and only the
 * connection generation changes. Real useRemoteApp + useRemoteSocket; the relay,
 * the renewal timer and the catalog timeout are synthetic callbacks fired here.
 */
describe("useRemoteApp read-only room browser across same-pairing connection changes", () => {
  const HOST = "00000000-0000-4000-8000-0000000000aa";
  const OTHER_HOST = "00000000-0000-4000-8000-0000000000bb";
  const identity = (device = "phone", host: string | null = HOST) => ({
    device: { id: device, name: "Phone" },
    ...(host ? { host: { name: "Mac", environmentId: host } } : {}),
  });
  type Action =
    | "resume"
    | "duplicate-catalog"
    | "removed"
    | "close"
    | "disable"
    | "list-retry"
    | "again"
    | "other-device"
    | "other-computer";

  async function relay(view: "first-page" | "ready", initialHost: string | null = HOST) {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const now = 1_800_000_000_000;
    const nativeSet = globalThis.setTimeout;
    const nativeClear = globalThis.clearTimeout;
    let renew: (() => void) | undefined;
    const listTimeouts = new Map<number, () => void>();
    let fakeId = -10_000;
    const restores = [
      defineTestProperty(Date, "now", { value: () => now }),
      defineTestProperty(globalThis, "setTimeout", {
        value: (run: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
          if (ms === 240_000) {
            renew = () => run(...args);
            return -1;
          }
          if (ms === ROOM_BROWSER_LIST_TIMEOUT_MS) {
            const id = fakeId--;
            listTimeouts.set(id, () => {
              listTimeouts.delete(id);
              run(...args);
            });
            return id;
          }
          return nativeSet(run, ms, ...args);
        },
      }),
      defineTestProperty(globalThis, "clearTimeout", {
        value: (id: unknown) => {
          if (!listTimeouts.delete(id as number)) nativeClear(id as never);
        },
      }),
    ];
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      if (url === "/__relay/session/resume")
        return Response.json({ handoff: "h".repeat(43), expiresAt: now + 300_000 });
      expect(url).toBe("/api/v1/relay/session");
      return Response.json({
        ...(options?.method === "POST" ? {} : { active: true }),
        deviceId: "phone",
        secretHash: "a".repeat(43),
        expiresAt: now + 300_000,
      });
    }) as typeof fetch;
    let options: RemoteAppOptions = { externalCliSessions: false, roomBrowser: true };
    const statuses: string[] = [];
    const hook = await renderHook(() => {
      const app = useRemoteApp(options);
      statuses.push(app.status);
      return app;
    });
    const run = (fn: () => unknown) =>
      act(async () => {
        fn();
        for (let i = 0; i < 6; i++) await flushMicrotasks();
      });
    const frames = (ws: FakeWebSocket, type?: string) =>
      ws.sent.map((line) => JSON.parse(line)).filter((frame) => !type || frame.type === type);
    const auth = (ws: FakeWebSocket, id = identity()) =>
      run(() => {
        ws.open();
        ws.message({ type: "auth.ok", ...id });
      });
    const catalog = (ws: FakeWebSocket, rooms = [room("r"), room("twin", { name: "Fixture" })]) =>
      run(() => ws.message({ type: "room.list.ok", rooms }));
    const answer = (ws: FakeWebSocket, request: { requestId: string }, seq: number) =>
      run(() =>
        ws.message({
          type: "room.history.ok",
          roomId: "r",
          requestId: request.requestId,
          messages: [msg(seq, `m${seq}`)],
          latestSeq: seq,
          page: page(`snap${seq}`, seq),
        }),
      );
    // Wait for the account session lookup before the first socket exists.
    await run(() => undefined);
    const old = FakeWebSocket.instances[0]!;
    await auth(old, identity("phone", initialHost));
    expect(frames(old, "room.list")).toHaveLength(1);
    await catalog(old);
    await run(() => hook.result.current.roomBrowser!.open("r"));
    const first = frames(old, "room.history")[0]!;
    expect(first).toMatchObject({ roomId: "r", sinceSeq: 0 });
    if (view === "ready") await answer(old, first, 1);
    return {
      hook,
      old,
      first,
      run,
      frames,
      auth,
      catalog,
      answer,
      statuses,
      browser: () => hook.result.current.roomBrowser,
      renew: async () => {
        await run(() => renew!());
        return FakeWebSocket.instances.at(-1)!;
      },
      fireListTimeout: () => run(() => [...listTimeouts.values()].at(-1)!()),
      listTimeoutsPending: () => listTimeouts.size,
      setOptions: async (next: RemoteAppOptions) => {
        options = next;
        await hook.rerender();
      },
      cleanup: async () => {
        await hook.unmount();
        for (const restore of restores.reverse()) restore();
      },
    };
  }

  /** No frame other than reads may reach any connection. */
  const expectNoWrites = (sockets: FakeWebSocket[]) => {
    for (const ws of sockets)
      for (const frame of ws.sent.map((line) => JSON.parse(line)))
        expect(String(frame.type)).not.toMatch(
          /^(room\.(open|close|send|create)|ccRoom\.|chat\.|terminal\.|approval)/,
        );
  };

  for (const view of ["first-page", "ready"] as const)
    for (const action of [
      "resume",
      "duplicate-catalog",
      "removed",
      "close",
      "disable",
      "list-retry",
      "again",
      "other-device",
      "other-computer",
    ] satisfies Action[])
      test(`renewal handoff, ${view}, ${action}`, async () => {
        const f = await relay(view);
        try {
          f.statuses.length = 0;
          const next = await f.renew();
          expect(next).not.toBe(f.old);
          const changesIdentity = action === "other-device" || action === "other-computer";
          await f.auth(
            next,
            action === "other-device"
              ? identity("tablet")
              : action === "other-computer"
                ? identity("phone", OTHER_HOST)
                : identity(),
          );
          expect(new Set(f.statuses)).toEqual(new Set(["online"]));
          // The new connection asks for the catalog exactly once, and nothing else is read.
          expect(f.frames(next, "room.list")).toEqual([
            { type: "room.list", includePendingApprovals: true },
          ]);
          expect(f.frames(next, "room.history")).toEqual([]);
          if (changesIdentity) {
            expect(f.browser()!.detail).toBeUndefined();
            expect(f.browser()!.list).toMatchObject({ status: "loading", rooms: [] });
          } else {
            // Verified entries stay, marked past; a first page still waits, also marked.
            expect(f.browser()!.detail).toMatchObject({
              roomId: "r",
              stale: true,
              entries: view === "ready" ? [{ seq: 1 }] : [],
            });
            expect(f.browser()!.list.stale).toBe(true);
          }
          // Live output before the catalog is not folded into unconfirmed content.
          await f.run(() =>
            next.message({ type: "room.message", roomId: "r", msg: msg(2, "early") }),
          );
          if (!changesIdentity)
            expect(f.browser()!.detail?.entries).toHaveLength(view === "ready" ? 1 : 0);
          // Manual refresh and the old connection's late page cannot read early either.
          await f.run(() => f.browser()!.refresh());
          await f.answer(f.old, f.first, 1);
          await f.run(() => f.old.message({ type: "room.list.ok", rooms: [room("r")] }));
          expect(f.frames(next, "room.history")).toEqual([]);

          let active = next;
          if (action === "close") await f.run(() => f.browser()!.close());
          if (action === "disable") await f.setOptions({ externalCliSessions: false });
          if (action === "again") {
            active = await f.renew();
            await f.auth(active);
            expect(f.frames(active, "room.list")).toHaveLength(1);
            await f.catalog(next); // the superseded connection's catalog
            expect(f.frames(next, "room.history")).toEqual([]);
            expect(f.frames(active, "room.history")).toEqual([]);
          }
          if (action === "list-retry") {
            await f.fireListTimeout();
            expect(f.browser()!.list.status).toBe("error");
            expect(f.browser()!.detail).toMatchObject({ stale: true });
            expect(f.frames(next, "room.history")).toEqual([]);
            await f.run(() => f.browser()!.refreshList());
            expect(f.frames(next, "room.list")).toHaveLength(2);
          }
          if (action === "removed")
            await f.run(() => active.message({ type: "room.list.ok", rooms: [room("twin")] }));
          else {
            await f.catalog(active);
            if (action === "duplicate-catalog") await f.catalog(active);
          }
          const reads = f.frames(active, "room.history");
          if (["removed", "close", "disable", "other-device", "other-computer"].includes(action)) {
            expect(reads).toEqual([]);
            if (action === "removed")
              expect(f.browser()!.detail).toMatchObject({ phase: "removed", entries: [] });
            else if (action === "disable")
              expect(f.hook.result.current.roomBrowser).toBeUndefined();
            else expect(f.browser()!.detail).toBeUndefined();
          } else {
            expect(reads).toHaveLength(1);
            expect(reads[0]).toMatchObject({
              roomId: "r",
              page: true,
              sinceSeq: view === "ready" ? 1 : 0,
            });
            await f.answer(active, reads[0], view === "ready" ? 2 : 1);
            expect(f.browser()!.detail).toMatchObject({
              phase: "ready",
              stale: false,
              refreshing: false,
              throughSeq: view === "ready" ? 2 : 1,
            });
            expect(f.browser()!.detail?.entries.map((entry) => entry.seq)).toEqual(
              view === "ready" ? [1, 2] : [1],
            );
            // Same connection: a manual refresh now reads at once, from the verified seq.
            await f.run(() => f.browser()!.refresh());
            expect(f.frames(active, "room.history")).toHaveLength(2);
            expect(f.frames(active, "room.history").at(-1)).toMatchObject({
              sinceSeq: view === "ready" ? 2 : 1,
            });
          }
          if (action === "disable") expect(f.listTimeoutsPending()).toBe(0);
          expectNoWrites(FakeWebSocket.instances);
          expect(f.hook.result.current.activeRoomId).toBeUndefined();
          expect(f.hook.result.current.chat.items).toEqual([]);
          expect(f.hook.result.current.notice).toBeUndefined();
        } finally {
          await f.cleanup();
        }
      });

  for (const view of ["first-page", "ready"] as const)
    test(`an ordinary drop and reconnect still resumes once (${view})`, async () => {
      const f = await relay(view);
      try {
        await f.run(() => f.old.close());
        expect(f.browser()!.detail).toMatchObject({
          phase: "offline",
          stale: true,
        });
        const next = await (async () => {
          await f.run(() => window.dispatchEvent(new Event("online")));
          return FakeWebSocket.instances.at(-1)!;
        })();
        expect(next).not.toBe(f.old);
        await f.auth(next);
        expect(f.frames(next, "room.list")).toHaveLength(1);
        expect(f.frames(next, "room.history")).toEqual([]);
        await f.catalog(next);
        const reads = f.frames(next, "room.history");
        expect(reads).toHaveLength(1);
        expect(reads[0]).toMatchObject({ sinceSeq: view === "ready" ? 1 : 0 });
        await f.answer(next, reads[0], view === "ready" ? 2 : 1);
        expect(f.browser()!.detail).toMatchObject({ phase: "ready", stale: false });
        expectNoWrites(FakeWebSocket.instances);
      } finally {
        await f.cleanup();
      }
    });

  test("a client whose Host never states its identity starts over on every handoff", async () => {
    const f = await relay("ready", null);
    try {
      const next = await f.renew();
      await f.auth(next, identity("phone", null));
      expect(f.frames(next, "room.list")).toHaveLength(1);
      expect(f.browser()!.detail).toBeUndefined();
      await f.catalog(next);
      expect(f.frames(next, "room.history")).toEqual([]);
      expect(f.browser()!.list).toMatchObject({ status: "ready", stale: false });
      expect(f.browser()!.list.rooms.map((item) => item.roomId)).toEqual(["r", "twin"]);
    } finally {
      await f.cleanup();
    }
  });

  test("with the browser off, a handoff sends no room catalog", async () => {
    setupBrowser();
    const f = await relay("ready");
    try {
      await f.setOptions({ externalCliSessions: false });
      const next = await f.renew();
      await f.auth(next);
      expect(f.frames(next, "room.list")).toEqual([]);
      expect(f.frames(next, "room.history")).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });
});
