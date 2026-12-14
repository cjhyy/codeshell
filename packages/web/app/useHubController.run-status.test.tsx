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
    // History reads state whether earlier pages exist; forward reads omit it.
    ...(request.params.history ? { earlier: earlier && after === 1 } : {}),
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
    /** Accept submitted input with a matching receipt; `hold` never answers. */
    submit: "none" as "none" | "accept" | "hold",
    /** An older Hub that predates the Session v2 handshake. */
    oldHub: false,
    /** Sessions whose ownership read fails, or whose record was invalidated. */
    failResolve: new Set<string>(),
    failPage: new Map<string, number>(),
  };
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === "initialize" && state.oldHub)
      return { id, error: { code: -32601, message: "Method not found" } };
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
    if (method === "session-v2/sessions/submitInput" && state.submit !== "none")
      return state.submit === "hold"
        ? undefined
        : { id, result: { receipt: {
          ...params, input: undefined, channel: undefined, status: "accepted", turnId: `turn-${String(params.inputId)}`,
        } } };
    if (method === "agent/query" && params.type === "compact") {
      state.writes.push("compact");
      return { id, result: { data: { before: 2, after: 1 } } };
    }
    if (method === "session-v2/resolve" && state.failResolve.has(String(params.sessionId)))
      return { id, error: { code: -32603, message: "temporary read failure" } };
    if (method === "serve/sessionOutputPage" && state.failPage.has(String(params.sessionId)))
      return { id, error: { code: state.failPage.get(String(params.sessionId)), message: "fixture page failure" } };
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
  const socket = () => Socket.instances.at(-1)!;
  return { state, app, settle, reconnect, status, select, canSend, socket, first: Socket.instances[0]! };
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

// A Hub that stopped mid-reply leaves a durable text_delta without a terminal
// frame; after restart it answers running=false and no run will finish it.
const assistantText = (f: Awaited<ReturnType<typeof hubFixture>>) =>
  f.app().chat.items.flatMap((item) => (item.kind === "assistant" ? [item.text] : [])).join("");

test("an interrupted reply opened on a new page is idle once the Host confirms idle, sending once", async () => {
  const f = await hubFixture();
  f.state.submit = "accept";
  await f.select("interrupted");
  expect(assistantText(f)).toBe("answer");
  expect(f.app().chat.run).toBe("idle");
  // Reselecting replays the same history; the confirmed idle state still applies.
  await f.select("other");
  await f.select("interrupted");
  expect(f.app().chat.run).toBe("idle");
  expect(assistantText(f)).toBe("answer");
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual(["session-v2/sessions/submitInput"]);
});

test("an interrupted reply seen live is idle after reconnect, whichever answer arrives first", async () => {
  const f = await hubFixture();
  await f.select("cut-off");
  await f.status(f.first, "cut-off", true, 1);
  expect(f.app().chat.run).toBe("running");
  // The restarted Hub answers status only after the history page was shown.
  f.state.holdStatus = true;
  const next = await f.reconnect();
  expect(f.app().chat.run).toBe("running");
  const held = next.requests.filter((r) => r.method === "serve/sessionRunStatus");
  await act(async () => {
    for (const request of held)
      next.deliver({
        id: request.id,
        result: {
          revision: 0,
          sessions: (request.params.sessionIds as string[]).map((sessionId) => ({ sessionId, running: false })),
        },
      });
    await f.settle();
  });
  expect(f.app().chat.run).toBe("idle");
  // A later empty forward page and a reselect do not restore the replayed run.
  f.state.holdStatus = false;
  await act(async () => {
    next.deliver({ method: "serve/sessionOutputChanged", params: { sessionId: "cut-off" } });
    await f.settle();
  });
  await f.select("cut-off");
  expect(f.app().chat.run).toBe("idle");
  expect(assistantText(f)).toBe("answer");
  // A newer run start still blocks input.
  await f.status(next, "cut-off", true, 1);
  expect(f.app().chat.run).toBe("running");
  expect(await f.canSend()).toBe(false);
  expect(f.state.writes).toEqual([]);
});

test("an idle answer requested before this page sent input does not unlock the new turn", async () => {
  const f = await hubFixture();
  f.state.submit = "hold";
  await f.select("fresh-turn");
  expect(f.app().chat.run).toBe("idle");
  f.state.holdStatus = true;
  await f.select("fresh-turn");
  const socket = f.socket();
  const stale = socket.requests.filter((r) => r.method === "serve/sessionRunStatus").at(-1)!;
  expect(await f.canSend()).toBe(true);
  await act(async () => {
    socket.deliver({ id: stale.id, result: { revision: 0, sessions: [{ sessionId: "fresh-turn", running: false }] } });
    await f.settle();
  });
  expect(f.app().chat.run).toBe("running");
  expect(await f.canSend()).toBe(false);
  expect(f.state.writes).toEqual(["session-v2/sessions/submitInput"]);
});

test("an older numbered status on the same connection does not override a newer one", async () => {
  const f = await hubFixture();
  f.state.completed.add("ordered");
  await f.select("ordered");
  await f.status(f.first, "ordered", false, 6);
  await f.status(f.first, "ordered", true, 5);
  expect(f.app().chat.run).toBe("completed");
  expect(f.app().running).toBe(false);
  // A restarted Hub numbers from zero again on the next connection.
  const next = await f.reconnect();
  await f.status(next, "ordered", true, 1);
  expect(f.app().chat.run).toBe("running");
  // Older Hubs send no revision; each of their notifications applies in order.
  await act(async () => {
    next.deliver({ method: "serve/sessionStatus", params: { sessionId: "ordered", running: false } });
    await f.settle();
  });
  await act(async () => {
    next.deliver({ method: "serve/sessionStatus", params: { sessionId: "ordered", running: true } });
    await f.settle();
  });
  expect(f.app().chat.run).toBe("running");
});

