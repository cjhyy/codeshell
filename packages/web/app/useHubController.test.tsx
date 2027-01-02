import { afterEach, expect, test } from "bun:test";
import {
  act,
  Children,
  Fragment,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from "react";
import { HubApprovalCard } from "./HubApprovalCard.js";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { readHubField } from "./hub-session/range.js";
import { HubV3Fixture } from "./hub-v3.fixture.js";
import { useHubController } from "./useHubController.js";

const projectA = "12345678-1234-1234-1234-1234567890ab";
const projectB = "12345678-1234-1234-1234-1234567890cd";
const hubHost = "fixture-hub-host";
const hubProject = "fixture-hub-project";
const hubSubmit = "session-v2/sessions/submitInput";
const hubReceipt = "session-v2/sessions/getInputReceipt";
type SocketRequest = Parameters<NonNullable<typeof Socket.respond>>[0];
/** The v3 Hub behind each test; `environment()` starts a fresh one. */
let hubV3 = new HubV3Fixture();
function hubInputResponse(request: SocketRequest) {
  const v3 = hubV3.respond(request);
  // A held v3 request stays unanswered until the test releases it.
  if (v3 !== undefined || hubV3.held.includes(request)) return v3;
  const { id, method } = request;
  if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
  return { id, result: { type: "sessions", data: [] } };
}
/** The optional leader attribution and the pending form share one keyed fragment. */
function cards(app: ReturnType<typeof useHubController>) {
  return Children.toArray(app.approvalContent)
    .flatMap((row) =>
      isValidElement<{ children: ReactNode }>(row) && row.type === Fragment
        ? Children.toArray(row.props.children)
        : [row],
    )
    .flatMap((child) =>
      isValidElement<ComponentProps<typeof HubApprovalCard>>(child) &&
      child.type === HubApprovalCard
        ? [child.props]
        : [],
    );
}
function pendingCard(app: ReturnType<typeof useHubController>) {
  const pending = cards(app);
  expect(pending).toHaveLength(1);
  return pending[0]!;
}

/** Every user line on screen: published v3 items, then this page's unpublished inputs. */
function shownInputs(app: ReturnType<typeof useHubController>) {
  const feed = app.sessionFeed;
  return [
    ...(feed?.items ?? []).flatMap((item) =>
      item.type === "userMessage"
        ? [{ clientMessageId: item.clientMessageId, text: item.text.text }]
        : [],
    ),
    ...(feed?.optimistic ?? []).map(({ clientMessageId, text }) => ({ clientMessageId, text })),
  ];
}
const originalFetch = globalThis.fetch;
const OriginalSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static respond?: (message: {
    id: number;
    method: string;
    params: Record<string, unknown>;
  }) => unknown;
  readyState = 0;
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
  send(raw: string) {
    const request = JSON.parse(raw) as SocketRequest;
    let response = Socket.respond?.(request);
    // Earlier peers in these fixtures only implement the legacy query surface.
    if (
      request.method === "initialize" &&
      (response === undefined ||
        (response as { result?: { type?: string } })?.result?.type === "sessions")
    )
      response = { id: request.id, error: { code: -32601, message: "Unknown method: initialize" } };
    if (response !== undefined)
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(response) }));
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
  hubV3 = new HubV3Fixture();
  Socket.instances = [];
  Socket.respond = undefined;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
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
          replaceState(_state: unknown, _unused: string, url: string | URL) {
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

test.each([true, false])(
  "Hub and legacy adapters never associate an unsent browser draft with Panels (hub=%s)",
  async (hub) => {
    environment();
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    const hook = await renderHook(() => useHubController({ hub }));
    cleanups.push(() => hook.unmount());
    const first = hook.result.current.activeId;
    expect(first).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(hook.result.current.panelSessionId).toBeUndefined();
    expect(hook.result.current.newPanelSession).toBeUndefined();
    await act(async () => hook.result.current.newSession());
    expect(hook.result.current.activeId).not.toBe(first);
    expect(hook.result.current.panelSessionId).toBeUndefined();
  },
);

test.each(["accepted", "rejected", "superseded"])(
  "Panel association requires a confirmed catalog session and successful restore (%s)",
  async (outcome) => {
    environment();
    const catalog = [
      {
        sessionId: "saved-session",
        title: "Saved",
        cwd: "/owned",
        startedAt: 1,
        model: "owned",
        status: "idle",
        turnCount: 1,
      },
    ];
    const pending: Array<{ id: number }> = [];
    Socket.respond = ({ id, params }) => {
      if (params.type === "session_detail") {
        pending.push({ id });
        return;
      }
      if (params.type === "output_journal")
        return { id, error: { code: -32602, message: "Unknown query type: output_journal" } };
      return { id, result: { type: "sessions", data: catalog } };
    };
    const hook = await renderHook(() => useHubController({}));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0];
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      await flushMicrotasks();
    });
    expect(hook.result.current.panelSessionId).toBeUndefined();
    await expect(
      hook.result.current.selectPanelSession!(hook.result.current.activeId),
    ).rejects.toThrow("当前项目");
    let selection!: Promise<string | Error>;
    let settled = false;
    await act(async () => {
      hook.result.current.setDraft("Unsent original draft");
      selection = hook.result.current.selectPanelSession!("saved-session").catch((error) => error);
      void selection.then(() => {
        settled = true;
      });
      await flushMicrotasks();
    });
    expect(settled).toBe(false);
    expect(hook.result.current.loading).toBe(true);
    await act(async () => {
      if (outcome === "superseded") hook.result.current.newSession();
      socket.onmessage?.({
        data: JSON.stringify(
          outcome === "rejected"
            ? { id: pending[0].id, error: { code: -32000, message: "Session unavailable" } }
            : {
                id: pending[0].id,
                result: {
                  type: "session_detail",
                  data: { state: {}, transcript: [], running: false },
                },
              },
        ),
      });
      await flushMicrotasks();
    });
    const result = await selection;
    if (outcome === "accepted") {
      expect(result).toBe("saved-session");
      expect(hook.result.current.panelSessionId).toBe("saved-session");
      expect(hook.result.current.draft).toBe("");
    } else expect(result).toBeInstanceOf(Error);
    expect(
      hook.result.current.localDrafts.some((item) => item.draft.text === "Unsent original draft"),
    ).toBe(true);
  },
);

test.each(["history", "run acceptance"])(
  "Host %s confirms a Panel session before the recent catalog catches up",
  async (confirmation) => {
    environment();
    Socket.respond = ({ id, method, params }) => {
      if (method === "agent/run") return;
      if (params.type === "session_detail")
        return {
          id,
          result: { type: "session_detail", data: { state: {}, transcript: [], running: false } },
        };
      if (params.type === "output_journal")
        return { id, error: { code: -32602, message: "Unknown query type: output_journal" } };
      return { id, result: { type: "sessions", data: [] } };
    };
    const hook = await renderHook(() => useHubController({}));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0];
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      await flushMicrotasks();
    });
    expect(hook.result.current.panelSessionId).toBeUndefined();
    const confirmedId =
      confirmation === "history" ? "older-valid-session" : hook.result.current.activeId;
    if (confirmation === "history") {
      await act(async () => {
        await hook.result.current.selectSession(confirmedId);
      });
    } else {
      await act(async () => {
        hook.result.current.setDraft("New task");
      });
      await act(async () => {
        expect(hook.result.current.send()).toBe(true);
      });
      expect(hook.result.current.panelSessionId).toBeUndefined();
      await act(async () => {
        socket.onmessage?.({
          data: JSON.stringify({ method: "agent/runAccepted", params: { sessionId: confirmedId } }),
        });
      });
    }
    expect(hook.result.current.sessions).toEqual([]);
    expect(hook.result.current.panelSessionId).toBe(confirmedId);
    await act(async () => {
      hook.result.current.newSession();
    });
    expect(hook.result.current.panelSessionId).toBeUndefined();
  },
);

