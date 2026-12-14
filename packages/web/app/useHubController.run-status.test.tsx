import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { useHubController } from "./useHubController.js";

const hubHost = "fixture-hub-host";
const hubProject = "fixture-hub-project";
const projectA = "12345678-1234-1234-1234-1234567890ab";
type Request = { id: string; method: string; params: Record<string, unknown> };

const originalFetch = globalThis.fetch;
const OriginalSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static respond?: (request: Request, socket: Socket) => unknown;
  readyState = 0;
  requests: Request[] = [];
  onclose?: (event: { code: number }) => void;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  send(raw: string) {
    const request = JSON.parse(raw) as Request;
    this.requests.push(request);
    const response = Socket.respond?.(request, this);
    if (response !== undefined) queueMicrotask(() => this.deliver(response));
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = OriginalSocket;
  setApiProject(null);
  setApiWorkspace(undefined);
});

function environment() {
  ensureMiniDom();
  Socket.instances = [];
  Socket.respond = undefined;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  setApiProject(projectA);
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  let location = new URL("http://localhost/");
  for (const [target, name, descriptor] of [
    [window, "location", { get: () => location }],
    [globalThis, "location", { get: () => location }],
    [
      window,
      "history",
      {
        value: {
          state: null,
          replaceState(_s: unknown, _u: string, url: string | URL) {
            location = new URL(String(url), location);
          },
        },
      },
    ],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, ...descriptor });
    cleanups.push(() => {
      if (previous) Object.defineProperty(target, name, previous);
      else delete (target as any)[name];
    });
  }
}

const cursor = (sequence: number) =>
  Buffer.from(
    JSON.stringify({ identity: "fixture-output", sequence, offset: sequence * 100 }),
  ).toString("base64url");

/** Durable frames of the first turn after `after`, optionally completed. */
function page(request: Request, sessionId: string, completed: boolean, earlier = false) {
  const all = [
    {
      event: {
        type: "session_user_message",
        clientMessageId: `${sessionId}-input`,
        text: "question",
      },
    },
    { event: { type: "text_delta", text: "answer" } },
    ...(completed ? [{ event: { type: "turn_complete", reason: "completed" } }] : []),
  ].map((frame, i) => ({
    ...frame,
    sequence: i + 2,
    cursor: cursor(i + 2),
    runId: "native-run",
    producer: { kind: "protocol", id: "native-fixture" },
  }));
  const after =
    typeof request.params.after === "string"
      ? (
          JSON.parse(Buffer.from(request.params.after, "base64url").toString()) as {
            sequence: number;
          }
        ).sequence
      : 1;
  const frames = all.filter((frame) => frame.sequence > after);
  const through = all.length + 1;
  const boundary = {
    from: cursor(after),
    next: cursor(through),
    through: cursor(through),
    complete: true,
    ...(earlier && after === 1 ? { earlier: true } : {}),
  };
  return {
    id: request.id,
    result: {
      projection: {
        hostId: hubHost,
        projectId: hubProject,
        sessionId,
        state: completed
          ? { stateVersion: 20, status: { kind: "terminal", reason: "completed" } }
          : { stateVersion: 10, status: { kind: "active" } },
        journal: { status: "ok", historicalGap: false, ...boundary },
        items: [],
        turns: [],
      },
      page: { version: 1, status: "ok", ...boundary, coverageStart: cursor(0), frames },
    },
  };
}

/** A Hub whose durable record and run state are configured per connection. */
async function hubFixture() {
  environment();
  const state = {
    completed: new Set<string>(),
    running: new Map<string, boolean>(),
    revision: 0,
    holdStatus: false,
    earlier: false,
    /** Sessions created through agent/run (Desktop cloud projects). */
    legacy: new Set<string>(),
    writes: [] as string[],
  };
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === "initialize")
      return {
        id,
        result: {
          sessionVersion: 2,
          hostId: hubHost,
          capabilities: {
            methods: [
              "session-v2/projects/list",
              "session-v2/sessions/readOutput",
              "session-v2/sessions/readItem",
            ],
            maxPageFrames: 64,
            inputReceipts: true,
            ordinaryInput: true,
          },
        },
      };
    if (method === "session-v2/sessions/submitInput" || method === "agent/run")
      state.writes.push(method);
    if (method === "session-v2/resolve")
      return state.legacy.has(String(params.sessionId))
        ? { id, result: { kind: "legacy" } }
        : { id, result: { kind: "v2", projectId: hubProject } };
    if (method === "agent/query" && params.type === "session_detail")
      return {
        id,
        result: {
          type: "session_detail",
          data: {
            state: { sessionId: params.sessionId, cwd: "/workspace", status: "idle", turnCount: 1 },
            transcript: [
              {
                id: "u",
                type: "message",
                data: { role: "user", content: "from desktop", clientMessageId: "d-1" },
              },
              { id: "a", type: "message", data: { role: "assistant", content: "desktop answer" } },
            ],
            running: false,
          },
        },
      };
    if (method === "agent/query" && params.type === "output_journal")
      return { id, error: { code: -32602, message: "Unknown query type: output_journal" } };
    if (method === "serve/sessionOutputPage") {
      const sessionId = String(params.sessionId);
      if (params.history && typeof params.history === "object" && "before" in params.history)
        return { id, error: { code: -32010, message: "no earlier fixture page" } };
      return page(request, sessionId, state.completed.has(sessionId), state.earlier);
    }
    if (method === "serve/sessionRunStatus") {
      if (state.holdStatus) return undefined;
      return {
        id,
        result: {
          revision: state.revision,
          sessions: (params.sessionIds as string[]).map((sessionId) => ({
            sessionId,
            running: state.running.get(sessionId) ?? false,
          })),
        },
      };
    }
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    return { id, result: { type: "sessions", data: [] } };
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const settle = async () => {
    for (let i = 0; i < 12; i++) await flushMicrotasks();
  };
  const open = async (socket: Socket) => {
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      await settle();
    });
  };
  const reconnect = async () => {
    await act(async () => {
      Socket.instances.at(-1)!.close();
      app().retryConnection();
      await settle();
    });
    const next = Socket.instances.at(-1)!;
    await open(next);
    return next;
  };
  const status = async (socket: Socket, sessionId: string, running: boolean, revision: number) => {
    await act(async () => {
      socket.deliver({ method: "serve/sessionStatus", params: { sessionId, running, revision } });
      await settle();
    });
  };
  const select = async (sessionId: string) => {
    await act(async () => {
      await app().selectSession(sessionId);
      await settle();
    });
  };
  const canSend = async () => {
    let sent = false;
    await act(async () => {
      app().setDraft("follow-up");
    });
    await act(async () => {
      sent = app().send();
      await settle();
    });
    return sent;
  };
  await open(Socket.instances[0]!);
  return { state, app, settle, reconnect, status, select, canSend, first: Socket.instances[0]! };
}

