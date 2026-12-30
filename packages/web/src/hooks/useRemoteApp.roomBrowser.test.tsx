import { V3Host, v3HostId, v3Row } from "../test-utils/sessionV3Host";
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp, type RemoteAppOptions } from "./useRemoteApp";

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
        type: "auth.ok", sessionRooms: 1,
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
  return {
    hook,
    frames,
    send,
    authenticate,
    reconnect,
    run,
    setOptions,
    browser,
    get ws() {
      return ws;
    },
  };
}

describe("useRemoteApp read-only room browser", () => {
  test("stays off unless enabled and adds no request to the existing flows", async () => {
    const f = await mount({ externalCliSessions: false });
    await f.authenticate("host-a");
    expect(f.hook.result.current.roomBrowser).toBeUndefined();
    expect(f.frames().map((frame) => frame.type)).not.toContain("session-v2/rooms/list");
    await f.hook.unmount();

    const g = await mount({});
    await g.authenticate("host-a");
    expect(g.hook.result.current.roomBrowser).toBeUndefined();
    expect(g.frames().filter((frame) => frame.type === "session-v2/rooms/list")).toEqual([
      { type: "session-v2/rooms/list", includePendingApprovals: true },
    ]);
    await g.hook.unmount();
  });

  test("the mobile browser keeps one catalog per connection when switching tabs", async () => {
    const options = { externalCliSessions: false, roomBrowser: true, externalRoomApprovals: true };
    const f = await mount(options);
    const counts = () =>
      ["session-v2/rooms/list", "session-v2/rooms/projects"].map(
        (type) => f.frames().filter((frame) => frame.type === type).length,
      );
    try {
      await f.authenticate("host-a");
      await f.send({ type: "session-v2/rooms/list/ok", rooms: [room("cli")] });
      for (const externalCliSessions of [true, false, true, false])
        await f.setOptions({ ...options, externalCliSessions });
      expect(counts()).toEqual([1, 1]);
      expect(f.browser().list.status).toBe("ready");
      await f.reconnect("host-a");
      expect(counts()).toEqual([1, 1]);
      expect(f.browser().list.status).toBe("loading");
    } finally {
      await f.hook.unmount();
    }
  });

  test("lists Claude Code and Codex rooms without CLI scanning and only shows confirmed approvals", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    expect(f.browser().list.status).toBe("idle");
    await f.authenticate("host-a");
    expect(f.frames().filter((frame) => frame.type === "session-v2/rooms/list")).toEqual([
      { type: "session-v2/rooms/list", includePendingApprovals: true },
    ]);
    expect(f.frames().some((frame) => String(frame.type).startsWith("session-v2/rooms/cli/"))).toBe(false);
    expect(f.browser().list.status).toBe("loading");

    await f.send(
      {
        type: "session-v2/rooms/projects/ok",
        projects: [{ id: "project-repo", path: "/repo", name: "Repo" }],
      },
      {
        type: "session-v2/rooms/list/ok",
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
      type: "session-v2/rooms/list/ok",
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
      { type: "session-v2/rooms/cli/approvalRequest", roomId: "cc-old", req: { requestId: "ask-3" } },
      { type: "session-v2/rooms/cli/approvalRequest", roomId: "cc-new", req: { requestId: "ask-4" } },
      { type: "session-v2/rooms/cli/approvalResolved", roomId: "cc-waiting", requestId: "ask-1" },
      { type: "session-v2/rooms/closed", roomId: "codex-observe" },
    );
    const live = f.browser().list.rooms;
    expect(live.find((item) => item.roomId === "cc-old")).toMatchObject({
      pendingApprovals: { known: true, count: 1, requestIds: ["ask-3"] },
    });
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
      type: "session-v2/rooms/list/ok",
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


  test("a read-only detail follows its room through v3 and drops stale reads on removal", async () => {
    const f = await mount({ externalCliSessions: false, roomBrowser: true });
    const host = new V3Host(f.ws, true);
    host.rows = [v3Row("room-cc", {origin:"cli-room", runtime:"claude-code"})];
    try {
      await f.authenticate("host-a");
      await f.send({type:"auth.ok",sessionRooms:1, device:{id:"device-1"}, sessionReadHostId:v3HostId,host:{environmentId:"host-a"}});
      await act(async () => { await host.drain(flushMicrotasks); });
      await f.send({type:"session-v2/rooms/list/ok",rooms:[room("cc")]});
      await f.run(() => f.browser().open("cc"));
      await act(async () => { await host.drain(flushMicrotasks); });
      expect(host.reads("session-v2/sessions/open")[0]?.params.sessionId).toBe("room-cc");
      expect(f.browser().read?.selection).toMatchObject({sessionId:"room-cc", phase:"ready"});
      expect(f.hook.result.current.activeRoomId).toBeUndefined();
      expect(f.frames().some(e=> e.type === "session.select" || e.type === "session-v2/rooms/cli/openSession")).toBe(false);
      await f.send({type:"session-v2/rooms/list/ok",rooms:[]});
      expect(f.browser().detail?.phase).toBe("removed");
      expect(f.browser().read).toBeUndefined();
    } finally {await f.hook.unmount();}
  });
});
