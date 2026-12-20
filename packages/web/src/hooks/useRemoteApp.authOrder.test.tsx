import { afterEach, describe, expect, test } from "bun:test";
import { act, useLayoutEffect } from "react";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
} from "@cjhyy/code-shell-core/session-v2";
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
const projectId = "fixture-project";
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const authOk = {
  type: "auth.ok",
  device: { id: "device-1", name: "Phone" },
  sessionReadHostId: hostId,
  host: { name: "Fixture Mac", environmentId: hostId },
  capabilities: { nativeModelSelection: 1 },
};
const approval = (sessionId: string, requestId: string) => ({
  jsonrpc: "2.0",
  method: "agent/approvalRequest",
  params: {
    sessionId,
    requestId,
    request: {
      toolName: "Bash",
      description: "fixture",
      args: { command: "true" },
      riskLevel: "low",
    },
  },
});
const v2Methods = ["initialize", "session-v2/projects/list", "session-v2/sessions/list"];
const workRow = (sessionId: string) => ({
  hostId,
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

type Timing = "after-effects" | "before-effects";

/**
 * Mounts the hook. With `before-effects`, the chosen sockets receive `auth.ok`
 * (and any `alsoSend` frames) while React commits the `authenticating` render,
 * before that render's passive effects run.
 */
async function mount(
  externalCliSessions: boolean,
  early: (socketIndex: number) => boolean,
  alsoSend: (socketIndex: number) => unknown[] = () => [],
) {
  setupBrowser();
  const delivered = new Set<FakeWebSocket>();
  const hook = await renderHook(() => {
    const app = useRemoteApp({
      workSessionV2: true,
      sessionCatalog: "all",
      externalCliSessions,
      discoverExternalCliSessions: false,
    });
    useLayoutEffect(() => {
      const index = FakeWebSocket.instances.length - 1;
      const ws = FakeWebSocket.instances[index];
      if (app.status !== "authenticating" || !ws || delivered.has(ws) || !early(index)) return;
      delivered.add(ws);
      ws.message(authOk);
      for (const frame of alsoSend(index)) ws.message(frame);
    }, [app.status]);
    return app;
  });
  const socket = (index: number) => FakeWebSocket.instances[index]!;
  const events = (index: number) => socket(index).sent.map((line) => JSON.parse(line));
  const reads = (index: number) =>
    events(index)
      .filter((event) => event.type === "session.v2.read")
      .map((event) => event.method);
  const send = (index: number, ...payloads: unknown[]) =>
    act(async () => {
      for (const payload of payloads) socket(index).message(payload);
      await settle();
      await flushMicrotasks();
    });
  /** Opens socket `index`, authenticating it now unless it already was during commit. */
  const connect = async (index: number) => {
    await act(async () => {
      socket(index).open();
      await flushMicrotasks();
    });
    expect(delivered.has(socket(index))).toBe(early(index));
    if (!delivered.has(socket(index))) await send(index, authOk, ...alsoSend(index));
    expect(hook.result.current.status).toBe("online");
  };
  /**
   * Answers the Session v3 handshake, then each directory read the hook sends,
   * once, in the order it sent them.
   */
  const answerReads = async (index: number, sessionId: string) => {
    const answered = new Set<string>();
    const pending = () =>
      events(index).filter(
        (event) => event.type === "session.v2.read" && !answered.has(event.requestId),
      );
    const [hello, ...early] = pending();
    expect(hello?.method).toBe("initialize");
    expect(early).toEqual([]);
    for (let request = hello; request; request = pending()[0]) {
      answered.add(request.requestId);
      const result =
        request.method === "initialize"
          ? sessionHostInitialize(
              3,
              hostId,
              { inputReceipts: true, ordinaryInput: true },
              sessionHistoryReadMethods,
              { push: false },
              false,
            )
          : request.method === "session-v2/projects/list"
            ? { hostId, projects: [{ projectId, name: "Fixture" }] }
            : {
                hostId,
                projectId,
                directoryVersion: 1,
                sessions: [workRow(sessionId)],
              };
      await send(index, { type: "session.v2.reply", requestId: request.requestId, result });
    }
  };
  const lists = (index: number) =>
    events(index).filter((event) => event.type === "session.list" && event.requestId);
  const reconnect = async () => {
    await act(async () => {
      FakeWebSocket.instances.at(-1)!.close();
      await flushMicrotasks();
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
  };
  return { hook, socket, connect, reads, answerReads, lists, send, reconnect };
}

const visible = (f: Awaited<ReturnType<typeof mount>>) =>
  f.hook.result.current.workSessionRead?.sessions.map((row) => row.sessionId);

describe("useRemoteApp when auth.ok arrives before the authenticating render's effects", () => {
  for (const externalCliSessions of [false, true])
    for (const timing of ["after-effects", "before-effects"] as Timing[]) {
      test(`first open (${timing}, external CLI ${externalCliSessions}) reads the directory once`, async () => {
        const f = await mount(externalCliSessions, () => timing === "before-effects");
        try {
          await f.connect(0);
          await f.answerReads(0, "sample-0");
          expect(f.reads(0)).toEqual(v2Methods);
          expect(visible(f)).toEqual(["sample-0"]);
          expect(f.hook.result.current.nativeModelSelection).toBe(true);
        } finally {
          await f.hook.unmount();
        }
      });

      test(`reconnect (${timing}, external CLI ${externalCliSessions}) reads the new directory once`, async () => {
        const f = await mount(
          externalCliSessions,
          (index) => index === 1 && timing === "before-effects",
        );
        try {
          await f.connect(0);
          await f.answerReads(0, "sample-0");
          await f.reconnect();
          // A real loss drops what only the connection proved; the directory
          // cache waits for the same Host and device and is not writable.
          expect(f.hook.result.current.status).not.toBe("online");
          expect(f.hook.result.current.nativeModelSelection).toBe(false);
          await f.connect(1);
          await f.answerReads(1, "sample-1");
          // The resumed connection reads each list once and its directory replaces the cache.
          expect([...f.reads(1)].sort()).toEqual([...v2Methods].sort());
          expect(visible(f)).toEqual(["sample-1"]);
          expect(f.hook.result.current.nativeModelSelection).toBe(true);
        } finally {
          await f.hook.unmount();
        }
      });
    }

  test("the new connection keeps its catalog request and replayed approval", async () => {
    const f = await mount(
      false,
      () => true,
      () => [approval("sample-0", "replayed")],
    );
    try {
      await f.connect(0);
      await f.answerReads(0, "sample-0");
      expect(f.hook.result.current.approvals.map((a) => a.requestId)).toEqual(["replayed"]);
      const [list] = f.lists(0);
      expect(f.lists(0)).toHaveLength(1);
      await f.send(0, {
        type: "session.list.ok",
        requestId: list.requestId,
        sessions: [
          { id: "old-a", cwd: "/fixture", title: "old-a", updatedAt: 1, origin: "desktop" },
        ],
        awaitingApprovalSessionIds: [],
      });
      const rows = f.hook.result.current.sessions;
      // Legacy pages only feed badges; the phone lists registered Sessions.
      expect(rows.map((row) => row.id)).toEqual(["sample-0"]);
      // Observed after the list was requested: still waiting on this connection.
      expect(rows.find((row) => row.id === "sample-0")?.awaitingApproval).toBe(true);
      expect(f.hook.result.current.loading.sessions).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("nothing from the lost connection reaches the new one", async () => {
    const f = await mount(
      false,
      (index) => index === 1,
      (index) => (index === 0 ? [approval("sample-0", "old")] : []),
    );
    try {
      await f.connect(0);
      await f.answerReads(0, "sample-0");
      expect(f.hook.result.current.approvals.map((a) => a.requestId)).toEqual(["old"]);
      const oldList = f.lists(0)[0];
      await f.reconnect();
      expect(f.hook.result.current.approvals).toEqual([]);
      await f.connect(1);
      // Late frames of the lost socket: an approval and the reply to its list request.
      await f.send(0, approval("sample-0", "late"), {
        type: "session.list.ok",
        requestId: oldList.requestId,
        sessions: [
          { id: "stale", cwd: "/fixture", title: "stale", updatedAt: 1, origin: "desktop" },
        ],
        awaitingApprovalSessionIds: ["sample-0"],
      });
      await f.answerReads(1, "sample-1");
      expect(f.hook.result.current.approvals).toEqual([]);
      expect(f.hook.result.current.sessions.map((row) => row.id)).toEqual(["sample-1"]);
      expect(f.hook.result.current.sessions[0]?.awaitingApproval).toBeUndefined();
      expect(f.lists(1)).toHaveLength(1);
    } finally {
      await f.hook.unmount();
    }
  });

  test("unmounting after an early authentication sends nothing more", async () => {
    const f = await mount(false, () => true);
    await f.connect(0);
    await f.hook.unmount();
    const sent = f.socket(0).sent.length;
    await act(async () => {
      await settle();
      await flushMicrotasks();
    });
    expect(f.socket(0).sent.length).toBe(sent);
  });
});
