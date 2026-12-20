import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
} from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp } from "./useRemoteApp";
import { SessionApprovalBadges, useSessionApprovalBadges } from "./useSessionApprovalBadges";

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

function defineTestProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): () => void {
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

const hostId = "00000000-0000-4000-8000-000000000001";
const otherHostId = "00000000-0000-4000-8000-000000000002";
const projectId = "fixture-project";
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const legacyRow = (id: string, awaitingApproval?: boolean) => ({
  id,
  cwd: "/fixture",
  title: id,
  updatedAt: 1,
  origin: "desktop",
  ...(awaitingApproval ? { awaitingApproval } : {}),
});
const workRow = (sessionId: string, host = hostId) => ({
  hostId: host,
  projectId,
  sessionId,
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: sessionId,
  titleSource: "custom",
  createdAt: 10,
  lastActivityAt: 10,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
});
const request = (
  sessionId: string,
  requestId: string,
  toolName = "Bash",
  extra: Record<string, unknown> = {},
) => ({
  jsonrpc: "2.0",
  method: "agent/approvalRequest",
  params: {
    sessionId,
    requestId,
    request: {
      toolName,
      description: "fixture",
      args: toolName === "__ask_user__" ? { question: "Which?" } : { command: "true" },
      riskLevel: "low",
    },
    ...extra,
  },
});

async function mount() {
  setupBrowser();
  const hook = await renderHook(() =>
    useRemoteApp({ workSessionV2: true, sessionCatalog: "all", externalCliSessions: false }),
  );
  let ws = FakeWebSocket.instances[0]!;
  const events = () => ws.sent.map((line) => JSON.parse(line));
  const lists = () => events().filter((event) => event.type === "session.list" && event.requestId);
  const latestList = () => lists().at(-1)!;
  const v2 = (method: string) => events().filter((event) => event.method === method);
  const send = async (...payloads: unknown[]) =>
    act(async () => {
      for (const payload of payloads) ws.message(payload);
      await settle();
      await flushMicrotasks();
    });
  const authenticate = async (readHost = hostId, deviceId = "device-1") =>
    act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: deviceId, name: "Phone" },
        sessionReadHostId: readHost,
        workAttachmentUploads: 1,
      });
      await settle();
    });
  /**
   * Answers the Session v3 handshake and every directory read it leads to, so
   * `workRows` become listed rows. A resumed connection may ask for the known
   * project's sessions before the project list, so pending reads are answered
   * in whatever order the client sent them.
   */
  const directory = async (
    workRows: ReturnType<typeof workRow>[],
    host = hostId,
    /** Reread the directory on the established handshake instead of answering it. */
    reread = false,
  ) => {
    const answered = new Set<string>();
    const reply = (event: { requestId: string }, result: unknown) => {
      answered.add(event.requestId);
      ws.message({ type: "session.v2.reply", requestId: event.requestId, result });
    };
    const pending = () =>
      events().filter(
        (event) =>
          event.type === "session.v2.read" &&
          !answered.has(event.requestId) &&
          (event.method === "session-v2/projects/list" ||
            event.method === "session-v2/sessions/list"),
      );
    if (reread)
      await act(async () => {
        hook.result.current.refreshSessions();
        await settle();
      });
    await act(async () => {
      if (!reread)
        reply(
          v2("initialize").at(-1),
          sessionHostInitialize(
            3,
            host,
            { inputReceipts: true, ordinaryInput: true },
            sessionHistoryReadMethods,
            { push: false },
            false,
          ),
        );
      await settle();
      for (let event = pending()[0]; event; event = pending()[0]) {
        reply(
          event,
          event.method === "session-v2/projects/list"
            ? { hostId: host, projects: [{ projectId, name: "Fixture" }] }
            : { hostId: host, projectId, directoryVersion: 1, sessions: workRows },
        );
        await settle();
      }
      expect(v2("session-v2/sessions/list").length).toBeGreaterThan(0);
      ws.message({
        type: "room.projects.ok",
        projects: [{ id: projectId, path: "/fixture", name: "Fixture" }],
      });
      await settle();
    });
  };
  const listReply = (
    sessions: ReturnType<typeof legacyRow>[],
    awaitingApprovalSessionIds?: string[],
    extra: Record<string, unknown> = {},
    requestId = latestList().requestId,
  ) => ({
    type: "session.list.ok",
    requestId,
    sessions,
    ...(awaitingApprovalSessionIds ? { awaitingApprovalSessionIds } : {}),
    ...extra,
  });
  /** The phone lists registered Session rows only; legacy rows only feed badges. */
  const listed = () => hook.result.current.sessions.map((session) => session.id).sort();
  const badge = (id: string) =>
    hook.result.current.sessions.find((session) => session.id === id)?.awaitingApproval === true;
  const reconnect = async () => {
    await act(async () => {
      ws.close();
      await flushMicrotasks();
    });
    const closed = ws;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    ws = FakeWebSocket.instances.at(-1)!;
    expect(ws).not.toBe(closed);
  };
  return {
    hook,
    authenticate,
    directory,
    listReply,
    send,
    lists,
    latestList,
    listed,
    badge,
    reconnect,
  };
}