test.each([projectA, null])(
  "late workspace metadata preserves a selected project identity (%s)",
  async (project) => {
    environment();
    setApiProject(project);
    let finish!: (response: Response) => void;
    globalThis.fetch = (async () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      })) as typeof fetch;
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    const sessionId = hook.result.current.activeId;
    expect(hook.result.current.workspaceKey).toBe(project ? `project:${project}` : "hub");
    let refresh!: Promise<void>;
    await act(async () => {
      hook.result.current.setDraft("Owned unsent text");
      refresh = hook.result.current.refreshConfiguration();
      await flushMicrotasks();
    });
    await act(async () => {
      finish(
        Response.json({
          workspace: { path: "/owned/late", settingsScope: "local", skillDirectories: [] },
          defaults: {},
          connections: [],
          catalog: [],
          skills: [],
          mcpServers: [],
          restartRequired: false,
        }),
      );
      await refresh;
    });
    expect(hook.result.current.workspaceCwd).toBe("/owned/late");
    expect(hook.result.current.workspaceKey).toBe(project ? `project:${project}` : "/owned/late");
    expect(hook.result.current.activeId).toBe(sessionId);
    expect(hook.result.current.draft).toBe("Owned unsent text");
    // A retiring render cannot acquire the next ProjectsGate selection's UI identity.
    await act(async () => {
      setApiProject(projectB);
      hook.result.current.setDraft("Still the original scope");
    });
    expect(hook.result.current.workspaceKey).toBe(project ? `project:${project}` : "/owned/late");
    await hook.unmount();
    const next = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => next.unmount());
    expect(next.result.current.workspaceKey).toBe(`project:${projectB}`);
    expect(next.result.current.draft).toBe("");
  },
);

test.each(["stale", "failed", "auth lost"])(
  "a late inactive title update survives an older sessions/list reply (%s)",
  async (outcome) => {
    environment();
    const sessionId = "inactive-title-owner";
    hubV3.session(sessionId, [], { title: "Original title" });
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    Socket.respond = hubInputResponse;
    let authLost = 0;
    const onAuthLost = () => {
      authLost++;
    };
    const hook = await renderHook(() => useHubController({ hub: true, onAuthLost }));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0]!;
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      await flushMicrotasks();
      hook.result.current.setDraft("Current session draft");
    });
    expect(hook.result.current.sessions.map(({ title }) => title)).toEqual(["Original title"]);
    const active = hook.result.current.activeId;
    hubV3.hold = ({ method }) => method === "session-v2/sessions/list";
    await act(async () => {
      void hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
    const older = hubV3.held[0]!;
    expect(older.method).toBe("session-v2/sessions/list");
    // The older list is computed now, before the title changes.
    const stale = hubV3.release(older) as { id: number };
    hubV3.hold = undefined;
    const row = { ...hubV3.rows.get(sessionId)!, title: "Authoritative late title" };
    hubV3.rows.set(sessionId, row);
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "session-v2/session/upserted",
          params: { subscriptionId: "directory", n: 1, session: row, directoryVersion: 9 },
        }),
      });
      for (let i = 0; i < 4; i++) await flushMicrotasks();
    });
    // The directory holds a pushed row while its own refresh is in flight.
    await act(async () => {
      if (outcome === "stale") socket.onmessage?.({ data: JSON.stringify(stale) });
      else if (outcome === "failed")
        socket.onmessage?.({
          data: JSON.stringify({
            id: stale.id,
            error: { code: -32603, message: "Older list failed" },
          }),
        });
      else {
        socket.readyState = 3;
        socket.onclose?.({ code: 4401 });
      }
      for (let i = 0; i < 6; i++) await flushMicrotasks();
    });
    // A failed list drops the row pushed during it (shared-client behaviour);
    // the next directory read restores the Hub's current title.
    if (outcome === "failed")
      await act(async () => {
        await hook.result.current.refreshSessions();
        for (let i = 0; i < 6; i++) await flushMicrotasks();
      });
    // Nothing older replaces the newer title; a lost login shows no rows at all.
    expect(hook.result.current.sessions.map(({ title }) => title)).toEqual(
      outcome === "auth lost" ? [] : ["Authoritative late title"],
    );
    expect(hook.result.current.activeId).toBe(active);
    expect(hook.result.current.draft).toBe("Current session draft");
    expect(hook.result.current.chat.title).not.toBe("Authoritative late title");
    expect(authLost).toBe(outcome === "auth lost" ? 1 : 0);
    if (outcome !== "auth lost") expect(hook.result.current.error).toBe("");
  },
);

test("restoring a session gates sends and an older failed restore cannot replace a later success", async () => {
  environment();
  const pending: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  Socket.respond = (request) => {
    if (request.params.type === "session_detail") {
      pending.push(request);
      return;
    }
    if (request.params.type === "output_journal")
      return {
        id: request.id,
        error: { code: -32602, message: "Unknown query type: output_journal" },
      };
    return {
      id: request.id,
      result: {
        type: "sessions",
        data: [
          {
            sessionId: "saved",
            cwd: "/owned",
            startedAt: 1,
            model: "owned",
            status: "idle",
            turnCount: 1,
          },
        ],
      },
    };
  };
  const hook = await renderHook(() => useHubController({}));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0];
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
    void hook.result.current.selectSession("saved");
    hook.result.current.setDraft("Draft while restoring");
    expect(hook.result.current.send()).toBe(false);
    await flushMicrotasks();
  });
  expect(hook.result.current.loading).toBe(true);
  expect(hook.result.current.draft).toBe("Draft while restoring");
  await act(async () => {
    void hook.result.current.selectSession("saved");
    await flushMicrotasks();
    socket.onmessage?.({
      data: JSON.stringify({
        id: pending[1].id,
        result: {
          type: "session_detail",
          data: {
            state: {},
            transcript: [{ message: { role: "assistant", content: "Latest saved response" } }],
            running: false,
          },
        },
      }),
    });
    await flushMicrotasks();
  });
  expect(hook.result.current.loading).toBe(false);
  await act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({
        id: pending[0].id,
        error: { code: -32000, message: "Older restore failed" },
      }),
    });
    await flushMicrotasks();
  });
  expect(hook.result.current.error).toBe("");
  expect(
    hook.result.current.chat.items.some(
      (item) => item.kind === "assistant" && item.text === "Latest saved response",
    ),
  ).toBe(true);
  expect(hook.result.current.draft).toBe("Draft while restoring");
});

test.each([401, 500])(
  "an upload failure %i after switching sessions keeps authentication and error scope",
  async (status) => {
    environment();
    Socket.respond = ({ id }) => ({ id, result: { type: "sessions", data: [] } });
    let rejectUpload!: (response: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        rejectUpload = resolve;
      })) as typeof fetch;
    let authLost = 0;
    const onAuthLost = () => {
      authLost++;
    };
    const hook = await renderHook(() => useHubController({ onAuthLost }));
    cleanups.push(() => hook.unmount());
    await act(async () => {
      Socket.instances[0].readyState = 1;
      Socket.instances[0].onopen?.();
      await flushMicrotasks();
      hook.result.current.setDraft("Original session draft");
    });
    const origin = hook.result.current.activeId;
    let uploading!: Promise<void>;
    await act(async () => {
      uploading = Promise.resolve(
        hook.result.current.addFiles([new File(["owned"], "owned.txt")] as unknown as FileList),
      );
      hook.result.current.newSession();
      await flushMicrotasks();
    });
    await act(async () => {
      rejectUpload(Response.json({ error: "Owned upload failure" }, { status }));
      await uploading;
      await flushMicrotasks();
    });
    expect(hook.result.current.error).toBe("");
    expect(authLost).toBe(status === 401 ? 1 : 0);
    await act(async () => {
      await hook.result.current.selectSession(origin);
      await flushMicrotasks();
    });
    expect(hook.result.current.draft).toBe("Original session draft");
    expect(hook.result.current.error).toBe(status === 401 ? "" : "Owned upload failure");
  },
);

test("foreground on one healthy socket restores missed approvals/leases and selected history without repeating a Run", async () => {
  environment();
  hubV3.session("saved", [{ clientMessageId: "first", user: "question", answer: "old prefix" }]);
  globalThis.fetch = (async () => Response.json({})) as typeof fetch;
  const methods: string[] = [];
  const approval = {
    requestId: "pending-one",
    sessionId: "saved",
    request: { toolName: "Write", args: {} },
  };
  const lease = {
    requestId: "pending-one",
    holderId: "another-tab",
    expiresAt: Date.now() + 30_000,
  };
  Socket.respond = (request) => {
    methods.push(request.method);
    if (request.method === "serve/approval.snapshot")
      return { id: request.id, result: { approvals: [approval], leases: [lease] } };
    expect(request.params.type).not.toBe("session_detail");
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0];
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
    await hook.result.current.selectSession("saved");
  });
  expect(hook.result.current.approvals).toHaveLength(0);
  const answers = () =>
    (hook.result.current.sessionFeed?.items ?? []).flatMap((item) =>
      item.type === "agentMessage" ? [item.text.text] : [],
    );
  expect(answers()).toEqual(["old prefix"]);
  // While the tab was in the background the Hub published another turn.
  hubV3.publish("saved", { clientMessageId: "second", user: "again", answer: "restored tail" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    for (let i = 0; i < 8; i++) await flushMicrotasks();
  });
  expect(hook.result.current.approvals).toHaveLength(1);
  expect(hook.result.current.approvals[0]).toEqual({ id: "pending-one", sessionId: "saved" });
  const card = pendingCard(hook.result.current);
  expect(card.payload).toEqual(approval);
  expect(card.hidden).toBe(false);
  expect(card.busy).toBe(true);
  expect(answers()).toEqual(["old prefix", "restored tail"]);
  expect(methods.filter((method) => method === "serve/approval.snapshot")).toHaveLength(1);
  expect(
    methods.filter((method) =>
      ["agent/run", "agent/approve", "session-v2/sessions/submitInput"].includes(method),
    ),
  ).toEqual([]);
  expect(Socket.instances).toHaveLength(1);
});