test("a run that ended while disconnected is idle after reconnect without another status", async () => {
  const f = await hubFixture();
  await f.select("ended-offline");
  await f.status(f.first, "ended-offline", true, 1);
  expect(f.app().chat.run).toBe("running");
  // The run completes during the outage: no stopped notification will be replayed.
  f.state.completed.add("ended-offline");
  f.state.running.set("ended-offline", false);
  f.state.revision = 0; // A restarted Hub process restarts its revisions.
  const next = await f.reconnect();
  expect(f.app().chat.run).not.toBe("running");
  expect(
    next.requests.some(
      (r) =>
        r.method === "serve/sessionRunStatus" &&
        (r.params.sessionIds as string[]).includes("ended-offline"),
    ),
  ).toBe(true);
  expect(next.requests.some((r) => r.method === "serve/sessionOutputPage")).toBe(true);
  expect(await f.canSend()).toBe(true);
});

test("a run still active after reconnect keeps input disabled", async () => {
  const f = await hubFixture();
  await f.select("still-running");
  await f.status(f.first, "still-running", true, 1);
  f.state.running.set("still-running", true);
  f.state.revision = 3;
  await f.reconnect();
  expect(f.app().chat.run).toBe("running");
  expect(await f.canSend()).toBe(false);
});

test("a newer run start that crosses the reconnect snapshot is not overwritten", async () => {
  const f = await hubFixture();
  await f.select("new-turn");
  f.state.completed.add("new-turn");
  f.state.holdStatus = true;
  const next = await f.reconnect();
  const pending = next.requests.find((r) => r.method === "serve/sessionRunStatus")!;
  expect(pending).toBeDefined();
  // The Hub starts a new turn (revision 5) before the older snapshot (4) arrives.
  await f.status(next, "new-turn", true, 5);
  await act(async () => {
    next.deliver({
      id: pending.id,
      result: { revision: 4, sessions: [{ sessionId: "new-turn", running: false }] },
    });
    await f.settle();
  });
  expect(f.app().chat.run).toBe("running");
  expect(await f.canSend()).toBe(false);
});

test("a Session selected after the outage reads its own run state, not the stale tab set", async () => {
  const f = await hubFixture();
  await f.select("left-running");
  await f.status(f.first, "left-running", true, 1);
  // Switch to another conversation while the connection is down.
  await act(async () => {
    f.first.close();
    await f.settle();
  });
  await f.select("other");
  f.state.completed.add("left-running");
  f.state.running.set("left-running", false);
  await act(async () => {
    f.app().retryConnection();
    await f.settle();
  });
  const reopened = Socket.instances.at(-1)!;
  expect(reopened).not.toBe(f.first);
  await act(async () => {
    reopened.readyState = 1;
    reopened.onopen?.();
    await f.settle();
  });
  await f.select("left-running");
  expect(f.app().chat.run).not.toBe("running");
  expect(await f.canSend()).toBe(true);
});

test("a view holding only an earlier-page boundary is corrected by the reconnect snapshot", async () => {
  const f = await hubFixture();
  f.state.earlier = true;
  await f.select("paged-ended");
  await f.status(f.first, "paged-ended", true, 1);
  expect(f.app().historyHasEarlier).toBe(true);
  f.state.completed.add("paged-ended");
  await f.reconnect();
  expect(f.app().chat.run).not.toBe("running");
  expect(await f.canSend()).toBe(true);
});

test("a Desktop-created Session is marked read-only on selection and keeps the draft", async () => {
  const f = await hubFixture();
  f.state.legacy.add("desktop-chat");
  await f.select("desktop-chat");
  expect(f.app().replayNote).toContain("桌面端对应的云项目中继续");
  expect(f.app().chat.items.some((item) => item.kind === "user")).toBe(true);
  expect(await f.canSend()).toBe(false);
  expect(f.app().draft).toBe("follow-up");
  expect(f.app().error).toContain("仅供查看");
  expect(f.state.writes).toEqual([]);
  // A Web-owned Session in the same Hub keeps the ordinary input flow.
  f.state.completed.add("web-chat");
  await f.select("web-chat");
  expect(f.app().replayNote ?? "").not.toContain("仅供查看");
});