describe("useRemoteApp approval badges across both session catalogs", () => {
  test("one waiting snapshot badges a registered row the legacy page omits", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      expect(f.latestList().legacyOnly).toBe(true);
      await f.send(f.listReply([legacyRow("old-a", true)], ["old-a", "v2-b"]));
      // The legacy page never adds rows: only the registered directory is listed.
      expect(f.listed()).toEqual(["v2-b"]);
      expect(f.badge("v2-b")).toBe(true);
      // A list badge is not an actionable approval card.
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("the snapshot also applies when the registered directory arrives after it", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(false);
      await f.directory([workRow("v2-b")]);
      expect(f.badge("v2-b")).toBe(true);
      expect(f.badge("old-a")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a later page's complete set updates rows from every page and catalog", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { nextCursor: "page-2" }));
      expect(f.badge("v2-b")).toBe(false);
      await act(async () => {
        f.hook.result.current.loadMoreSessions!();
        await flushMicrotasks();
      });
      expect(f.latestList().cursor).toBe("page-2");
      await f.send(f.listReply([legacyRow("old-c")], ["v2-b", "old-a"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.listed()).toEqual(["v2-b"]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a reply to a superseded list request cannot change the badges", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], []));
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      const superseded = f.latestList().requestId;
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"], {}, superseded));
      expect(f.badge("v2-b")).toBe(false);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("requests outside the current session badge their rows without becoming cards", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b"), workRow("v2-c"), workRow("v2-d")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      expect(f.hook.result.current.activeSessionId).toBe("old-a");
      await f.send(
        request("v2-b", "approve-b"),
        request("v2-c", "question-c", "__ask_user__"),
        // Host-internal loopbacks are not requests for a person.
        request("v2-d", "internal-d", "__browser_action__"),
      );
      expect(f.badge("v2-b")).toBe(true);
      expect(f.badge("v2-c")).toBe(true);
      expect(f.badge("v2-d")).toBe(false);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("the Host snapshot overrides a live request seen before it was requested, not after", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b"), workRow("v2-c")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "before"));
      expect(f.badge("v2-b")).toBe(true);
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      // Arrives after the refresh was requested; the reply may predate it.
      await f.send(request("v2-c", "after"));
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.badge("v2-c")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("an expired request never badges and a live deadline retires its badge", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b"), workRow("v2-c")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(
        request("v2-b", "expired", "Bash", { expiresAt: Date.now() - 1_000 }),
        request("v2-c", "soon", "Bash", { expiresAt: Date.now() + 40 }),
      );
      expect(f.badge("v2-b")).toBe(false);
      expect(f.badge("v2-c")).toBe(true);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        await flushMicrotasks();
      });
      expect(f.badge("v2-c")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a resolution elsewhere asks the Host, which keeps another waiting request's badge", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"], { activeSessionId: "old-a" }));
      const before = f.lists().length;
      // Desktop answered one of two requests for B.
      await f.send({ type: "approval.resolved", approvalId: "first", sessionId: "v2-b" });
      expect(f.lists().length).toBe(before + 1);
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      // The worker's own resolution line for the same request asks nothing more.
      await f.send({
        jsonrpc: "2.0",
        method: "agent/approvalResolved",
        params: { sessionId: "v2-b", requestId: "first" },
      });
      expect(f.lists().length).toBe(before + 1);
      await f.send({ type: "approval.resolved", approvalId: "second", sessionId: "v2-b" });
      expect(f.lists().length).toBe(before + 2);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a live request resolved elsewhere drops its badge while another stays", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "one"), request("v2-b", "two"));
      await f.send({ type: "approval.resolved", approvalId: "one", sessionId: "v2-b" });
      expect(f.badge("v2-b")).toBe(true);
      await f.send({ type: "approval.resolved", approvalId: "two", sessionId: "v2-b" });
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a live request the snapshot also reports asks again when it resolves", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      await f.send(request("v2-b", "live"));
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      const before = f.lists().length;
      await f.send({ type: "approval.resolved", approvalId: "live", sessionId: "v2-b" });
      // The snapshot may also count another request for B.
      expect(f.lists().length).toBe(before + 1);
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a resolution during an in-flight list request asks again after its reply", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"], { activeSessionId: "old-a" }));
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      const inFlight = f.lists().length;
      await f.send({ type: "approval.resolved", approvalId: "only", sessionId: "v2-b" });
      expect(f.lists().length).toBe(inFlight);
      // Computed before the resolution: still reports B.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.lists().length).toBe(inFlight + 1);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a lost connection shows no stale badge until the same Host answers again", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a", true)], ["old-a", "v2-b"]));
      expect(f.listed()).toEqual(["v2-b"]);
      expect(f.badge("v2-b")).toBe(true);
      await f.reconnect();
      expect(f.badge("v2-b")).toBe(false);
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      // Rows retained from before the reconnect carry no authority yet.
      expect(f.listed()).toEqual(["v2-b"]);
      expect(f.badge("v2-b")).toBe(false);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.listed()).toEqual(["v2-b"]);
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("another Host never inherits the previous Host's waiting sessions", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a", true)], ["old-a", "v2-b"]));
      await f.reconnect();
      // Another Host is another pairing, so another device identity.
      await f.authenticate(otherHostId, "device-2");
      // The other Host lists an id that collides with the previous Host's row.
      await f.directory([workRow("v2-b", otherHostId), workRow("v2-y", otherHostId)], otherHostId);
      expect(f.hook.result.current.sessions.map((row) => row.id).sort()).toEqual(["v2-b", "v2-y"]);
      expect(f.hook.result.current.sessions.some((row) => row.awaitingApproval)).toBe(false);
      await f.send(f.listReply([legacyRow("other-x")], ["v2-y"]));
      expect(f.badge("v2-y")).toBe(true);
      expect(f.badge("old-a")).toBe(false);
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a complete legacy-only catalog keeps a registered session's unread marker", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      // The Host's directory reports new activity in the background Session.
      await f.directory([{ ...workRow("v2-b"), lastActivityAt: 20 }], hostId, true);
      expect(f.hook.result.current.unreadSessionIds.has("v2-b")).toBe(true);
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.hook.result.current.unreadSessionIds.has("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("useRemoteApp approval badges when a catalog reply is overtaken", () => {
  test("a first reply overtaken by a resolution asks again instead of resurrecting B", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      const first = f.lists().length;
      await f.send(request("v2-b", "early"));
      await f.send({ type: "approval.resolved", approvalId: "early", sessionId: "v2-b" });
      expect(f.badge("v2-b")).toBe(false);
      // Computed before the resolution.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.lists().length).toBe(first + 1);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(first + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("an empty set then a stale reply keeps B only if the fresh set still reports it", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await act(async () => {
        f.hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      const inFlight = f.lists().length;
      await f.send(request("v2-b", "one"));
      await f.send({ type: "approval.resolved", approvalId: "one", sessionId: "v2-b" });
      expect(f.lists().length).toBe(inFlight);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.lists().length).toBe(inFlight + 1);
      // Another request in B still waits: the session-level set keeps the badge.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("one resolution announced by Host and worker in different shapes asks once", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      const first = f.lists().length;
      const routed = { connectionId: "worker-1", generation: 1 };
      await f.send(request("v2-b", "dup", "Bash", routed));
      await f.send(
        { type: "approval.resolved", approvalId: "dup", sessionId: "v2-b", ...routed },
        {
          jsonrpc: "2.0",
          method: "agent/approvalResolved",
          params: { sessionId: "v2-b", requestId: "dup", ...routed },
        },
        { type: "approval.resolved", approvalId: "dup", sessionId: "v2-b" },
      );
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.lists().length).toBe(first + 1);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(first + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a new worker generation reusing a request id is not hidden by the old resolution", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      const gen1 = { connectionId: "worker-1", generation: 1 };
      const gen2 = { connectionId: "worker-1", generation: 2 };
      await f.send(request("v2-b", "same", "Bash", gen1));
      await f.send({ type: "approval.resolved", approvalId: "same", sessionId: "v2-b", ...gen1 });
      expect(f.badge("v2-b")).toBe(false);
      await f.send(request("v2-b", "same", "Bash", gen2));
      expect(f.badge("v2-b")).toBe(true);
      // A repeated announcement for the old generation leaves the new one.
      await f.send({ type: "approval.resolved", approvalId: "same", sessionId: "v2-b", ...gen1 });
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a resolution on a lost connection does not affect the next connection's replies", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(request("v2-b", "old"));
      await f.send({ type: "approval.resolved", approvalId: "old", sessionId: "v2-b" });
      await f.reconnect();
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      const after = f.lists().length;
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.lists().length).toBe(after);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("useSessionApprovalBadges deadlines", () => {
  // The test's own sleeps must not count as timers the hook armed.
  const realTimeout = globalThis.setTimeout;
  const wait = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => realTimeout(resolve, ms));
      await flushMicrotasks();
    });

  /** Counts renders and the timers the hook arms or clears while `watch` is on. */
  async function mountBadges() {
    ensureMiniDom();
    let renders = 0;
    const hook = await renderHook(() => {
      renders += 1;
      return useSessionApprovalBadges(true);
    });
    const armed: { id: unknown; delay: number }[] = [];
    const cleared = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    let watching = false;
    const restoreSet = defineTestProperty(globalThis, "setTimeout", {
      value: ((handler: () => void, delay?: number, ...args: unknown[]) => {
        const id = realSet(handler, delay, ...args);
        if (watching) armed.push({ id, delay: delay ?? 0 });
        return id;
      }) as typeof setTimeout,
      writable: true,
    });
    const restoreClear = defineTestProperty(globalThis, "clearTimeout", {
      value: ((id: Parameters<typeof clearTimeout>[0]) => {
        if (watching) cleared.add(id);
        return realClear(id);
      }) as typeof clearTimeout,
      writable: true,
    });
    const badges = () => hook.result.current[0];
    const badge = (id: string) => badges().project([{ id }])[0]!.awaitingApproval === true;
    const run = (fn: () => void) =>
      act(async () => {
        fn();
        await flushMicrotasks();
      });
    return {
      hook,
      badges,
      badge,
      run,
      renders: () => renders,
      armed,
      cleared,
      watch(on: boolean) {
        watching = on;
        armed.length = 0;
        cleared.clear();
      },
      restore() {
        restoreClear();
        restoreSet();
      },
    };
  }

  test("expiry retires each deadline in turn, then nothing re-renders or re-arms", async () => {
    const b = await mountBadges();
    try {
      await b.run(() => {
        b.badges().connect();
        b.badges().request({ requestId: "soon", sessionId: "B", expiresAt: Date.now() + 40 });
        b.badges().request({ requestId: "later", sessionId: "C", expiresAt: Date.now() + 110 });
      });
      await wait(70);
      expect(b.badge("B")).toBe(false);
      expect(b.badge("C")).toBe(true);
      await wait(80);
      expect(b.badge("C")).toBe(false);
      const renders = b.renders();
      b.watch(true);
      await wait(60);
      expect(b.renders()).toBe(renders);
      expect(b.armed).toEqual([]);
    } finally {
      b.restore();
      await b.hook.unmount();
    }
  });

  test("the same request republished with a later or no deadline keeps its badge", async () => {
    const b = await mountBadges();
    try {
      const route = { requestId: "ask", sessionId: "B" };
      await b.run(() => {
        b.badges().connect();
        b.badges().request({ ...route, expiresAt: Date.now() + 30 });
        b.badges().request({ ...route, expiresAt: Date.now() + 90 });
      });
      await wait(60);
      expect(b.badge("B")).toBe(true);
      // Someone chose to keep waiting: no deadline at all.
      await b.run(() => b.badges().request(route));
      const renders = b.renders();
      b.watch(true);
      await wait(80);
      expect(b.badge("B")).toBe(true);
      expect(b.renders()).toBe(renders);
      expect(b.armed).toEqual([]);
    } finally {
      b.restore();
      await b.hook.unmount();
    }
  });

  test("a deadline beyond the host timer range is re-armed, not fired at once", async () => {
    const b = await mountBadges();
    try {
      b.watch(true);
      await b.run(() => {
        b.badges().connect();
        b.badges().request({
          requestId: "far",
          sessionId: "B",
          expiresAt: Date.now() + 40 * 24 * 60 * 60 * 1000,
        });
      });
      expect(b.armed.length).toBe(1);
      expect(b.armed[0]!.delay).toBe(2_147_483_647);
      const renders = b.renders();
      await wait(40);
      expect(b.badge("B")).toBe(true);
      expect(b.renders()).toBe(renders);
      expect(b.armed.length).toBe(1);
    } finally {
      b.restore();
      await b.hook.unmount();
    }
  });

  test("another connection and unmount cancel a pending deadline", async () => {
    const b = await mountBadges();
    try {
      b.watch(true);
      await b.run(() => {
        b.badges().connect();
        b.badges().request({ requestId: "r", sessionId: "B", expiresAt: Date.now() + 40 });
      });
      const first = b.armed.at(-1)!.id;
      await b.run(() => b.badges().connect());
      expect(b.badge("B")).toBe(false);
      expect(b.cleared.has(first)).toBe(true);
      const renders = b.renders();
      await wait(70);
      expect(b.renders()).toBe(renders);
      await b.run(() =>
        b.badges().request({ requestId: "r2", sessionId: "C", expiresAt: Date.now() + 40 }),
      );
      const second = b.armed.at(-1)!.id;
      await b.hook.unmount();
      expect(b.cleared.has(second)).toBe(true);
    } finally {
      b.restore();
      await b.hook.unmount();
    }
  });
});

describe("useRemoteApp approval badges when a deadline passes during a list request", () => {
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await flushMicrotasks();
    });
  const refresh = (f: Awaited<ReturnType<typeof mount>>) =>
    act(async () => {
      f.hook.result.current.refreshSessions();
      await flushMicrotasks();
    });

  test("a reply that still reports an expired request asks the Host once more", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + 40 }));
      expect(f.badge("v2-b")).toBe(true);
      await refresh(f);
      const inFlight = f.lists().length;
      const stale = f.listReply([legacyRow("old-a")], ["v2-b"]);
      await sleep(90);
      expect(f.badge("v2-b")).toBe(false);
      // Computed before the deadline, delivered after it, with no resolution announced.
      await f.send(stale);
      expect(f.lists().length).toBe(inFlight + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      await sleep(60);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("another request in the same session keeps its badge through the second check", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(
        request("v2-b", "due", "Bash", { expiresAt: Date.now() + 40 }),
        request("v2-b", "stay"),
      );
      await refresh(f);
      const inFlight = f.lists().length;
      const stale = f.listReply([legacyRow("old-a")], ["v2-b"]);
      await sleep(90);
      expect(f.badge("v2-b")).toBe(true);
      await f.send(stale);
      expect(f.lists().length).toBe(inFlight + 1);
      expect(f.badge("v2-b")).toBe(true);
      // The Host still counts "stay": the answer is final, nothing more is asked.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("repeated broadcasts of the expired request still ask only once", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      const deadline = Date.now() + 40;
      await f.send(request("v2-b", "due", "Bash", { expiresAt: deadline }));
      await refresh(f);
      const inFlight = f.lists().length;
      const stale = f.listReply([legacyRow("old-a")], ["v2-b"]);
      await sleep(90);
      const replay = request("v2-b", "due", "Bash", { expiresAt: deadline });
      await f.send(replay, replay);
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(inFlight);
      await f.send(stale);
      expect(f.lists().length).toBe(inFlight + 1);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(inFlight + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a renewed deadline or a new generation reusing the id is not treated as expired", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b"), workRow("v2-c")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      const gen1 = { connectionId: "worker-1", generation: 1 };
      const gen2 = { connectionId: "worker-1", generation: 2 };
      await f.send(
        request("v2-b", "kept", "Bash", { expiresAt: Date.now() + 40 }),
        request("v2-c", "same", "Bash", { ...gen1, expiresAt: Date.now() + 40 }),
      );
      await refresh(f);
      const inFlight = f.lists().length;
      // Someone chose to keep waiting on B before its first deadline.
      await f.send(request("v2-b", "kept", "Bash", { expiresAt: Date.now() + 60_000 }));
      await sleep(90);
      expect(f.badge("v2-b")).toBe(true);
      expect(f.badge("v2-c")).toBe(false);
      await f.send(request("v2-c", "same", "Bash", gen2));
      expect(f.badge("v2-c")).toBe(true);
      // Reports B, whose request was renewed rather than expired, and C's new generation.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.badge("v2-c")).toBe(true);
      expect(f.lists().length).toBe(inFlight);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a deadline that passed before the list was requested asks nothing more", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + 30 }));
      await sleep(70);
      await refresh(f);
      const inFlight = f.lists().length;
      // Newer than the expiry: the Host's answer for B stands.
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.lists().length).toBe(inFlight);
    } finally {
      await f.hook.unmount();
    }
  });

  test("an expiry on a lost connection does not make another Host ask again", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + 40 }));
      await refresh(f);
      await sleep(90);
      await f.reconnect();
      await f.authenticate(otherHostId, "device-2");
      await f.directory([workRow("v2-b", otherHostId)], otherHostId);
      const after = f.lists().length;
      await f.send(f.listReply([legacyRow("other-x")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      expect(f.lists().length).toBe(after);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("SessionApprovalBadges expiry ordering", () => {
  test("a deadline already passed when the reply arrives counts even before its timer ran", () => {
    const tracker = new SessionApprovalBadges();
    tracker.connect();
    const mark = tracker.mark();
    tracker.observeRequest({ requestId: "r", sessionId: "B", expiresAt: 1_000 }, 500);
    // No timer has run; the reply is applied at 2_000, after the deadline.
    expect(tracker.applySnapshot(["B"], mark, 2_000)).toBe(true);
    expect(tracker.badges(2_000)("B")).toBe(true);
    expect(tracker.applySnapshot(["B"], tracker.mark(), 2_100)).toBe(false);
    expect(tracker.nextDeadline()).toBeUndefined();
  });

  test("only replies requested before the expiry ask again, and a reconnect forgets it", () => {
    const tracker = new SessionApprovalBadges();
    tracker.connect();
    tracker.observeRequest({ requestId: "r", sessionId: "B", expiresAt: 1_000 }, 500);
    const before = tracker.mark();
    expect(tracker.expire(1_000)).toBe(true);
    expect(tracker.expire(1_000)).toBe(false);
    const after = tracker.mark();
    expect(tracker.applySnapshot(["C"], before, 1_100)).toBe(false);
    expect(tracker.applySnapshot(["B"], after, 1_200)).toBe(false);
    tracker.observeRequest({ requestId: "r", sessionId: "B", expiresAt: 1_000 }, 500);
    const stale = tracker.mark();
    tracker.expire(1_000);
    tracker.connect();
    expect(tracker.applySnapshot(["B"], stale, 1_300)).toBe(false);
  });
});

describe("useRemoteApp approval badges when a counted request's deadline passes", () => {
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await flushMicrotasks();
    });
  const refresh = (f: Awaited<ReturnType<typeof mount>>) =>
    act(async () => {
      f.hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
  /** B waits with a deadline, and a complete waiting set requested after it counts B. */
  async function counted(extra: unknown[] = [], ms = 60, sessions = [workRow("v2-b")]) {
    const f = await mount();
    await f.authenticate();
    await f.directory(sessions);
    await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
    await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + ms }), ...extra);
    await refresh(f);
    await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
    expect(f.badge("v2-b")).toBe(true);
    return f;
  }

  test("with no later list, the deadline asks the Host once and its empty set clears B", async () => {
    const f = await counted();
    try {
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      // Until the Host answers, the waiting set it sent still stands.
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
      expect(f.hook.result.current.unreadSessionIds.size).toBe(0);
    } finally {
      await f.hook.unmount();
    }
  });

  test("another waiting request in the same session keeps B after the single check", async () => {
    const f = await counted([request("v2-b", "stay")]);
    try {
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a list already in flight is not replaced; its older reply asks once more", async () => {
    const f = await counted([], 100);
    try {
      await refresh(f);
      const inFlight = f.lists().length;
      const stale = f.listReply([legacyRow("old-a")], ["v2-b"]);
      await sleep(150);
      expect(f.lists().length).toBe(inFlight);
      await f.send(stale);
      expect(f.lists().length).toBe(inFlight + 1);
      await f.send(f.listReply([legacyRow("old-a")], []));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("deadlines in several counted sessions passing together ask once", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b"), workRow("v2-c")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      const deadline = Date.now() + 60;
      await f.send(
        request("v2-b", "one", "Bash", { expiresAt: deadline }),
        request("v2-c", "two", "Bash", { expiresAt: deadline }),
      );
      await refresh(f);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b", "v2-c"]));
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-c"]));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.badge("v2-c")).toBe(true);
      expect(f.lists().length).toBe(before + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a renewed, cancelled or resolved request, or a set without B, asks nothing at the old deadline", async () => {
    for (const change of ["renewed", "cancelled", "resolved", "omitted"] as const) {
      const f = await counted();
      try {
        if (change === "renewed")
          await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + 60_000 }));
        if (change === "cancelled") await f.send(request("v2-b", "due"));
        if (change === "resolved")
          await f.send({ type: "approval.resolved", approvalId: "due", sessionId: "v2-b" });
        if (change === "omitted") {
          await refresh(f);
          await f.send(f.listReply([legacyRow("old-a")], []));
          // A counted request never badges once a newer set leaves B out.
          expect(f.badge("v2-b")).toBe(false);
        }
        if (change === "resolved") await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
        const before = f.lists().length;
        await sleep(110);
        expect(f.lists().length).toBe(before);
        expect(f.badge("v2-b")).toBe(change !== "omitted");
      } finally {
        await f.hook.unmount();
      }
    }
  });

  test("another request after the deadline keeps its badge and adds no check", async () => {
    const f = await counted();
    try {
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      await f.send(request("v2-b", "next"));
      await f.send(f.listReply([legacyRow("old-a")], []));
      // Requested before "next" arrived: the live request keeps B waiting.
      expect(f.badge("v2-b")).toBe(true);
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a new worker generation reusing the id does not stop the old request's check", async () => {
    const gen1 = { connectionId: "worker-1", generation: 1 };
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(f.listReply([legacyRow("old-a")], [], { activeSessionId: "old-a" }));
      await f.send(request("v2-b", "same", "Bash", { ...gen1, expiresAt: Date.now() + 60 }));
      await refresh(f);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      await f.send(request("v2-b", "same", "Bash", { connectionId: "worker-1", generation: 2 }));
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a lost connection, another Host or unmount never asks at the old deadline", async () => {
    const lost = await counted();
    try {
      await lost.reconnect();
      await sleep(110);
      expect(lost.lists()).toEqual([]);
      await lost.authenticate(otherHostId, "device-2");
      await lost.directory([workRow("v2-b", otherHostId)], otherHostId);
      const after = lost.lists().length;
      await lost.send(lost.listReply([legacyRow("other-x")], ["v2-b"]));
      await sleep(60);
      expect(lost.lists().length).toBe(after);
    } finally {
      await lost.hook.unmount();
    }
    const gone = await counted();
    const socket = FakeWebSocket.instances.at(-1)!;
    const sent = socket.sent.length;
    await gone.hook.unmount();
    await sleep(110);
    expect(socket.sent.length).toBe(sent);
  });

  test("an older Host's row flags and a session without a set keep today's refresh count", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      await f.send(request("v2-b", "due", "Bash", { expiresAt: Date.now() + 60 }));
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before);
      await f.send(
        f.listReply([legacyRow("old-a", true)], undefined, { activeSessionId: "old-a" }),
      );
      await f.send(request("v2-b", "later", "Bash", { expiresAt: Date.now() + 60 }));
      await refresh(f);
      await f.send(f.listReply([legacyRow("old-a", true)]));
      const flagged = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(flagged);
      // A legacy row's own flag never lists that row on the phone.
      expect(f.listed()).toEqual(["v2-b"]);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("useRemoteApp approval badges when an expired copy arrives before the deadline timer", () => {
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await flushMicrotasks();
    });
  const refresh = (f: Awaited<ReturnType<typeof mount>>) =>
    act(async () => {
      f.hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
  /** Blocks the event loop past `due`, so no deadline timer can run before the next frame. */
  const stall = (due: number) => Bun.sleepSync(Math.max(5, due - Date.now() + 20));
  const rows = [legacyRow("old-a")];
  /** Each request waits until `due`, and a waiting set requested after them counts `ids`. */
  async function counted(requests: unknown[], ids = ["v2-b"], sessions = [workRow("v2-b")]) {
    const f = await mount();
    await f.authenticate();
    await f.directory(sessions);
    await f.send(f.listReply(rows, [], { activeSessionId: "old-a" }));
    await f.send(...requests);
    await refresh(f);
    await f.send(f.listReply(rows, ids));
    for (const id of ids) expect(f.badge(id)).toBe(true);
    return f;
  }

  test("repeated expired copies retire the counted request and ask the Host once", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy]);
    try {
      const before = f.lists().length;
      stall(due);
      await f.send(copy, copy, copy);
      expect(f.lists().length).toBe(before + 1);
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply(rows, []));
      expect(f.badge("v2-b")).toBe(false);
      await sleep(80);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("another waiting request in the session keeps B after the single check", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy, request("v2-b", "two", "Bash", { expiresAt: due + 15_000 })]);
    try {
      const before = f.lists().length;
      stall(due);
      await f.send(copy, copy);
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      await sleep(80);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a list in flight is not replaced; its older reply asks once more", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy]);
    try {
      await refresh(f);
      const inFlight = f.lists().length;
      stall(due);
      await f.send(copy, copy);
      expect(f.lists().length).toBe(inFlight);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.lists().length).toBe(inFlight + 1);
      await f.send(f.listReply(rows, []));
      expect(f.badge("v2-b")).toBe(false);
      await sleep(80);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("copies after the timer already retired the request ask nothing more", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy]);
    try {
      const before = f.lists().length;
      await sleep(110);
      expect(f.lists().length).toBe(before + 1);
      await f.send(copy, copy);
      // Another request still waits, so the Host's answer reports B.
      await f.send(f.listReply(rows, ["v2-b"]));
      await f.send(copy);
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("an old expired copy of a renewed or unlimited request changes nothing", async () => {
    for (const renewal of [{ expiresAt: Date.now() + 60_000 }, {}]) {
      const due = Date.now() + 60;
      const copy = request("v2-b", "due", "Bash", { expiresAt: due });
      const f = await counted([copy]);
      try {
        await f.send(request("v2-b", "due", "Bash", renewal));
        const before = f.lists().length;
        stall(due);
        await f.send(copy, copy);
        await sleep(80);
        expect(f.lists().length).toBe(before);
        expect(f.badge("v2-b")).toBe(true);
      } finally {
        await f.hook.unmount();
      }
    }
  });

  test("a copy of an already resolved request asks nothing more", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy]);
    try {
      await f.send({ type: "approval.resolved", approvalId: "due", sessionId: "v2-b" });
      await f.send(f.listReply(rows, []));
      const before = f.lists().length;
      stall(due);
      await f.send(copy);
      await sleep(80);
      expect(f.lists().length).toBe(before);
      expect(f.badge("v2-b")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("copies of requests in several sessions expiring together ask once", async () => {
    const due = Date.now() + 60;
    const b = request("v2-b", "one", "Bash", { expiresAt: due });
    const c = request("v2-c", "two", "Bash", { expiresAt: due });
    const f = await counted([b, c], ["v2-b", "v2-c"], [workRow("v2-b"), workRow("v2-c")]);
    try {
      const before = f.lists().length;
      stall(due);
      await f.send(b, c, b, c);
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply(rows, ["v2-c"]));
      expect(f.badge("v2-b")).toBe(false);
      expect(f.badge("v2-c")).toBe(true);
      await sleep(80);
      expect(f.lists().length).toBe(before + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a new worker generation reusing the id keeps its own request", async () => {
    const due = Date.now() + 60;
    const gen1 = request("v2-b", "same", "Bash", {
      connectionId: "worker-1",
      generation: 1,
      expiresAt: due,
    });
    const f = await counted([gen1]);
    try {
      await f.send(request("v2-b", "same", "Bash", { connectionId: "worker-1", generation: 2 }));
      const before = f.lists().length;
      stall(due);
      await f.send(gen1, gen1);
      expect(f.lists().length).toBe(before + 1);
      // Only the old generation's request was retired; the Host still counts the new one.
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      await sleep(80);
      expect(f.lists().length).toBe(before + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a copy on the lost connection affects neither it nor the next connection", async () => {
    const due = Date.now() + 60;
    const copy = request("v2-b", "due", "Bash", { expiresAt: due });
    const f = await counted([copy]);
    const lost = FakeWebSocket.instances.at(-1)!;
    try {
      await f.reconnect();
      stall(due);
      await act(async () => {
        lost.message(copy);
        await flushMicrotasks();
      });
      expect(f.lists()).toEqual([]);
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      const after = f.lists().length;
      await f.send(f.listReply(rows, ["v2-b"]));
      await sleep(80);
      expect(f.lists().length).toBe(after);
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("SessionApprovalBadges expired copies", () => {
  test("a copy retires a counted request like its timer, once per connection", () => {
    const tracker = new SessionApprovalBadges();
    tracker.connect();
    const route = { requestId: "r", sessionId: "B", expiresAt: 1_000 };
    tracker.observeRequest(route, 500);
    expect(tracker.applySnapshot(["B"], tracker.mark(), 600)).toBe(false);
    expect(tracker.observeRequest(route, 1_100)).toEqual({ changed: true, recheck: true });
    expect(tracker.nextDeadline()).toBeUndefined();
    expect(tracker.retire(1_200)).toEqual({ changed: false, recheck: false });
    expect(tracker.observeRequest(route, 1_300)).toEqual({ changed: false, recheck: false });
    // The connection's next set is newer than the expiry: nothing to ask again.
    expect(tracker.applySnapshot(["B"], tracker.mark(), 1_400)).toBe(false);
    tracker.connect();
    expect(tracker.observeRequest(route, 1_500)).toEqual({ changed: false, recheck: false });
  });
});

describe("useRemoteApp approval badges when the first copy of a request has already expired", () => {
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await flushMicrotasks();
    });
  const refresh = (f: Awaited<ReturnType<typeof mount>>) =>
    act(async () => {
      f.hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
  const rows = [legacyRow("old-a")];
  /** Its deadline passed before this connection ever saw the request. */
  const expired = (requestId: string) =>
    request("v2-b", requestId, "Bash", { expiresAt: Date.now() - 1_000 });
  /** A first waiting set reports `ids` without any live copy seen on this connection. */
  async function listed(ids: string[]) {
    const f = await mount();
    await f.authenticate();
    await f.directory([workRow("v2-b")]);
    await f.send(f.listReply(rows, ids, { activeSessionId: "old-a" }));
    return f;
  }

  test("a set counting its session asks the Host once, however often the copy repeats", async () => {
    const f = await listed(["v2-b"]);
    try {
      expect(f.badge("v2-b")).toBe(true);
      const before = f.lists().length;
      const copy = expired("first");
      await f.send(copy, copy);
      expect(f.lists().length).toBe(before + 1);
      // Until the Host answers, the set it sent stands.
      expect(f.badge("v2-b")).toBe(true);
      await f.send(f.listReply(rows, []));
      expect(f.badge("v2-b")).toBe(false);
      await f.send(copy);
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("another waiting request keeps the session after the single check", async () => {
    const f = await listed(["v2-b"]);
    try {
      const before = f.lists().length;
      await f.send(expired("first"));
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
      await f.send(expired("first"));
      await sleep(60);
      expect(f.lists().length).toBe(before + 1);
      expect(f.hook.result.current.approvals).toEqual([]);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a set without the session, or no set yet, asks nothing", async () => {
    const without = await listed([]);
    try {
      const before = without.lists().length;
      await without.send(expired("first"));
      await sleep(60);
      expect(without.lists().length).toBe(before);
      expect(without.badge("v2-b")).toBe(false);
    } finally {
      await without.hook.unmount();
    }
    const unanswered = await mount();
    try {
      await unanswered.authenticate();
      await unanswered.directory([workRow("v2-b")]);
      const before = unanswered.lists().length;
      await unanswered.send(expired("first"));
      await sleep(60);
      expect(unanswered.lists().length).toBe(before);
    } finally {
      await unanswered.hook.unmount();
    }
  });

  test("a copy of a request already resolved here adds no check for the session", async () => {
    const f = await listed(["v2-b"]);
    try {
      await f.send({ type: "approval.resolved", approvalId: "first", sessionId: "v2-b" });
      // The resolution's own check: another request still waits.
      await f.send(f.listReply(rows, ["v2-b"]));
      const before = f.lists().length;
      await f.send(expired("first"));
      await sleep(60);
      expect(f.lists().length).toBe(before);
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a list in flight is not replaced; its older reply asks once more", async () => {
    const f = await listed(["v2-b"]);
    try {
      await refresh(f);
      const inFlight = f.lists().length;
      await f.send(expired("first"));
      expect(f.lists().length).toBe(inFlight);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.lists().length).toBe(inFlight + 1);
      await f.send(f.listReply(rows, []));
      expect(f.badge("v2-b")).toBe(false);
      await sleep(60);
      expect(f.lists().length).toBe(inFlight + 1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("a copy still within its deadline, or on a new connection's new generation, is a request", async () => {
    const f = await listed(["v2-b"]);
    try {
      const before = f.lists().length;
      await f.send(request("v2-b", "valid", "Bash", { expiresAt: Date.now() + 60_000 }));
      expect(f.lists().length).toBe(before);
      expect(f.badge("v2-b")).toBe(true);
      // The old generation's expired copy is checked once; the new one keeps waiting.
      await f.send(request("v2-b", "same", "Bash", { connectionId: "worker-1", generation: 2 }));
      await f.send(
        request("v2-b", "same", "Bash", {
          connectionId: "worker-1",
          generation: 1,
          expiresAt: Date.now() - 1_000,
        }),
      );
      expect(f.lists().length).toBe(before + 1);
      await f.send(f.listReply(rows, ["v2-b"]));
      expect(f.badge("v2-b")).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("SessionApprovalBadges first copies already expired", () => {
  test("ask once while the set counts the session; resolved or reconnected routes stay quiet", () => {
    const tracker = new SessionApprovalBadges();
    tracker.connect();
    const route = { requestId: "r", sessionId: "B", expiresAt: 1_000 };
    expect(tracker.applySnapshot(["B"], tracker.mark(), 1_100)).toBe(false);
    expect(tracker.observeRequest(route, 1_200)).toEqual({ changed: false, recheck: true });
    expect(tracker.observeRequest(route, 1_300)).toEqual({ changed: false, recheck: false });
    tracker.observeResolution({ requestId: "q", sessionId: "B" });
    expect(tracker.observeRequest({ ...route, requestId: "q" }, 1_400)).toEqual({
      changed: false,
      recheck: false,
    });
    expect(tracker.applySnapshot([], tracker.mark(), 1_500)).toBe(false);
    expect(tracker.observeRequest({ ...route, requestId: "s" }, 1_600)).toEqual({
      changed: false,
      recheck: false,
    });
    tracker.connect();
    expect(tracker.observeRequest(route, 1_700)).toEqual({ changed: false, recheck: false });
  });
});
