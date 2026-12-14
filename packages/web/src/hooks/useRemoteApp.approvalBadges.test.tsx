import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { sessionReadMethods, sessionVersion } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp } from "./useRemoteApp";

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
  title: sessionId,
  source: "native",
  createdAt: 10,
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
  /** Answers the v2 directory reads so `workRows` become listed rows. */
  const directory = async (workRows: ReturnType<typeof workRow>[], host = hostId) => {
    const v2Reply = (method: string, result: unknown) =>
      ws.message({ type: "session.v2.reply", requestId: v2(method).at(-1).requestId, result });
    await act(async () => {
      v2Reply("initialize", {
        sessionVersion,
        hostId: host,
        capabilities: {
          methods: sessionReadMethods,
          maxPageFrames: 64,
          ordinaryInput: true,
          inputReceipts: true,
        },
      });
      await settle();
      v2Reply("session-v2/projects/list", {
        hostId: host,
        projects: [{ projectId, name: "Fixture" }],
      });
      await settle();
      v2Reply("session-v2/sessions/list", {
        hostId: host,
        projectId,
        directoryVersion: 1,
        sessions: workRows,
      });
      await settle();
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
  return { hook, authenticate, directory, listReply, send, lists, latestList, badge, reconnect };
}

describe("useRemoteApp approval badges across both session catalogs", () => {
  test("one waiting snapshot badges a registered row the legacy page omits", async () => {
    const f = await mount();
    try {
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      expect(f.latestList().legacyOnly).toBe(true);
      await f.send(f.listReply([legacyRow("old-a", true)], ["old-a", "v2-b"]));
      const rows = f.hook.result.current.sessions;
      expect(rows.map((row) => row.id).sort()).toEqual(["old-a", "v2-b"]);
      expect(f.badge("old-a")).toBe(true);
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
      expect(f.badge("old-a")).toBe(true);
      expect(f.badge("old-c")).toBe(false);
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
      expect(f.badge("old-a")).toBe(true);
      expect(f.badge("v2-b")).toBe(true);
      await f.reconnect();
      expect(f.badge("old-a")).toBe(false);
      expect(f.badge("v2-b")).toBe(false);
      await f.authenticate();
      await f.directory([workRow("v2-b")]);
      // Rows retained from before the reconnect carry no authority yet.
      expect(f.badge("old-a")).toBe(false);
      expect(f.badge("v2-b")).toBe(false);
      await f.send(f.listReply([legacyRow("old-a")], ["v2-b"]));
      expect(f.badge("old-a")).toBe(false);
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
      await f.send({
        type: "session.stream",
        sessionId: "v2-b",
        seq: 1,
        event: { type: "text_delta", text: "done" },
      });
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