test("/compact on a read-only Session sends nothing and keeps the draft", async () => {
  const f = await hubFixture();
  f.state.legacy.add("desktop-chat");
  await f.select("desktop-chat");
  await act(async () => f.app().setDraft("/compact"));
  expect(f.app().compaction?.available).toBe(false);
  await act(async () => {
    f.app().compaction!.submit();
    await f.settle();
  });
  expect(f.state.writes).toEqual([]);
  expect(f.app().draft).toBe("/compact");
  expect(f.app().compaction?.message).toContain("仅供查看");
  // A Web-owned Session still compacts.
  f.state.completed.add("web-chat");
  await f.select("web-chat");
  await act(async () => f.app().setDraft("/compact"));
  expect(f.app().compaction?.available).toBe(true);
  await act(async () => {
    f.app().compaction!.submit();
    await f.settle();
  });
  expect(f.state.writes).toEqual(["compact"]);
});

test("/compact still runs against an older Hub without the Session v2 handshake", async () => {
  const f = await hubFixture();
  f.state.oldHub = true;
  await f.select("old-hub-chat");
  await act(async () => f.app().setDraft("/compact"));
  await act(async () => {
    f.app().compaction!.submit();
    await f.settle();
  });
  expect(f.state.writes).toEqual(["compact"]);
});

// A conversation started on this page has no Host context only until the Host
// takes its first input. Once left, it is read again before more input.
const submitted = "session-v2/sessions/submitInput";

test("this page's own conversation keeps taking turns while it stays selected", async () => {
  const f = await hubFixture();
  f.state.submit = "accept";
  const own = f.app().activeId;
  expect(await f.canSend()).toBe(true);
  expect(await f.canSend()).toBe(true);
  expect(f.app().activeId).toBe(own);
  expect(f.state.writes).toEqual([submitted, submitted]);
});

for (const failing of ["ownership", "history page"] as const)
  test(`this page's accepted conversation selected again waits for its history (${failing} fails)`, async () => {
    const f = await hubFixture();
    f.state.submit = "accept";
    const own = f.app().activeId;
    expect(await f.canSend()).toBe(true);
    await act(async () => f.app().setDraft("second turn"));
    await act(async () => f.app().newSession());
    if (failing === "ownership") f.state.failResolve.add(own);
    else f.state.failPage.set(own, -32603);
    await f.select(own);
    // Not a new conversation: nothing is sent and the draft stays.
    expect(f.app().chat.items).toEqual([]);
    expect(f.app().title).not.toBe("新对话");
    expect(f.app().compaction?.available).toBe(false);
    await act(async () => {
      f.app().compaction!.submit();
      await f.settle();
    });
    let sent = true;
    await act(async () => {
      sent = f.app().send();
      await f.settle();
    });
    expect(sent).toBe(false);
    expect(f.app().draft).toBe("second turn");
    expect(f.state.writes).toEqual([submitted]);
    // The refused send read once more; still failing, nothing changes.
    expect(f.app().chat.items).toEqual([]);
    f.state.failResolve.clear();
    f.state.failPage.clear();
    await act(async () => {
      sent = f.app().send();
      await f.settle();
    });
    expect(sent).toBe(false);
    expect(f.app().error).toContain("尚未读取成功");
    // That read succeeded: the history is back, and only the next send goes out.
    expect(f.app().chat.items.some((item) => item.kind === "user")).toBe(true);
    expect(f.state.writes).toEqual([submitted]);
    await act(async () => {
      sent = f.app().send();
      await f.settle();
    });
    expect(sent).toBe(true);
    expect(f.state.writes).toEqual([submitted, submitted]);
  });

test("this page's accepted conversation read again normally takes the next turn at once", async () => {
  const f = await hubFixture();
  f.state.submit = "accept";
  const own = f.app().activeId;
  expect(await f.canSend()).toBe(true);
  await act(async () => f.app().newSession());
  await f.select(own);
  expect(f.app().chat.items.some((item) => item.kind === "user")).toBe(true);
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual([submitted, submitted]);
});

test("a draft never sent from this page is left and resumed without reading the Host", async () => {
  const f = await hubFixture();
  f.state.submit = "accept";
  await act(async () => f.app().newSession());
  const draftId = f.app().activeId;
  await act(async () => f.app().setDraft("not yet"));
  f.state.completed.add("elsewhere");
  await f.select("elsewhere");
  await f.select(draftId);
  expect(f.socket().requests.some((request) => request.params.sessionId === draftId &&
    request.method !== "serve/sessionRunStatus")).toBe(false);
  expect(f.app().title).toBe("新对话");
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual([submitted]);
});

test("an invalidated record clears what was shown and input waits for a new read", async () => {
  const f = await hubFixture();
  f.state.completed.add("shown");
  await f.select("shown");
  expect(f.app().chat.items.length).toBeGreaterThan(0);
  f.state.submit = "accept";
  f.state.failPage.set("shown", -32010);
  await act(async () => {
    f.socket().deliver({ method: "serve/sessionOutputChanged", params: { sessionId: "shown" } });
    await f.settle();
  });
  expect(f.app().chat.items).toEqual([]);
  expect(await f.canSend()).toBe(false);
  expect(f.state.writes).toEqual([]);
  f.state.failPage.clear();
  expect(await f.canSend()).toBe(false);
  expect(f.app().chat.items.length).toBeGreaterThan(0);
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual([submitted]);
});