test.each([-32601, -32009, -32602])(
  "only explicit unsupported snapshot %i uses one upgrade fallback",
  async (code) => {
    environment();
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    const methods: string[] = [];
    Socket.respond = ({ id, method }) => {
      methods.push(method);
      return method === "serve/approval.snapshot"
        ? { id, error: { code, message: "synthetic control response" } }
        : { id, result: { type: "sessions", data: [] } };
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    await act(async () => {
      Socket.instances[0].readyState = 1;
      Socket.instances[0].onopen?.();
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("pageshow"));
      await flushMicrotasks();
    });
    await act(async () => {
      await Bun.sleep(850);
      await flushMicrotasks();
    });
    expect(Socket.instances).toHaveLength(code === -32601 ? 2 : 1);
    expect(methods.filter((method) => method === "serve/approval.snapshot")).toHaveLength(1);
    expect(
      methods.filter((method) => method === "agent/run" || method === "agent/approve"),
    ).toEqual([]);
  },
);

test.each([
  ["still waiting", true],
  ["already handled", false],
])("an answer without a reply stays locked until the Hub says it is %s", async (_name, waiting) => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const approval = { requestId: "one", request: { toolName: "Write", args: {} } };
  let writes = 0;
  let snapshot: string | number | undefined;
  Socket.respond = ({ id, method }) => {
    if (method === "agent/approve") {
      writes++;
      return { id, error: { code: -32000, message: "no reply", data: { delivery: "unknown" } } };
    }
    if (method === "serve/approval.snapshot") {
      snapshot = id;
      return;
    }
    return { id, result: { type: "sessions", data: [] } };
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0];
  const receive = (data: object) =>
    act(async () => {
      socket.onmessage?.({ data: JSON.stringify(data) });
      await flushMicrotasks();
    });
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
  });
  await receive({ method: "agent/approvalRequest", params: approval });
  await act(async () => {
    const card = pendingCard(hook.result.current);
    card.onDecide(card.payload, true);
    await flushMicrotasks();
  });
  expect(pendingCard(hook.result.current).busy).toBe(true);
  const first = snapshot;
  // An unrelated change makes the list on its way old. A new one is asked for.
  await receive({
    method: "serve/approvalLease",
    params: { requestId: "two", holderId: null, expiresAt: null },
  });
  await receive({ id: first, result: { approvals: [approval], leases: [] } });
  expect(pendingCard(hook.result.current).busy).toBe(true);
  expect(snapshot).not.toBe(first);
  await receive({ id: snapshot, result: { approvals: waiting ? [approval] : [], leases: [] } });
  if (waiting) expect(pendingCard(hook.result.current).busy).toBe(false);
  else expect(hook.result.current.approvals).toEqual([]);
  expect(writes).toBe(1);
});

test.each(["resolved", "snapshot", "submit"])(
  "delayed foreground snapshot cannot undo a newer %s on the same connection",
  async (change) => {
    environment();
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    let pendingSnapshot: string | number | undefined;
    let writes = 0;
    Socket.respond = ({ id, method }) => {
      if (method === "serve/approval.snapshot") {
        pendingSnapshot = id;
        return;
      }
      if (method === "agent/approve") {
        writes++;
        return { id, result: { accepted: true } };
      }
      return { id, result: { type: "sessions", data: [] } };
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0];
    const approval = { requestId: "one", request: { toolName: "Write", args: {} } };
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage?.({
        data: JSON.stringify({ method: "agent/approvalRequest", params: approval }),
      });
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    expect(pendingSnapshot).toBeDefined();
    await act(async () => {
      if (change === "submit") {
        const card = pendingCard(hook.result.current);
        expect(card.payload).toEqual(approval);
        expect(card.busy).toBe(false);
        card.onDecide(card.payload, true);
      } else
        socket.onmessage?.({
          data: JSON.stringify(
            change === "resolved"
              ? { method: "agent/approvalResolved", params: { requestId: "one" } }
              : { method: "serve/approvalSnapshot", params: { approvals: [] } },
          ),
        });
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toEqual([]);
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          id: pendingSnapshot,
          result: { approvals: [approval], leases: [] },
        }),
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toEqual([]);
    expect(writes).toBe(change === "submit" ? 1 : 0);
    expect(Socket.instances).toHaveLength(1);
  },
);

test("the lead's chat shows only the request of its own assignment's run", async () => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const people = ["manager", "web"];
  const scope = { hostId: hubHost, projectId: hubProject };
  for (const [id, role, name] of [
    ["lead", "lead", "manager"],
    ["member", "member", "web"],
  ] as const)
    hubV3.session(id, [], {
      team: { id: "team.a", role },
      profileChoice: { kind: "profile", name },
      pendingApprovals: role === "member" ? 2 : 0,
    });
  Socket.respond = (request) => {
    if (request.method !== "session-v2/sessions/bots") return hubInputResponse(request);
    const { kind } = request.params;
    const own = { kind, ...scope, sessionId: "lead", teamId: "team.a" };
    const roster = people.map((profileName) => ({ profileName, label: profileName }));
    return {
      id: request.id,
      result:
        kind === "catalog"
          ? {
              ...{ kind, ...scope, revision: "a".repeat(64), teams: [] },
              contacts: people.map((name) => ({ name, label: name })),
            }
          : kind === "group"
            ? { ...own, unavailable: [], group: { name: "Release", leadOnly: true, roster } }
            : { ...own, run: null },
    };
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0]!;
  const settle = async () => {
    for (let i = 0; i < 20; i++) await flushMicrotasks();
  };
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await settle();
    hook.result.current.bots!.setEnabled(true);
    await hook.result.current.selectSession("lead");
    await settle();
  });
  expect(hook.result.current.bots?.current?.leadOnly).toBe(true);
  await act(async () => {
    for (const [requestId, assignment] of [
      ["private", undefined],
      ["assigned", { teamId: "team.a" }],
      ["another", { teamId: "team.b" }],
    ] as const)
      socket.onmessage?.({
        data: JSON.stringify({
          method: "agent/approvalRequest",
          params: {
            ...{ sessionId: "member", requestId, assignment },
            request: { toolName: "Write", args: {} },
          },
        }),
      });
    await settle();
  });
  // Each request keeps its form, and the chat shows one of them.
  const hidden = Object.fromEntries(
    cards(hook.result.current).map((card) => [card.payload.requestId, card.hidden]),
  );
  expect(hidden).toEqual({ private: true, assigned: false, another: true });
});

test.each([1000, 4401])(
  "a resolved foreground snapshot cannot adopt after socket retirement %i before its microtask",
  async (code) => {
    environment();
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    let pendingSnapshot: string | number | undefined;
    Socket.respond = ({ id, method }) => {
      if (method === "serve/approval.snapshot") {
        pendingSnapshot = id;
        return;
      }
      return { id, result: { type: "sessions", data: [] } };
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0];
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    expect(pendingSnapshot).toBeDefined();
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          id: pendingSnapshot,
          result: {
            approvals: [{ requestId: "retired-one", request: { toolName: "Write", args: {} } }],
            leases: [],
          },
        }),
      });
      // The promise is already resolved, but its adopter has not run yet.
      socket.onclose?.({ code });
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toEqual([]);
    expect(Socket.instances).toHaveLength(1);
  },
);

