import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { HubV3Fixture } from "./hub-v3.fixture.js";
import { useHubController } from "./useHubController.js";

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

/** The shown Session's published v3 items of one type. */
function feedItems(
  f: { app(): ReturnType<typeof useHubController> },
  type: "userMessage" | "agentMessage",
) {
  return (f.app().sessionFeed?.items ?? []).flatMap((item) =>
    item.type === type ? [item as Extract<typeof item, { type: typeof type }>] : [],
  );
}

/** A Hub whose durable record and run state are configured per connection. */
async function hubFixture(holdProjects = false) {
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
  const hub = new HubV3Fixture();
  /** The Hub registers a Session (one turn, or twelve with `earlier`) when first read. */
  const register = (sessionId: string) => {
    if (hub.rows.has(sessionId) || state.legacy.has(sessionId)) return;
    const turns = state.earlier ? 12 : 1;
    hub.session(
      sessionId,
      Array.from({ length: turns }, (_, i) => ({
        clientMessageId: i === turns - 1 ? `${sessionId}-input` : `${sessionId}-earlier-${i}`,
        user: "question",
        answer: "answer",
      })),
    );
  };
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === "session-v2/projects/list" && holdProjects) return;
    if (method === "initialize" && state.oldHub)
      return { id, error: { code: -32601, message: "Method not found" } };
    if (method === "session-v2/sessions/submitInput" || method === "agent/run")
      state.writes.push(method);
    if (method === "session-v2/sessions/submitInput")
      return state.submit === "accept" ? hub.respond(request) : undefined;
    if (method === "agent/query" && params.type === "compact") {
      state.writes.push("compact");
      return { id, result: { data: { before: 2, after: 1 } } };
    }
    if (method === "agent/query") throw new Error(`No legacy history read: ${String(params.type)}`);
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const reading =
      method === "session-v2/sessions/open" || method === "session-v2/sessions/changes";
    if (sessionId && reading) {
      if (state.failResolve.has(sessionId))
        return { id, error: { code: -32603, message: "temporary read failure" } };
      if (state.failPage.has(sessionId))
        return {
          id,
          error: { code: state.failPage.get(sessionId), message: "fixture read failure" },
        };
      register(sessionId);
      if (!hub.submitted.some((input) => input.sessionId === sessionId))
        hub.runState(sessionId, state.completed.has(sessionId));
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
    return hub.respond(request) ?? { id, result: { type: "sessions", data: [] } };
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
  return {
    state,
    hub,
    app,
    settle,
    reconnect,
    status,
    select,
    canSend,
    socket,
    first: Socket.instances[0]!,
  };
}

test("a Hub draft waits for this connection's projects before taking input", async () => {
  const f = await hubFixture(true);
  const projects = f.first.requests.find((r) => r.method === "session-v2/projects/list")!;
  expect(projects).toBeDefined();
  expect(f.app().connection).toBe("connecting");
  expect(await f.canSend()).toBe(false);
  expect(f.app().draft).toBe("follow-up");
  expect(f.state.writes).toEqual([]);
  await act(async () => {
    f.first.deliver(f.hub.answer(projects));
    await f.settle();
  });
  expect(f.app().connection).toBe("open");
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual(["session-v2/sessions/submitInput"]);
});

test.each([true, false])(
  "a run ending prompts an exact receipt check even when idle arrives first (%s)",
  async (idleFirst) => {
    const f = await hubFixture();
    const lookup = "session-v2/sessions/getInputReceipt";
    const respond = Socket.respond!;
    Socket.respond = (request, socket) =>
      request.method === lookup ? undefined : respond(request, socket);
    const sessionId = f.app().activeId;
    expect(await f.canSend()).toBe(true);
    const submit = f.first.requests.find((r) => r.method === "session-v2/sessions/submitInput")!;
    const { input: _input, channel: _channel, ...key } = submit.params;
    const checks = () => f.first.requests.filter((r) => r.method === lookup);
    await f.status(f.first, sessionId, true, 2);
    const unknown = () =>
      act(async () => {
        f.first.deliver({ id: submit.id, result: { receipt: { ...key, status: "unknown" } } });
        await f.settle();
      });
    if (!idleFirst) await unknown();
    await f.status(f.first, "other", false, 3);
    await f.status(f.first, sessionId, false, 1);
    expect(checks()).toHaveLength(0);
    await f.status(f.first, sessionId, false, 4);
    if (idleFirst) await unknown();
    await f.status(f.first, sessionId, false, 5);
    expect(checks().map((r) => r.params)).toEqual([key]);
    expect(f.app().uncertain).toBe(true);
    await act(async () => {
      f.first.deliver({ id: checks()[0]!.id, result: { ...key, status: "accepted", turnId: "t" } });
      await f.settle();
    });
    expect(f.app().uncertain).toBe(false);
    expect(f.state.writes).toEqual(["session-v2/sessions/submitInput"]);
  },
);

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
  expect(
    next.requests.some((r) =>
      ["session-v2/sessions/open", "session-v2/sessions/changes"].includes(r.method),
    ),
  ).toBe(true);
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
  expect(f.app().sessionFeed?.hasOlder).toBe(true);
  f.state.completed.add("paged-ended");
  await f.reconnect();
  expect(f.app().chat.run).not.toBe("running");
  expect(await f.canSend()).toBe(true);
});