test("a known durable recovery failure preserves visible history and fences unverified live output", async () => {
  environment();
  let damaged = false;
  const session = {
    sessionId: "saved",
    cwd: "/fixture",
    startedAt: 1,
    model: "fixture",
    status: "completed",
    turnCount: 1,
  };
  Socket.respond = ({ id, params }) => {
    if (params.type === "sessions") return { id, result: { type: "sessions", data: [session] } };
    if (params.type === "output_journal")
      return { id, error: { code: -32602, message: "Unknown query type: output_journal" } };
    if (params.type === "session_detail")
      return {
        id,
        result: {
          type: "session_detail",
          data: {
            state: session,
            transcript: damaged
              ? []
              : [
                  { message: { role: "user", content: "question" } },
                  { message: { role: "assistant", content: "kept visible" } },
                ],
            running: false,
            ...(damaged
              ? {
                  outputJournal: { version: 1, status: "incomplete", frames: [], complete: false },
                  legacyBaseComplete: false,
                }
              : {}),
          },
        },
      };
  };
  const hook = await renderHook(() => useHubController({ hub: false }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0]!;
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
  });
  await act(async () => {
    await hook.result.current.selectSession("saved");
  });
  expect(
    hook.result.current.chat.items.some(
      (item) => item.kind === "assistant" && item.text === "kept visible",
    ),
  ).toBe(true);
  await act(async () => {
    damaged = true;
    socket.onopen?.();
    for (let index = 0; index < 5; index++) await flushMicrotasks();
  });
  expect(hook.result.current.replayNote).toContain("已保留当前可见内容");
  await act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({
        method: "agent/streamEvent",
        params: {
          sessionId: "saved",
          hubEpoch: "new",
          hubSequence: 9,
          event: { type: "stream_request_start", turnNumber: 2 },
        },
      }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        method: "agent/streamEvent",
        params: {
          sessionId: "saved",
          hubEpoch: "new",
          hubSequence: 10,
          event: { type: "text_delta", text: "unverified tail" },
        },
      }),
    });
  });
  expect(
    hook.result.current.chat.items
      .filter((item) => item.kind === "assistant")
      .map((item) => item.text),
  ).toEqual(["kept visible"]);
});

test("unmount aborts an upload and never starts the next file in another project", async () => {
  environment();
  setApiProject(projectA);
  const requests: Array<{ path: string; signal: AbortSignal | null | undefined }> = [];
  let finish!: (response: Response) => void;
  globalThis.fetch = (async (path, init) => {
    requests.push({ path: String(path), signal: init?.signal });
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  }) as typeof fetch;
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  expect(Socket.instances[0].url).toBe(`ws://localhost/p/${projectA}/ws`);
  const files = [new File(["one"], "one.txt"), new File(["two"], "two.txt")];
  let uploading!: Promise<void>;
  await act(async () => {
    uploading = hook.result.current.addFiles(files as unknown as FileList);
    await flushMicrotasks();
  });
  expect(requests).toHaveLength(1);
  await hook.unmount();
  setApiProject(projectB);
  await act(async () => {
    finish(
      Response.json({
        id: "fixture-id",
        name: "one.txt",
        mimeType: "text/plain",
        size: 3,
        path: "/workspace/one.txt",
      }),
    );
    await uploading;
  });
  expect(requests[0].signal?.aborted).toBe(true);
  expect(requests[0].path).toStartWith(`/p/${projectA}/api/v1/uploads/`);
  expect(requests).toHaveLength(1);
  expect(Socket.instances[0].readyState).toBe(3);
});

test("all files in one pending upload retain its initial project scope", async () => {
  environment();
  setApiProject(projectA);
  const requests: string[] = [];
  globalThis.fetch = (async (path) => {
    requests.push(String(path));
    setApiProject(projectB);
    return Response.json({
      id: `file-${requests.length}`,
      name: "fixture.txt",
      mimeType: "text/plain",
      size: 3,
      path: "/workspace/fixture.txt",
    });
  }) as typeof fetch;
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  await act(async () => {
    await hook.result.current.addFiles([
      new File(["a"], "one.txt"),
      new File(["b"], "two.txt"),
    ] as unknown as FileList);
  });
  expect(requests).toHaveLength(2);
  for (const path of requests) expect(path).toStartWith(`/p/${projectA}/api/v1/uploads/`);
  expect(hook.result.current.files).toHaveLength(2);
});

test("removing a draft attachment discards its upload in the original project", async () => {
  environment();
  setApiProject(projectA);
  const requests: Array<{ path: string; method: string }> = [];
  globalThis.fetch = (async (path, init) => {
    requests.push({ path: String(path), method: init?.method ?? "GET" });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({
      id: "draft-file",
      name: "fixture.txt",
      mimeType: "text/plain",
      size: 3,
      path: "/workspace/fixture.txt",
    });
  }) as typeof fetch;
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  await act(async () => {
    await hook.result.current.addFiles([new File(["a"], "one.txt")] as unknown as FileList);
  });
  expect(hook.result.current.files.map((file) => file.id)).toEqual(["draft-file"]);
  setApiProject(projectB);
  await act(async () => {
    hook.result.current.removeFile("draft-file");
    await flushMicrotasks();
  });
  expect(hook.result.current.files).toEqual([]);
  expect(requests.filter((request) => request.method === "DELETE")).toEqual([
    { path: `/p/${projectA}/api/v1/uploads/draft-file`, method: "DELETE" },
  ]);
});

test("a submission awaiting delivery confirmation keeps the page-leave guard", async () => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  Socket.respond = (request) =>
    request.method === hubSubmit ? undefined : hubInputResponse(request);
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0];
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
    hook.result.current.setDraft("Only copy of this task");
  });
  expect(hook.result.current.hasUnsent).toBe(true);
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  // The run frame was handed to the socket, then the connection dropped
  // before any reply: the Hub may never have received it.
  await act(async () => {
    socket.close();
    for (let i = 0; i < 4; i++) await flushMicrotasks();
  });
  expect(hook.result.current.uncertain).toBe(true);
  expect(hook.result.current.draft).toBe("");
  expect(hook.result.current.hasUnsent).toBe(true);
});

test.each([
  "exact row",
  "missing row",
  "same text only",
  "live echo only",
  "injected row",
  "wrong session",
])("legacy reconnect confirms only the corresponding persisted user input (%s)", async (proof) => {
  environment();
  const writes: SocketRequest[] = [];
  const reads: SocketRequest[] = [];
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "PUT" && String(input).includes("/uploads/"))
      return Response.json({ id: "next-file", name: "next.txt", mimeType: "text/plain", size: 4 });
    return Response.json({ sessions: [] });
  }) as typeof fetch;
  Socket.respond = (request) => {
    if (request.method === "agent/run") {
      writes.push(request);
      return;
    }
    if (request.params.type === "output_journal")
      return {
        id: request.id,
        error: { code: -32602, message: "Unknown query type: output_journal" },
      };
    if (request.params.type !== "session_detail") return hubInputResponse(request);
    reads.push(request);
    const { clientMessageId } = writes[0]!.params;
    const row = {
      id: "saved-user",
      type: "message",
      data: { role: "user", content: "original", clientMessageId },
    };
    const transcript =
      proof === "exact row" || proof === "wrong session"
        ? [row]
        : proof === "same text only"
          ? [{ ...row, data: { ...row.data, clientMessageId: "another-input" } }]
          : proof === "injected row"
            ? [{ ...row, data: { ...row.data, injected: true } }]
            : [];
    return {
      id: request.id,
      result: {
        type: "session_detail",
        data: {
          state: {
            sessionId: proof === "wrong session" ? "other-session" : request.params.sessionId,
          },
          transcript,
          running: false,
          liveStream: {
            events:
              proof === "live echo only"
                ? [
                    {
                      sequence: 1,
                      event: { type: "session_user_message", text: "original", clientMessageId },
                    },
                  ]
                : [],
          },
        },
      },
    };
  };
  const hook = await renderHook(() => useHubController({ hub: false }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const open = (socket: Socket) => {
    socket.readyState = 1;
    socket.onopen?.();
  };
  await act(async () => {
    open(Socket.instances[0]!);
  });
  await act(async () => app().setDraft("original"));
  await act(async () => {
    expect(app().send()).toBe(true);
  });
  await act(async () => {
    Socket.instances[0]!.close();
  });
  expect(app().uncertain).toBe(true);
  await act(async () => app().setDraft("newer draft"));
  await act(async () => {
    await app().addFiles([
      new File(["data"], "next.txt", { type: "text/plain" }),
    ] as unknown as FileList);
    app().retryConnection();
    open(Socket.instances[1]!);
  });
  expect(reads.every((request) => request.params.sessionId === writes[0]!.params.sessionId)).toBe(
    true,
  );
  expect(reads.length).toBeGreaterThan(0);
  expect(app().running).toBe(false);
  expect(app().draft).toBe("newer draft");
  expect(app().files.map(({ id }) => id)).toEqual(["next-file"]);
  expect(writes).toHaveLength(1);
  console.log(
    "SV13_REPAIR_LEGACY_MOCK",
    JSON.stringify({
      proof,
      uncertain: app().uncertain,
      queries: reads.length,
      original: writes[0]!.params.clientMessageId,
    }),
  );
  const accepted = proof === "exact row";
  expect(app().uncertain).toBe(!accepted);
  await act(async () => {
    expect(app().send()).toBe(accepted);
  });
  expect(writes).toHaveLength(accepted ? 2 : 1);
  if (accepted) {
    expect(writes[1]!.params).toMatchObject({ task: "newer draft", uploadIds: ["next-file"] });
    expect(writes[1]!.params.clientMessageId).not.toBe(writes[0]!.params.clientMessageId);
  }
});

test("a late passcode detail from the previous scope leaves the new session and attachment in place", async () => {
  environment();
  setApiProject(projectA);
  const writes: SocketRequest[] = [];
  const held: SocketRequest[] = [];
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "PUT" && String(input).includes("/uploads/"))
      return Response.json({ id: "new-file", name: "new.txt", mimeType: "text/plain", size: 4 });
    return Response.json({ sessions: [] });
  }) as typeof fetch;
  Socket.respond = (request) => {
    if (request.method === "agent/run") writes.push(request);
    else if (request.params.type === "session_detail") held.push(request);
    else return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: false }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const open = (socket: Socket) => {
    socket.readyState = 1;
    socket.onopen?.();
  };
  await act(async () => {
    open(Socket.instances[0]!);
  });
  await act(async () => {
    app().setDraft("original scope");
  });
  await act(async () => {
    expect(app().send()).toBe(true);
  });
  await act(async () => {
    Socket.instances[0]!.close();
  });
  expect(app().uncertain).toBe(true);
  await act(async () => {
    app().retryConnection();
    open(Socket.instances[1]!);
  });
  const { sessionId, clientMessageId } = writes[0]!.params;
  expect(held.length).toBeGreaterThan(0);
  expect(held.every((request) => request.params.sessionId === sessionId)).toBe(true);
  await act(async () => {
    setApiProject(projectB);
    app().newSession();
    app().setDraft("new scope");
    await app().addFiles([
      new File(["data"], "new.txt", { type: "text/plain" }),
    ] as unknown as FileList);
  });
  await act(async () => {
    for (const request of held)
      Socket.instances[1]!.onmessage?.({
        data: JSON.stringify({
          id: request.id,
          result: {
            type: "session_detail",
            data: {
              state: { sessionId },
              running: false,
              transcript: [
                {
                  id: "saved-original",
                  type: "message",
                  data: {
                    role: "user",
                    clientMessageId,
                    content: "original scope",
                  },
                },
              ],
            },
          },
        }),
      });
  });
  expect(app().draft).toBe("new scope");
  expect(app().files.map(({ id }) => id)).toEqual(["new-file"]);
  expect(app().chat.items).toEqual([]);
  expect(writes).toHaveLength(1);
});

test.each(["empty", "different row"])(
  "a delayed Hub snapshot preserves the verified user line until the matching item (%s)",
  async (snapshot) => {
    environment();
    const submitted: SocketRequest[] = [];
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    Socket.respond = (request) => {
      if (request.method === hubSubmit) {
        submitted.push(request);
        return;
      }
      if (request.method === hubReceipt)
        return {
          id: request.id,
          result: { ...request.params, status: "accepted", turnId: "turn-1" },
        };
      expect(request.params.type).not.toBe("session_detail");
      return hubInputResponse(request);
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    const app = () => hook.result.current;
    const open = (socket: Socket) => {
      socket.readyState = 1;
      socket.onopen?.();
    };
    await act(async () => {
      open(Socket.instances[0]!);
    });
    await act(async () => app().setDraft("verified input"));
    await act(async () => {
      expect(app().send()).toBe(true);
    });
    const { sessionId, inputId } = submitted[0]!.params as Record<string, string>;
    // The Hub took the input; what it has published so far is the snapshot.
    hubV3.session(
      sessionId!,
      snapshot === "empty" ? [] : [{ clientMessageId: "old-id", user: "verified input" }],
    );
    hubV3.hold = ({ method }) => method === "session-v2/sessions/open";
    await act(async () => {
      Socket.instances[0]!.close();
    });
    await act(async () => app().setDraft("keep this draft"));
    await act(async () => {
      app().retryConnection();
      open(Socket.instances[1]!);
    });
    for (let i = 0; i < 4; i++)
      await act(async () => {
        await flushMicrotasks();
      });
    expect(submitted).toHaveLength(1);
    expect(hubV3.held.map(({ method }) => method)).toEqual(["session-v2/sessions/open"]);
    const visible = () =>
      shownInputs(app()).filter((item) => item.clientMessageId === inputId).length;
    expect(app().uncertain).toBe(false);
    expect(visible()).toBe(1);
    const deliver = (message: unknown) =>
      Socket.instances[1]!.onmessage?.({ data: JSON.stringify(message) });
    hubV3.hold = undefined;
    await act(async () => {
      deliver(hubV3.release(hubV3.held[0]!));
      for (let i = 0; i < 6; i++) await flushMicrotasks();
    });
    console.log(
      "SV13_REPAIR_SNAPSHOT",
      JSON.stringify({ snapshot, sessionId, inputId, after: visible() }),
    );
    expect(visible()).toBe(1);
    // The Hub publishes the input itself; it replaces the local line, never adds one.
    hubV3.publish(sessionId!, { clientMessageId: inputId, user: "verified input", answer: "done" });
    await act(async () => {
      await app().selectSession(sessionId!);
      for (let i = 0; i < 6; i++) await flushMicrotasks();
    });
    expect(visible()).toBe(1);
    expect(
      app().sessionFeed?.items.some(
        (item) => item.type === "userMessage" && item.clientMessageId === inputId,
      ),
    ).toBe(true);
    expect(app().sessionFeed?.optimistic).toEqual([]);
    expect(app().draft).toBe("keep this draft");
    expect(submitted).toHaveLength(1);
  },
);

test.each([
  { code: -32000, data: { delivery: "not_sent" }, restored: true },
  { code: -32602, data: undefined, restored: true },
  { code: -32000, data: undefined, restored: false },
  { code: -32603, data: undefined, restored: false },
])("only a proven Hub refusal gives the message back ($code, $data)", async (c) => {
  environment();
  const submitted: SocketRequest[] = [];
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as unknown as typeof fetch;
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === hubSubmit) {
      submitted.push(request);
      return { id, error: { code: c.code, message: "refused", data: c.data } };
    }
    if (method === hubReceipt) return { id, result: { ...params, status: "missing" } };
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0]!;
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
  });
  await act(async () => hook.result.current.setDraft("original input"));
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  expect(hook.result.current.uncertain).toBe(!c.restored);
  expect(hook.result.current.draft).toBe(c.restored ? "original input" : "");
  expect(submitted).toHaveLength(1);
});