test("a Session the Hub does not register is refused on selection and keeps the draft", async () => {
  const f = await hubFixture();
  f.state.legacy.add("desktop-chat");
  await f.select("desktop-chat");
  // An explicit refusal: no history from anywhere else, no retry offered.
  expect(f.app().sessionFeed).toMatchObject({ phase: "failed", items: [] });
  expect(f.app().sessionFeed?.retry).toBeUndefined();
  expect(await f.canSend()).toBe(false);
  expect(f.app().draft).toBe("follow-up");
  expect(f.app().error).toContain("草稿已保留");
  expect(f.state.writes).toEqual([]);
  // A Web-owned Session in the same Hub keeps the ordinary input flow.
  f.state.completed.add("web-chat");
  await f.select("web-chat");
  expect(f.app().sessionFeed?.phase).toBe("ready");
  expect(feedItems(f, "userMessage").length > 0).toBe(true);
});

// A Hub that stopped mid-reply leaves a durable text_delta without a terminal
// frame; after restart it answers running=false and no run will finish it.
const assistantText = (f: Awaited<ReturnType<typeof hubFixture>>) =>
  feedItems(f, "agentMessage")
    .map((item) => item.text.text)
    .join("");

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
  // v3 replays no live run: until the restarted Hub answers status, input stays blocked.
  expect(await f.canSend()).toBe(false);
  expect(f.state.writes).toEqual([]);
  const held = next.requests.filter((r) => r.method === "serve/sessionRunStatus");
  await act(async () => {
    for (const request of held)
      next.deliver({
        id: request.id,
        result: {
          revision: 0,
          sessions: (request.params.sessionIds as string[]).map((sessionId) => ({
            sessionId,
            running: false,
          })),
        },
      });
    await f.settle();
  });
  expect(f.app().chat.run).toBe("idle");
  // Leaving and reselecting does not restore the run seen before the drop.
  f.state.holdStatus = false;
  await f.select("other");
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
    socket.deliver({
      id: stale.id,
      result: { revision: 0, sessions: [{ sessionId: "fresh-turn", running: false }] },
    });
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
  // A stale running notification must not change a completed turn.
  expect(f.app().chat.run).toBe("completed");
  expect(f.app().running).toBe(false);
  // A restarted Hub numbers from zero again on the next connection.
  const next = await f.reconnect();
  await f.status(next, "ordered", true, 1);
  expect(f.app().chat.run).toBe("running");
  // Older Hubs send no revision; each of their notifications applies in order.
  await act(async () => {
    next.deliver({
      method: "serve/sessionStatus",
      params: { sessionId: "ordered", running: false },
    });
    await f.settle();
  });
  await act(async () => {
    next.deliver({
      method: "serve/sessionStatus",
      params: { sessionId: "ordered", running: true },
    });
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
    expect(f.app().sessionFeed?.items ?? []).toEqual([]);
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
    expect(f.app().sessionFeed?.items ?? []).toEqual([]);
    f.state.failResolve.clear();
    f.state.failPage.clear();
    await act(async () => {
      sent = f.app().send();
      await f.settle();
    });
    expect(sent).toBe(false);
    expect(f.app().error).toContain("尚未读取成功");
    // That read succeeded: the history is back, and only the next send goes out.
    expect(feedItems(f, "userMessage").length > 0).toBe(true);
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
  expect(feedItems(f, "userMessage").length > 0).toBe(true);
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
  expect(
    f
      .socket()
      .requests.some(
        (request) =>
          request.params.sessionId === draftId && request.method !== "serve/sessionRunStatus",
      ),
  ).toBe(false);
  expect(f.app().title).toBe("新对话");
  expect(await f.canSend()).toBe(true);
  expect(f.state.writes).toEqual([submitted]);
});

test("a record the Hub stops granting clears what was shown and is never sent to", async () => {
  const f = await hubFixture();
  f.state.completed.add("shown");
  await f.select("shown");
  expect((f.app().sessionFeed?.items ?? []).length).toBeGreaterThan(0);
  f.state.submit = "accept";
  // The next read of it is refused (-32010).
  f.state.failPage.set("shown", -32010);
  await f.select("shown");
  expect(f.app().sessionFeed).toMatchObject({ phase: "failed", items: [] });
  expect(await f.canSend()).toBe(false);
  expect(f.app().error).toContain("草稿已保留");
  expect(f.state.writes).toEqual([]);
  // A refusal holds for this sign-in: the record does not come back by itself.
  f.state.failPage.clear();
  await f.select("shown");
  expect(f.app().sessionFeed?.items ?? []).toEqual([]);
  expect(await f.canSend()).toBe(false);
  expect(f.state.writes).toEqual([]);
});