test("the Hub workbench reconnects by exact input receipt and never resends an unresolved draft", async () => {
  environment();
  const submitted: SocketRequest[] = [];
  const checked: SocketRequest[] = [];
  const legacyRuns: SocketRequest[] = [];
  let accepted = false;
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "PUT" && String(input).includes("/uploads/"))
      return Response.json({ id: "owned-file", name: "draft.png", mimeType: "image/png", size: 3 });
    return Response.json({ sessions: [] });
  }) as typeof fetch;
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === hubSubmit) {
      submitted.push(request);
      return;
    }
    if (method === hubReceipt) {
      checked.push(request);
      return {
        id,
        result: accepted
          ? { ...params, status: "accepted", turnId: "durable-1" }
          : { ...params, status: "missing" },
      };
    }
    if (method === "agent/run") {
      legacyRuns.push(request);
      return;
    }
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const first = Socket.instances[0]!;
  const open = (socket: Socket) => {
    socket.readyState = 1;
    socket.onopen?.();
  };
  await act(async () => {
    open(first);
    await flushMicrotasks();
  });
  const sessionId = hook.result.current.activeId;
  await act(async () => {
    hook.result.current.setDraft("original input");
    await hook.result.current.addFiles([
      new File(["abc"], "draft.png", { type: "image/png" }),
    ] as unknown as FileList);
  });
  expect(hook.result.current.files.map(({ id }) => id)).toEqual(["owned-file"]);
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  expect(legacyRuns).toEqual([]);
  expect(submitted).toHaveLength(1);
  const { channel, input, ...key } = submitted[0]!.params;
  expect({ ...key, channel, input }).toMatchObject({
    hostId: hubHost,
    projectId: hubProject,
    sessionId,
    channel: "work",
    input: { task: "original input", uploadIds: ["owned-file"] },
  });
  expect(key.inputId).toBeString();
  expect(key.operationId).toBeString();
  expect(key.inputId).not.toBe(key.operationId);
  await act(async () => {
    first.close();
    await flushMicrotasks();
    hook.result.current.retryConnection?.();
    open(Socket.instances[1]!);
    await flushMicrotasks();
  });
  // The shared client reconciles once on connect. The page consumes its receipt.
  const afterReconnect = checked.length;
  expect(afterReconnect).toBe(1);
  expect(checked.every(({ params }) => JSON.stringify(params) === JSON.stringify(key))).toBe(true);
  expect(hook.result.current.uncertain).toBe(true);
  expect(hook.result.current.hasUnsent).toBe(true);
  expect(hook.result.current.draft).toBe("");
  expect(hook.result.current.localDrafts).toMatchObject([
    { sessionId, draft: { text: "original input", files: [{ id: "owned-file" }] } },
  ]);
  await act(async () => {
    hook.result.current.setDraft("newer input");
  });
  expect(hook.result.current.send()).toBe(false);
  accepted = true;
  // The Hub registered the Session with the input; it has not published it yet.
  hubV3.session(sessionId);
  await act(async () => {
    Socket.instances[1]!.onmessage?.({
      data: JSON.stringify({
        method: "serve/sessionStatus",
        params: { sessionId, running: false },
      }),
    });
    await flushMicrotasks();
  });
  // An idle notification says nothing about this specific input.
  expect(hook.result.current.uncertain).toBe(true);
  expect(checked).toHaveLength(afterReconnect);
  await act(async () => {
    // After "missing", the next scheduled lookup checks the same key.
    for (let i = 0; i < 80 && checked.length === afterReconnect; i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    for (let i = 0; i < 6; i++) await flushMicrotasks();
  });
  expect(checked).toHaveLength(afterReconnect + 1);
  expect(hook.result.current.uncertain).toBe(false);
  expect(hook.result.current.draft).toBe("newer input");
  expect(hook.result.current.sessionFeed?.items).toEqual([]);
  expect(hook.result.current.sessionFeed?.optimistic).toEqual([
    {
      text: "original input",
      clientMessageId: key.inputId,
      attachmentNames: ["draft.png"],
      status: "accepted",
    },
  ]);
  expect(submitted).toHaveLength(1);
  expect(checked.length).toBeGreaterThan(afterReconnect);
  expect(checked.every(({ params }) => JSON.stringify(params) === JSON.stringify(key))).toBe(true);
  console.log(
    "SV13_WEB_COUNTS",
    JSON.stringify({
      controller: import.meta.resolve("./useHubController.js"),
      sharedClient: import.meta.resolve("@cjhyy/code-shell-session-client"),
      submit: submitted.map(({ id, params }) => ({
        transport: id,
        inputId: params.inputId,
        operationId: params.operationId,
      })),
      receipts: checked.map(({ id, params }) => ({
        transport: id,
        inputId: params.inputId,
        operationId: params.operationId,
      })),
      visibleRows: shownInputs(hook.result.current).length,
    }),
  );
});

test("a rejected send keeps its task when a follow-up was typed meanwhile", async () => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const runs: SocketRequest[] = [];
  Socket.respond = (request) => {
    if (request.method === hubSubmit) {
      runs.push(request);
      return undefined;
    }
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0];
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
    hook.result.current.setDraft("Original long task");
  });
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  await act(async () => {
    hook.result.current.setDraft("Follow-up question");
  });
  await act(async () => {
    const { channel: _channel, input: _input, ...key } = runs[0]!.params;
    socket.onmessage?.({
      data: JSON.stringify({
        jsonrpc: "2.0",
        id: runs[0]!.id,
        result: {
          receipt: { ...key, status: "rejected", message: "Configuration is being updated" },
        },
      }),
    });
    for (let i = 0; i < 4; i++) await flushMicrotasks();
  });
  expect(hook.result.current.draft).toBe("Original long task\n\nFollow-up question");
  expect(hook.result.current.error).toContain("之后输入的内容也已保留");
  expect(runs).toHaveLength(1);
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  expect(runs).toHaveLength(2);
  expect(runs[1]!.params.inputId).not.toBe(runs[0]!.params.inputId);
  expect(runs[1]!.params.operationId).not.toBe(runs[0]!.params.operationId);
});

test.each(["read-only protocol", "foreign session"])(
  "Hub preserves editable drafts on %s",
  async (mode) => {
    environment();
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    const writes: string[] = [];
    const opened: string[] = [];
    Socket.respond = (request) => {
      if (request.method === hubSubmit || request.method === "agent/run")
        writes.push(request.method);
      if (request.method === "session-v2/sessions/open")
        opened.push(request.params.sessionId as string);
      // A Hub without Session v3 can only be viewed; it is never used to send.
      if (mode === "read-only protocol" && request.method === "initialize")
        return {
          id: request.id,
          result: {
            sessionVersion: 2,
            hostId: hubHost,
            capabilities: { methods: [], maxPageFrames: 64 },
          },
        };
      return hubInputResponse(request);
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    await act(async () => {
      Socket.instances[0]!.readyState = 1;
      Socket.instances[0]!.onopen?.();
      await flushMicrotasks();
    });
    // A Session the Hub refuses (-32010) is shown as denied, never read another way.
    if (mode === "foreign session")
      await act(async () => {
        await hook.result.current.selectSession("not-in-this-hub");
        await flushMicrotasks();
      });
    await act(async () => hook.result.current.setDraft("read-only draft"));
    await act(async () => {
      // Refused before anything is sent: the draft and attachments stay in the composer.
      expect(hook.result.current.send()).toBe(false);
      await flushMicrotasks();
    });
    expect(writes).toEqual([]);
    expect(hook.result.current.error).toContain(
      mode === "read-only protocol" ? "仅供查看" : "草稿已保留",
    );
    expect(hook.result.current.draft).toBe("read-only draft");
    expect(hook.result.current.uncertain).toBe(false);
    expect(opened).toEqual(mode === "foreign session" ? ["not-in-this-hub"] : []);
    if (mode === "foreign session")
      expect(hook.result.current.sessionFeed).toMatchObject({ phase: "failed", items: [] });
  },
);

test("Hub pages keep the shown checkpoint while an older page, live hints and the end of the run cross", async () => {
  environment();
  setApiProject(projectA);
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const target = "paged-session";
  const long = "多页𠮷".repeat(17500);
  // Eleven turns: the first page shows the newest ten, the oldest stays behind.
  hubV3.session(
    target,
    [
      { clientMessageId: "input-id", user: "original", answer: "first answer" },
      ...Array.from({ length: 10 }, (_, i) => ({
        clientMessageId: `later-${i}`,
        user: `later ${i}`,
        answer: `reply ${i}`,
      })),
    ],
    { runState: "running" },
  );
  const oldQueries: SocketRequest[] = [];
  Socket.respond = (request) => {
    if (
      ["serve/sessionOutputPage", "session-v2/resolve"].includes(request.method) ||
      ["session_detail", "output_journal", "output_coverage"].includes(String(request.params.type))
    )
      oldQueries.push(request);
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const ws = Socket.instances[0]!;
  const deliver = (message: unknown) => ws.onmessage?.({ data: JSON.stringify(message) });
  const settle = async () => {
    for (let i = 0; i < 8; i++) await flushMicrotasks();
  };
  const texts = () =>
    (app().sessionFeed?.items ?? []).map((item) =>
      item.type === "userMessage" || item.type === "agentMessage" ? item.text.text : item.type,
    );
  // Live hints are never replayed into the record.
  const hint = () =>
    deliver({
      method: "agent/streamEvent",
      params: {
        sessionId: target,
        event: { type: "text_delta", text: "must not replay the live hint" },
      },
    });
  await act(async () => {
    ws.readyState = 1;
    ws.onopen?.();
    await settle();
  });
  await act(async () => {
    await app().selectSession(target);
    await settle();
  });
  expect(app().sessionFeed?.hasOlder).toBe(true);
  expect(texts()[0]).toBe("later 0");
  hubV3.hold = ({ method }) => method === "session-v2/turns/list";
  await act(async () => {
    void app().sessionFeed!.loadOlder!().catch(() => {});
    await settle();
  });
  const older = hubV3.held[0]!;
  hubV3.hold = undefined;
  // The run ends with a long answer while the older page is on the wire.
  hubV3.publish(target, { clientMessageId: "final-id", user: "final", answer: "tail:" + long });
  await act(async () => {
    hint();
    deliver({ method: "serve/sessionStatus", params: { sessionId: target, running: false } });
    await settle();
  });
  await act(async () => {
    await app().selectSession(target);
    await settle();
  });
  await act(async () => {
    hint();
    deliver(hubV3.release(older));
    await settle();
  });
  // A page that crossed a newer read is dropped and asked for again.
  for (let i = 0; i < 4 && app().sessionFeed?.hasOlder; i++)
    await act(async () => {
      await app().sessionFeed!.loadOlder!().catch(() => {});
      await settle();
    });
  expect(app().sessionFeed?.hasOlder).toBeFalsy();
  const expected = [
    "original",
    "first answer",
    ...Array.from({ length: 10 }, (_, i) => [`later ${i}`, `reply ${i}`]).flat(),
    "final",
  ];
  expect(texts().slice(0, -1)).toEqual(expected);
  expect(texts().join("")).not.toContain("must not replay");
  // The last answer is a preview; its full text is read back by range.
  const answer = app().sessionFeed!.items.at(-1)!;
  expect(answer).toMatchObject({ type: "agentMessage", text: { truncated: true } });
  const full = await readHubField(app().sessionFeed!.readRange!, answer, "text");
  expect(full).toEqual({ status: "ok", text: "tail:" + long });
  expect(oldQueries).toEqual([]);
  // A dropped connection reconciles from the shown watermark: nothing is lost or repeated.
  const shown = texts();
  await act(async () => {
    ws.close();
    app().retryConnection();
    Socket.instances[1]!.readyState = 1;
    Socket.instances[1]!.onopen?.();
    await settle();
  });
  expect(texts()).toEqual(shown);
  console.log(
    "SV13_WEB_OUTPUT",
    JSON.stringify({
      sessionId: target,
      inputId: "input-id",
      receipts: 0,
      reads: hubV3.requests.map(({ method }) => method).filter((m) => m.startsWith("session-v2/")),
      rows: texts().length,
    }),
  );
  // A late open for the previous project never reaches a draft of the next one.
  const next = Socket.instances[1]!;
  hubV3.hold = ({ method }) => method === "session-v2/sessions/open";
  await act(async () => {
    void app().selectSession(target);
    await settle();
  });
  const late = hubV3.held[0];
  hubV3.hold = undefined;
  await act(async () => {
    setApiProject(projectB);
    app().newSession();
    app().setDraft("draft in second project");
    if (late) next.onmessage?.({ data: JSON.stringify(hubV3.release(late)) });
    await settle();
  });
  expect(app().sessionFeed).toMatchObject({ phase: "empty", items: [] });
  expect(app().draft).toBe("draft in second project");
  await act(async () => {
    next.onclose?.({ code: 4401 });
    await settle();
  });
  expect(app().sessionFeed?.items ?? []).toEqual([]);
  expect(app().sessions).toEqual([]);
  expect(oldQueries).toEqual([]);
});

const concurrentHubPages = [
  ["HF", "HF", false],
  ["HF", "FH", false],
  ["FH", "HF", false],
  ["FH", "FH", false],
  ["HF", "HF", true],
  ["HF", "FH", true],
  ["FH", "HF", true],
  ["FH", "FH", true],
] as const;

/**
 * v3: an older page (`turns/list`, H) and a re-read of the shown Session
 * (`sessions/changes`, F) race in every request and reply order. The view
 * ends with every turn exactly once, in order, and never drops a shown item.
 * `leave`: a reply for a Session the page left is never shown in the draft.
 */
async function checkConcurrentHubPages(
  requests: string,
  replies: string,
  empty: boolean,
  leave: boolean,
) {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const sessionId = "concurrent-pages";
  const turns = Array.from({ length: 12 }, (_, i) => ({
    clientMessageId: `input-${i + 1}`,
    user: `question ${i + 1}`,
    answer: `answer ${i + 1}`,
  }));
  hubV3.session(sessionId, turns);
  Socket.respond = (request) => {
    expect(["serve/sessionOutputPage", "session-v2/resolve"]).not.toContain(request.method);
    expect(request.params.type).not.toBe("session_detail");
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const ws = Socket.instances[0]!;
  await act(async () => {
    ws.readyState = 1;
    ws.onopen?.();
    await flushMicrotasks();
  });
  await act(async () => {
    await app().selectSession(sessionId);
    await flushMicrotasks();
  });
  const texts = () =>
    (app().sessionFeed?.items ?? []).map((item) =>
      item.type === "userMessage" || item.type === "agentMessage" ? item.text.text : item.type,
    );
  // The first page holds the newest ten turns; two older ones remain.
  expect(app().sessionFeed?.hasOlder).toBe(true);
  expect(texts()).toHaveLength(20);
  expect(texts()[0]).toBe("question 3");
  hubV3.hold = ({ method }) =>
    method === "session-v2/turns/list" || method === "session-v2/sessions/changes";
  for (const direction of requests) {
    await act(async () => {
      if (direction === "H") void app().sessionFeed!.loadOlder!().catch(() => {});
      else void app().selectSession(sessionId);
      await flushMicrotasks();
    });
  }
  const held = () =>
    hubV3.held.map(({ method }) => (method === "session-v2/turns/list" ? "H" : "F")).join("");
  expect(held()).toBe(requests);
  if (!empty)
    hubV3.publish(sessionId, {
      clientMessageId: "input-13",
      user: "question 13",
      answer: "answer 13",
    });
  for (const direction of replies) {
    const before = texts();
    const request = hubV3.held.find(
      ({ method }) => (method === "session-v2/turns/list") === (direction === "H"),
    )!;
    await act(async () => {
      ws.onmessage?.({ data: JSON.stringify(hubV3.release(request)) });
      for (let i = 0; i < 6; i++) await flushMicrotasks();
    });
    // Nothing shown before a reply disappears because of it.
    for (const text of before) expect(texts()).toContain(text);
  }
  hubV3.hold = undefined;
  // A reply that crossed a re-read may be repeated once; the view settles complete.
  for (let i = 0; i < 4 && app().sessionFeed?.hasOlder; i++)
    await act(async () => {
      await app().sessionFeed!.loadOlder!().catch(() => {});
      await flushMicrotasks();
    });
  const count = empty ? 12 : 13;
  expect(app().sessionFeed?.hasOlder).toBeFalsy();
  expect(texts()).toEqual(
    Array.from({ length: count }, (_, i) => [`question ${i + 1}`, `answer ${i + 1}`]).flat(),
  );
  expect(app().sessionFeed?.optimistic).toEqual([]);
  if (leave) {
    await act(async () => {
      app().newSession();
    });
    hubV3.hold = ({ method }) => method === "session-v2/sessions/open";
    await act(async () => {
      void app().selectSession(sessionId);
      await flushMicrotasks();
    });
    const late = hubV3.held[0]!;
    await act(async () => {
      app().newSession();
      ws.onmessage?.({ data: JSON.stringify(hubV3.release(late)) });
      for (let i = 0; i < 6; i++) await flushMicrotasks();
    });
    expect(app().activeId).not.toBe(sessionId);
    expect(app().sessionFeed).toMatchObject({ phase: "empty", items: [] });
  }
  expect(hubV3.requests.some(({ method }) => method === "session-v2/sessions/submitInput")).toBe(
    false,
  );
}

test.each(concurrentHubPages)(
  "Hub merges concurrent page requests %s, replies %s, empty forward %s",
  async (requests, replies, empty) => {
    await checkConcurrentHubPages(requests, replies, empty, false);
  },
);

test.each(concurrentHubPages)(
  "Hub ignores a late page for a Session left for a draft after requests %s, replies %s, empty forward %s",
  async (requests, replies, empty) => {
    await checkConcurrentHubPages(requests, replies, empty, true);
  },
);

test("a late Hub receipt for a previous workspace cannot restore over a new draft", async () => {
  environment();
  setApiProject(projectA);
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const submits: SocketRequest[] = [];
  Socket.respond = (request) => {
    if (request.method === hubSubmit) {
      submits.push(request);
      return;
    }
    return hubInputResponse(request);
  };
  const old = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => old.unmount());
  const oldSocket = Socket.instances[0]!;
  await act(async () => {
    oldSocket.readyState = 1;
    oldSocket.onopen?.();
    await flushMicrotasks();
    old.result.current.setDraft("original workspace");
  });
  await act(async () => {
    expect(old.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  expect(oldSocket.url).toContain(`/p/${projectA}/ws`);
  const [original] = submits;
  const { channel: _channel, input: _input, ...key } = original!.params;
  setApiProject(projectB);
  const current = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => current.unmount());
  const newSocket = Socket.instances[1]!;
  await act(async () => {
    newSocket.readyState = 1;
    newSocket.onopen?.();
    await flushMicrotasks();
    current.result.current.newSession();
  });
  await act(async () => {
    current.result.current.setDraft("new workspace");
    oldSocket.onmessage?.({
      data: JSON.stringify({
        id: original!.id,
        result: { receipt: { ...key, status: "rejected", message: "old reply" } },
      }),
    });
    await flushMicrotasks();
  });
  expect(newSocket.url).toContain(`/p/${projectB}/ws`);
  expect(current.result.current.draft).toBe("new workspace");
  expect(current.result.current.chat.items).toEqual([]);
  expect(current.result.current.error).toBe("");
  expect(submits).toHaveLength(1);
});

/**
 * A Session running on the Hub, shown from its published v3 items. Live
 * `agent/streamEvent` fragments and run-status notices never feed the view:
 * it follows the Hub through `sessions/changes`, polled while in front.
 */
/** Full history opens; a row check (`itemsView: notLoaded`) reads no history. */
const historyOpens = () =>
  hubV3.requests.filter(
    ({ method, params }) =>
      method === "session-v2/sessions/open" &&
      (params.initialTurnsPage as { itemsView?: string } | undefined)?.itemsView !== "notLoaded",
  );

async function runningHubSession() {
  environment();
  hubV3.session(
    "running-legacy",
    [{ clientMessageId: "c-1", user: "question", answer: "saved step" }],
    { runState: "running" },
  );
  hubV3.session("other-session", [{ clientMessageId: "o-1", user: "elsewhere" }]);
  globalThis.fetch = (async () => Response.json({})) as typeof fetch;
  Socket.respond = (request) => {
    expect(request.params.type).not.toBe("session_detail");
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0]!;
  const settle = async () => {
    for (let index = 0; index < 8; index++) await flushMicrotasks();
  };
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await settle();
  });
  const deliver = (message: unknown) => socket.onmessage?.({ data: JSON.stringify(message) });
  const reads = (sessionId = "running-legacy") =>
    hubV3.requests.filter(
      ({ method, params }) =>
        [
          "session-v2/sessions/open",
          "session-v2/sessions/changes",
          "session-v2/turns/list",
        ].includes(method) && params.sessionId === sessionId,
    ).length;
  return {
    hook,
    settle,
    reads,
    deliver,
    app: () => hook.result.current,
    assistantText: () =>
      (hook.result.current.sessionFeed?.items ?? [])
        .flatMap((item) => (item.type === "agentMessage" ? [item.text.text] : []))
        .join("|"),
    /** Wait for the shared client's next foreground poll (every 1.5 s). */
    poll: async () => {
      await act(async () => {
        await Bun.sleep(1700);
        await settle();
      });
    },
    finish: () =>
      hubV3.publish("running-legacy", {
        clientMessageId: "c-2",
        user: "more",
        answer: "fresh tail",
      }),
    live: (
      hubSequence: number,
      event: Record<string, unknown>,
      hubEpoch = "hub-epoch",
      sessionId = "running-legacy",
    ) =>
      deliver({ method: "agent/streamEvent", params: { sessionId, hubEpoch, hubSequence, event } }),
    status: (running: boolean, sessionId = "running-legacy") =>
      deliver({ method: "serve/sessionStatus", params: { sessionId, running } }),
  };
}

test("a running Hub Session shows only published items and ignores identity-less live output", async () => {
  const f = await runningHubSession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
    await f.settle();
  });
  expect(f.reads()).toBeGreaterThan(0);
  expect(f.assistantText()).toBe("saved step");
  await act(async () => {
    f.live(5, { type: "text_delta", text: "stale" });
    f.live(6, { type: "text_delta", text: "fresh" });
    f.live(7, { type: "text_delta", text: "foreign" }, "other-epoch");
    f.live(8, { type: "session_user_message", text: "question", clientMessageId: "c-2" });
    f.live(9, { type: "session_user_message", text: "question", clientMessageId: "c-2" });
    await f.settle();
  });
  expect(f.assistantText()).toBe("saved step");
  expect(shownInputs(f.app())).toEqual([{ clientMessageId: "c-1", text: "question" }]);
  expect(f.app().replayNote).toBeNull();
});

test("a spectator reaches the authoritative record once the run ends, without re-reading on status", async () => {
  const f = await runningHubSession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
    await f.settle();
  });
  const opens = historyOpens().length;
  f.finish();
  await act(async () => {
    f.status(false);
    f.status(false);
    await f.settle();
  });
  // A terminal notice is not a read trigger; the next poll brings the tail.
  expect(historyOpens()).toHaveLength(opens);
  await f.poll();
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(f.app().replayNote).toBeNull();
  expect(f.app().chat.run).not.toBe("running");
  expect(historyOpens()).toHaveLength(opens);
});

test("a terminal status that crosses an in-flight open still converges to the published record", async () => {
  const f = await runningHubSession();
  hubV3.hold = ({ method }) => method === "session-v2/sessions/open";
  let selected!: Promise<unknown>;
  await act(async () => {
    selected = f.app().selectSession("running-legacy");
    await f.settle();
  });
  expect(hubV3.held).toHaveLength(1);
  hubV3.hold = undefined;
  // The answer on the wire predates the end of the run.
  const early = hubV3.release(hubV3.held[0]!);
  f.finish();
  await act(async () => {
    f.status(false);
    f.status(false);
    await f.settle();
  });
  await act(async () => {
    f.deliver(early);
    await selected;
    await f.settle();
  });
  expect(f.assistantText()).toBe("saved step");
  await f.poll();
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(historyOpens()).toHaveLength(1);
});

test("another Session's terminal status and live output do not read the shown Session", async () => {
  const f = await runningHubSession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
    await f.settle();
  });
  const before = f.reads();
  await act(async () => {
    f.status(false, "other-session");
    f.live(6, { type: "text_delta", text: "elsewhere" }, "hub-epoch", "other-session");
    await f.settle();
  });
  expect(f.reads()).toBe(before);
  expect(f.reads("other-session")).toBe(0);
  expect(f.assistantText()).toBe("saved step");
});

test("a failed poll keeps saved content and the next poll brings the tail", async () => {
  const f = await runningHubSession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
    await f.settle();
  });
  let failures = 0;
  const respond = Socket.respond!;
  Socket.respond = (request) => {
    if (request.method === "session-v2/sessions/changes" && failures++ === 0)
      return { id: request.id, error: { code: -32000, message: "storage busy" } };
    return respond(request);
  };
  f.finish();
  await f.poll();
  expect(failures).toBeGreaterThan(0);
  expect(f.assistantText()).toContain("saved step");
  for (let i = 0; i < 3 && f.assistantText() !== "saved step|fresh tail"; i++) {
    if (f.app().sessionFeed?.retry)
      await act(async () => {
        f.app().sessionFeed!.retry!();
        await f.settle();
      });
    else await f.poll();
  }
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(f.app().replayNote).toBeNull();
});

test("identical Hub text sent twice uses two input IDs, each accepted once and never resubmitted", async () => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const submitted: SocketRequest[] = [];
  Socket.respond = (request) => {
    const { method } = request;
    if (method === hubSubmit) {
      submitted.push(request);
      // The fixture Hub accepts and publishes it as a v3 user item.
      return hubV3.respond(request);
    }
    if (method === "agent/run") throw new Error("Hub input must not use the legacy run frame");
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const socket = Socket.instances[0]!;
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    await flushMicrotasks();
  });
  for (let round = 0; round < 2; round++) {
    await act(async () => {
      hook.result.current.setDraft("same words");
    });
    await act(async () => {
      expect(hook.result.current.send()).toBe(true);
      for (let index = 0; index < 6; index++) await flushMicrotasks();
    });
    expect(hook.result.current.uncertain).toBe(false);
    // The Hub ends the run; only then is the next input taken.
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          method: "serve/sessionStatus",
          params: { sessionId: hook.result.current.activeId, running: false },
        }),
      });
      for (let index = 0; index < 6; index++) await flushMicrotasks();
    });
  }
  expect(submitted).toHaveLength(2);
  expect(submitted.map(({ params }) => (params.input as { task: string }).task)).toEqual([
    "same words",
    "same words",
  ]);
  const [a, b] = submitted.map(({ params }) => params);
  expect(a.inputId).not.toBe(b.inputId);
  expect(a.operationId).not.toBe(b.operationId);
  expect(a.sessionId).toBe(b.sessionId);
  expect(shownInputs(hook.result.current)).toEqual([
    { clientMessageId: a.inputId, text: "same words" },
    { clientMessageId: b.inputId, text: "same words" },
  ]);
  expect(hook.result.current.draft).toBe("");
});
