import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { useHubController } from "./useHubController.js";

const projectA = "12345678-1234-1234-1234-1234567890ab";
const projectB = "12345678-1234-1234-1234-1234567890cd";
const hubHost = "fixture-hub-host";
const hubProject = "fixture-hub-project";
const hubSubmit = "session-v2/sessions/submitInput";
const hubReceipt = "session-v2/sessions/getInputReceipt";
type SocketRequest = Parameters<NonNullable<typeof Socket.respond>>[0];
function hubInputResponse({ id, method, params }: SocketRequest) {
  if (method === "initialize") return { id, result: {
    sessionVersion: 2, hostId: hubHost,
    capabilities: {
      methods: ["session-v2/projects/list"], maxPageFrames: 64,
      inputReceipts: true, ordinaryInput: true,
    },
  } };
  if (method === "session-v2/projects/list")
    return { id, result: { hostId: hubHost, projects: [{ projectId: hubProject, name: "Fixture" }] } };
  if (method === "session-v2/resolve") {
    expect(params.allowFresh).toBe(true);
    return { id, result: { kind: "fresh", projectId: hubProject } };
  }
  if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
  return { id, result: { type: "sessions", data: [] } };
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
    if (request.method === "initialize" &&
        (response === undefined || (response as { result?: { type?: string } })?.result?.type === "sessions"))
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

test.each([200, 500, 401])(
  "a late inactive title refresh survives an older session-list response %i",
  async (status) => {
    environment();
    const original = {
      sessionId: "inactive-title-owner",
      title: "Original title",
      cwd: "/owned",
      startedAt: 1,
      model: "owned",
      status: "completed",
      turnCount: 1,
    };
    let latest = original,
      hold = false,
      finishOld!: (response: Response) => void;
    globalThis.fetch = (async (path) => {
      if (!String(path).includes("/api/v1/sessions")) return Response.json({});
      if (hold) {
        hold = false;
        return new Promise<Response>((resolve) => {
          finishOld = resolve;
        });
      }
      return Response.json({ sessions: [latest] });
    }) as typeof fetch;
    Socket.respond = ({ id, method }) =>
      method === "serve/approval.snapshot"
        ? { id, result: { approvals: [], leases: [] } }
        : { id, result: { type: "sessions", data: [] } };
    let authLost = 0;
    const onAuthLost = () => {
      authLost++;
    };
    const hook = await renderHook(() => useHubController({ hub: true, onAuthLost }));
    cleanups.push(() => hook.unmount());
    const socket = Socket.instances[0];
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
      await flushMicrotasks();
      hook.result.current.setDraft("Current session draft");
    });
    const active = hook.result.current.activeId;
    const version = hook.result.current.sessionsVersion;
    let older!: Promise<void>;
    await act(async () => {
      hold = true;
      older = hook.result.current.refreshSessions();
      await flushMicrotasks();
      latest = { ...original, title: "Authoritative late title" };
      socket.onmessage?.({
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/streamEvent",
          params: {
            sessionId: original.sessionId,
            event: { type: "session_title", sessionId: original.sessionId, title: latest.title },
          },
        }),
      });
      for (let i = 0; i < 4; i++) await flushMicrotasks();
    });
    expect(hook.result.current.sessions[0].title).toBe(latest.title);
    expect(hook.result.current.sessionsVersion).toBe(version + 1);
    await act(async () => {
      finishOld(
        Response.json(status === 200 ? { sessions: [original] } : { error: "Older list failed" }, {
          status,
        }),
      );
      await older;
      await flushMicrotasks();
    });
    expect(hook.result.current.sessions[0].title).toBe(latest.title);
    expect(hook.result.current.activeId).toBe(active);
    expect(hook.result.current.draft).toBe("Current session draft");
    expect(hook.result.current.chat.title).not.toBe(latest.title);
    expect(hook.result.current.error).toBe("");
    expect(authLost).toBe(status === 401 ? 1 : 0);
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
  const session = {
    sessionId: "saved",
    cwd: "/fixture",
    startedAt: 1,
    model: "fixture",
    status: "completed",
    turnCount: 1,
  };
  globalThis.fetch = (async () => Response.json({ sessions: [session] })) as typeof fetch;
  let resumed = false;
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
  Socket.respond = ({ id, method, params }) => {
    methods.push(method);
    if (method === "serve/approval.snapshot")
      return { id, result: { approvals: [approval], leases: [lease] } };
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
            transcript: [
              { message: { role: "assistant", content: resumed ? "restored tail" : "old prefix" } },
            ],
            running: false,
          },
        },
      };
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
  await act(async () => {
    resumed = true;
    window.dispatchEvent(new Event("focus"));
    for (let i = 0; i < 6; i++) await flushMicrotasks();
  });
  expect(hook.result.current.approvals).toHaveLength(1);
  expect(hook.result.current.approvals[0]).toEqual({ id: "pending-one", sessionId: "saved" });
  const card = (hook.result.current.approvalContent as any[])[0];
  expect(card.props.payload).toEqual(approval);
  expect(card.props.busy).toBe(true);
  expect(
    hook.result.current.chat.items.some(
      (item) => item.kind === "assistant" && item.text === "restored tail",
    ),
  ).toBe(true);
  expect(methods.filter((method) => method === "serve/approval.snapshot")).toHaveLength(1);
  expect(methods.filter((method) => method === "agent/run" || method === "agent/approve")).toEqual(
    [],
  );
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
      if (change === "submit")
        (hook.result.current.approvalContent as any[])[0].props.onDecide(approval, true);
      else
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
  Socket.respond = (request) => request.method === hubSubmit ? undefined : hubInputResponse(request);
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

test.each(["exact row", "missing row", "same text only", "live echo only", "injected row", "wrong session"])(
  "legacy reconnect confirms only the corresponding persisted user input (%s)",
  async (proof) => {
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
        return { id: request.id, error: { code: -32602, message: "Unknown query type: output_journal" } };
      if (request.params.type !== "session_detail") return hubInputResponse(request);
      reads.push(request);
      const { clientMessageId } = writes[0]!.params;
      const row = { id: "saved-user", type: "message", data: { role: "user", content: "original", clientMessageId } };
      const transcript = proof === "exact row" || proof === "wrong session" ? [row]
        : proof === "same text only" ? [{ ...row, data: { ...row.data, clientMessageId: "another-input" } }]
          : proof === "injected row" ? [{ ...row, data: { ...row.data, injected: true } }] : [];
      return { id: request.id, result: { type: "session_detail", data: {
        state: { sessionId: proof === "wrong session" ? "other-session" : request.params.sessionId },
        transcript, running: false,
        liveStream: { events: proof === "live echo only"
          ? [{ sequence: 1, event: { type: "session_user_message", text: "original", clientMessageId } }] : [] },
      } } };
    };
    const hook = await renderHook(() => useHubController({ hub: false }));
    cleanups.push(() => hook.unmount());
    const app = () => hook.result.current;
    const open = (socket: Socket) => {
      socket.readyState = 1;
      socket.onopen?.();
    };
    await act(async () => { open(Socket.instances[0]!); });
    await act(async () => app().setDraft("original"));
    await act(async () => { expect(app().send()).toBe(true); });
    await act(async () => { Socket.instances[0]!.close(); });
    expect(app().uncertain).toBe(true);
    await act(async () => app().setDraft("newer draft"));
    await act(async () => {
      await app().addFiles([new File(["data"], "next.txt", { type: "text/plain" })] as unknown as FileList);
      app().retryConnection();
      open(Socket.instances[1]!);
    });
    expect(reads.every((request) => request.params.sessionId === writes[0]!.params.sessionId)).toBe(true);
    expect(reads.length).toBeGreaterThan(0);
    expect(app().running).toBe(false);
    expect(app().draft).toBe("newer draft");
    expect(app().files.map(({ id }) => id)).toEqual(["next-file"]);
    expect(writes).toHaveLength(1);
    console.log("SV13_REPAIR_LEGACY_MOCK", JSON.stringify({
      proof, uncertain: app().uncertain, queries: reads.length, original: writes[0]!.params.clientMessageId,
    }));
    const accepted = proof === "exact row";
    expect(app().uncertain).toBe(!accepted);
    await act(async () => { expect(app().send()).toBe(accepted); });
    expect(writes).toHaveLength(accepted ? 2 : 1);
    if (accepted) {
      expect(writes[1]!.params).toMatchObject({ task: "newer draft", uploadIds: ["next-file"] });
      expect(writes[1]!.params.clientMessageId).not.toBe(writes[0]!.params.clientMessageId);
    }
  },
);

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
  await act(async () => { open(Socket.instances[0]!); });
  await act(async () => { app().setDraft("original scope"); });
  await act(async () => { expect(app().send()).toBe(true); });
  await act(async () => { Socket.instances[0]!.close(); });
  expect(app().uncertain).toBe(true);
  await act(async () => { app().retryConnection(); open(Socket.instances[1]!); });
  const { sessionId, clientMessageId } = writes[0]!.params;
  expect(held.length).toBeGreaterThan(0);
  expect(held.every((request) => request.params.sessionId === sessionId)).toBe(true);
  await act(async () => {
    setApiProject(projectB);
    app().newSession();
    app().setDraft("new scope");
    await app().addFiles([new File(["data"], "new.txt", { type: "text/plain" })] as unknown as FileList);
  });
  await act(async () => {
    for (const request of held) Socket.instances[1]!.onmessage?.({ data: JSON.stringify({
      id: request.id, result: { type: "session_detail", data: {
        state: { sessionId }, running: false,
        transcript: [{ id: "saved-original", type: "message", data: {
          role: "user", clientMessageId, content: "original scope",
        } }],
      } },
    }) });
  });
  expect(app().draft).toBe("new scope");
  expect(app().files.map(({ id }) => id)).toEqual(["new-file"]);
  expect(app().chat.items).toEqual([]);
  expect(writes).toHaveLength(1);
});

test.each(["empty", "different row"])(
  "a delayed Hub snapshot preserves the verified user line until the matching stream (%s)",
  async (snapshot) => {
    environment();
    const submitted: SocketRequest[] = [];
    const held: SocketRequest[] = [];
    globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
    Socket.respond = (request) => {
      if (request.method === hubSubmit) {
        submitted.push(request);
        return;
      }
      if (request.method === hubReceipt)
        return { id: request.id, result: { ...request.params, status: "accepted", turnId: "durable-input" } };
      if (request.params.type === "session_detail") {
        held.push(request);
        return;
      }
      if (request.params.type === "output_journal")
        return { id: request.id, error: { code: -32602, message: "Unknown query type: output_journal" } };
      return hubInputResponse(request);
    };
    const hook = await renderHook(() => useHubController({ hub: true }));
    cleanups.push(() => hook.unmount());
    const app = () => hook.result.current;
    const open = (socket: Socket) => {
      socket.readyState = 1;
      socket.onopen?.();
    };
    await act(async () => { open(Socket.instances[0]!); });
    await act(async () => app().setDraft("verified input"));
    await act(async () => { expect(app().send()).toBe(true); });
    await act(async () => { Socket.instances[0]!.close(); });
    await act(async () => app().setDraft("keep this draft"));
    await act(async () => { app().retryConnection(); open(Socket.instances[1]!); });
    expect(submitted).toHaveLength(1);
    expect(held).toHaveLength(1);
    const { sessionId, inputId } = submitted[0]!.params;
    const visible = () => app().chat.items.filter((item) =>
      item.kind === "user" && item.clientMessageId === inputId).length;
    expect(app().uncertain).toBe(false);
    expect(visible()).toBe(1);
    const deliver = (message: unknown) =>
      Socket.instances[1]!.onmessage?.({ data: JSON.stringify(message) });
    await act(async () => deliver({ id: held[0]!.id, result: { type: "session_detail", data: {
      state: { sessionId }, running: false, transcript: snapshot === "empty" ? [] : [{
        id: "old-input", type: "message", data: { role: "user", content: "verified input", clientMessageId: "old-id" },
      }],
    } } }));
    console.log("SV13_REPAIR_SNAPSHOT", JSON.stringify({ snapshot, sessionId, inputId, after: visible() }));
    expect(visible()).toBe(1);
    await act(async () => deliver({ method: "agent/streamEvent", params: {
      sessionId, event: { type: "session_user_message", text: "verified input", clientMessageId: inputId },
    } }));
    expect(visible()).toBe(1);
    expect(app().draft).toBe("keep this draft");
    expect(submitted).toHaveLength(1);
  },
);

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
      return { id, result: accepted
        ? { ...params, status: "accepted", turnId: "durable-1" }
        : { ...params, status: "missing" } };
    }
    if (method === "agent/run") {
      legacyRuns.push(request);
      return;
    }
    if (params.type === "session_detail")
      return { id, result: { type: "session_detail", data: { state: {}, transcript: [], running: false } } };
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
    await hook.result.current.addFiles([new File(["abc"], "draft.png", { type: "image/png" })] as unknown as FileList);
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
    hostId: hubHost, projectId: hubProject, sessionId, channel: "native",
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
  expect(checked.map(({ params }) => params)).toEqual([key]);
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
  await act(async () => {
    Socket.instances[1]!.onmessage?.({ data: JSON.stringify({
      method: "serve/sessionStatus", params: { sessionId, running: false },
    }) });
    await flushMicrotasks();
  });
  expect(hook.result.current.uncertain).toBe(false);
  expect(hook.result.current.draft).toBe("newer input");
  expect(hook.result.current.chat.items.filter(({ kind }) => kind === "user")).toMatchObject([
    { text: "original input", clientMessageId: key.inputId, attachments: [{ name: "draft.png" }] },
  ]);
  expect(submitted).toHaveLength(1);
  expect(checked.map(({ params }) => params)).toEqual([key, key]);
  console.log("SV13_WEB_COUNTS", JSON.stringify({
    controller: import.meta.resolve("./useHubController.js"),
    sharedClient: import.meta.resolve("../src/session-v2.js"),
    submit: submitted.map(({ id, params }) => ({ transport: id, inputId: params.inputId, operationId: params.operationId })),
    receipts: checked.map(({ id, params }) => ({ transport: id, inputId: params.inputId, operationId: params.operationId })),
    visibleRows: hook.result.current.chat.items.filter(({ kind }) => kind === "user").length,
  }));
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
        result: { receipt: { ...key, status: "rejected", message: "Configuration is being updated" } },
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

test.each(["read-only protocol", "legacy session"])("Hub preserves editable drafts on %s", async (mode) => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const writes: string[] = [];
  Socket.respond = (request) => {
    if (request.method === hubSubmit || request.method === "agent/run") writes.push(request.method);
    if (mode === "read-only protocol" && request.method === "initialize")
      return { id: request.id, result: {
        sessionVersion: 2, hostId: hubHost, capabilities: { methods: [], maxPageFrames: 64 },
      } };
    if (mode === "legacy session" && request.method === "session-v2/resolve")
      return { id: request.id, result: { kind: "legacy" } };
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  await act(async () => {
    Socket.instances[0]!.readyState = 1;
    Socket.instances[0]!.onopen?.();
    await flushMicrotasks();
    hook.result.current.setDraft("read-only draft");
  });
  await act(async () => {
    expect(hook.result.current.send()).toBe(true);
    await flushMicrotasks();
  });
  expect(writes).toEqual([]);
  expect(hook.result.current.error).toContain("仅供查看");
  expect(hook.result.current.draft).toBe("read-only draft");
  expect(hook.result.current.uncertain).toBe(false);
});

test("Hub pages preserve the live checkpoint while older details and a terminal frame cross", async () => {
  environment();
  setApiProject(projectA);
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const target = "paged-session";
  const requests: SocketRequest[] = [];
  const oldQueries: SocketRequest[] = [];
  const cursor = (sequence: number) => Buffer.from(JSON.stringify({
    identity: "fixture-output", sequence, offset: sequence * 100,
  })).toString("base64url");
  const long = "多页𠮷".repeat(17500);
  const bytes = Buffer.from(JSON.stringify({ type: "text_delta", text: long }));
  const fragment = (index: number) => ({
    id: "long-output", index, total: 3, data: bytes.subarray(index * 60000, (index + 1) * 60000).toString("base64"),
  });
  const frames = [
    { event: { type: "session_user_message", clientMessageId: "input-id", text: "original",
      attachments: [{ name: "fixture.png", mime: "image/png", size: 8, path: ".code-shell/attachments/paged-session/fixture.png" }] } },
    { event: { type: "tool_use_start", toolCall: { id: "call", toolName: "Read", args: { detail: "complete args" } } } },
    { event: { type: "tool_result", result: { id: "call", result: "complete tool result" } } },
    { event: { type: "text_delta", text: "tail:" } },
    { fragment: fragment(0) }, { fragment: fragment(1) }, { fragment: fragment(2) },
    { event: { type: "turn_complete", reason: "completed" } },
    { event: { type: "session_title", title: "Latest title" } },
  ].map((frame, i) => ({ ...frame, sequence: i + 1, cursor: cursor(i + 1), runId: "native-run",
    producer: { kind: "protocol", id: "native-fixture" } }));
  function reply(request: SocketRequest, from: number, next: number, through: number, earlier?: boolean) {
    const complete = next === through;
    const boundary = { from: cursor(from), next: cursor(next), through: cursor(through), complete,
      ...(earlier === undefined ? {} : { earlier }) };
    return {
      id: request.id,
      result: {
        projection: {
          hostId: hubHost, projectId: hubProject, sessionId: target,
          state: { stateVersion: next >= 8 ? 70 : 60, status: next >= 8
            ? { kind: "terminal", reason: "completed" } : { kind: "active" } },
          journal: { status: "ok", historicalGap: false, ...boundary },
          items: [], turns: [],
        },
        page: { version: 1, status: "ok", ...boundary, coverageStart: cursor(0), frames: frames.slice(from, next) },
      },
    };
  }
  Socket.respond = (request) => {
    if (request.method === "initialize") {
      const hello = hubInputResponse(request) as { result: { capabilities: { methods: string[] } } };
      hello.result.capabilities.methods.push("session-v2/sessions/readOutput", "session-v2/sessions/readItem");
      return hello;
    }
    if (request.method === "session-v2/resolve") return { id: request.id, result: { kind: "v2", projectId: hubProject } };
    if (request.method === "serve/sessionOutputPage") {
      requests.push(request);
      if (requests.length === 1) return reply(request, 2, 4, 4, true);
      return;
    }
    if (["session_detail", "output_journal", "output_coverage"].includes(String(request.params.type)))
      oldQueries.push(request);
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const ws = Socket.instances[0]!;
  const deliver = (message: unknown) => ws.onmessage?.({ data: JSON.stringify(message) });
  const hint = (sequence: number) => {
    deliver({ method: "agent/streamEvent", params: {
      sessionId: target, event: { type: "text_delta", text: "must not replay the live hint", outputCursor: cursor(sequence) },
    } });
    deliver({ method: "serve/sessionOutputChanged", params: { sessionId: target, outputCursor: cursor(sequence) } });
  };
  await act(async () => { ws.readyState = 1; ws.onopen?.(); });
  await act(async () => { await app().selectSession(target); });
  expect(app().historyHasEarlier).toBe(true);
  await act(async () => { void app().loadEarlierHistory?.(); });
  expect(requests[1]?.params).toMatchObject({ history: { before: cursor(2) } });
  await act(async () => hint(5));
  expect(requests[2]?.params).toMatchObject({ after: cursor(4) });
  await act(async () => deliver(reply(requests[2]!, 4, 5, 8)));
  expect(requests[3]?.params).toMatchObject({ after: cursor(5), through: cursor(8) });
  await act(async () => hint(9));
  await act(async () => deliver(reply(requests[3]!, 5, 8, 8)));
  expect(requests[4]?.params).toMatchObject({ after: cursor(8) });
  await act(async () => deliver(reply(requests[4]!, 8, 9, 9)));
  await act(async () => deliver(reply(requests[1]!, 0, 2, 2, false)));
  expect(app().historyHasEarlier).toBe(false);
  expect(app().chat.items).toMatchObject([
    { kind: "user", clientMessageId: "input-id", attachments: [{ name: "fixture.png", mime: "image/png" }] },
    { kind: "tool", sourceRunId: "native-run", args: { detail: "complete args" }, result: "complete tool result" },
    { kind: "assistant", text: "tail:" + long, done: true },
  ]);
  expect(app().chat.title).toBe("Latest title");
  await act(async () => hint(10));
  expect(requests[5]?.params).toMatchObject({ after: cursor(9) });
  await act(async () => deliver({ id: requests[5]!.id, result: {
    projection: { hostId: hubHost, projectId: hubProject, sessionId: target,
      state: { stateVersion: 71, status: { kind: "unknown" } },
      journal: { status: "expired" }, items: [], turns: [] },
    page: { version: 1, status: "incomplete", reason: "retention_expired", frames: [], complete: false },
  } }));
  expect(app().replayNote).toContain("已保留当前可见内容");
  expect(app().chat.items).toHaveLength(3);
  expect(oldQueries).toEqual([]);
  await act(async () => {
    ws.close();
    app().retryConnection();
    Socket.instances[1]!.readyState = 1;
    Socket.instances[1]!.onopen?.();
  });
  expect(requests[6]?.params).toMatchObject({ after: cursor(9) });
  const next = Socket.instances[1]!;
  const replacement = (packet: unknown) => next.onmessage?.({ data: JSON.stringify(packet) });
  await act(async () => replacement({ id: requests[6]!.id, result: {
    projection: { hostId: hubHost, projectId: hubProject, sessionId: target,
      state: { stateVersion: 73, status: { kind: "unknown" } },
      journal: { status: "invalid_cursor" }, items: [], turns: [] },
    page: { version: 1, status: "cursor_invalid", frames: [], complete: false },
  } }));
  expect(app().chat.items).toHaveLength(3);
  expect(app().replayNote).toContain("已保留当前可见内容");
  await act(async () => replacement({ method: "serve/sessionOutputChanged",
    params: { sessionId: target, outputCursor: cursor(12) },
  }));
  expect(requests[7]?.params).toMatchObject({ after: cursor(9) });
  console.log("SV13_WEB_OUTPUT", JSON.stringify({
    sessionId: target, inputId: "input-id", receipts: 0,
    history: requests.map(({ id, params }) => [id, params.after, params.through, params.history]),
    rows: app().chat.items.map((row) => row.kind),
  }));
  await act(async () => {
    setApiProject(projectB);
    app().newSession();
    app().setDraft("draft in second project");
    replacement(reply(requests[7]!, 9, 9, 9));
  });
  expect(app().chat.items).toEqual([]);
  expect(app().draft).toBe("draft in second project");
  await act(async () => next.onclose?.({ code: 4401 }));
  expect(app().chat.items).toEqual([]);
});

const concurrentHubPages = [
  ["HF", "HF", false], ["HF", "FH", false], ["FH", "HF", false], ["FH", "FH", false],
  ["HF", "HF", true], ["HF", "FH", true], ["FH", "HF", true], ["FH", "FH", true],
] as const;

async function checkConcurrentHubPages(requests: string, replies: string, empty: boolean, withPrefix: boolean) {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const scope = { hostId: hubHost, projectId: hubProject, sessionId: "concurrent-pages" };
  const cursor = (sequence: number) => Buffer.from(JSON.stringify({
    identity: "racing-output", sequence, offset: sequence * 100,
  })).toString("base64url");
  const frames = [
    { type: "session_user_message", clientMessageId: "original-racing-input", text: "Original user" },
    { type: "text_delta", text: "Verified assistant" },
    { type: "turn_complete", reason: "completed" },
    { type: "session_title", title: "Live title" },
  ].map((event, index) => ({ cursor: cursor(index + 1), sequence: index + 1, event }));
  const prefix = {
    anchor: "prefix-turn",
    complete: !empty,
    items: [{ inputId: "prefix-input", turnId: "prefix-turn", text: "Original user", attachments: [{
      name: "first.png", mime: "image/png", size: 68,
      path: `.code-shell/attachments/${scope.sessionId}/0123456789abcdef-first.png`,
    }] }],
  };
  const response = (request: SocketRequest, from: number, through: number, earlier?: boolean) => {
    const journal = {
      from: cursor(from), through: cursor(through), next: cursor(through), complete: true, earlier,
    };
    return { id: request.id, result: {
      projection: { ...scope, state: { stateVersion: through, status: { kind: "terminal", reason: "completed" } },
        journal: { status: "ok", historicalGap: false, ...journal }, turns: [], items: [] },
      page: { version: 1, status: "ok", coverageStart: cursor(0), frames: frames.slice(from, through),
        ...(withPrefix && { legacyBaseThroughEventId: prefix.anchor }), ...journal },
      ...(withPrefix && !request.params.after && !request.params.history?.before && { historyPrefix: prefix }),
    } };
  };
  const pages: SocketRequest[] = [];
  Socket.respond = (request) => {
    if (request.method === "initialize") {
      const hello = hubInputResponse(request) as { result: { capabilities: { methods: string[] } } };
      hello.result.capabilities.methods.push("session-v2/sessions/readOutput");
      return hello;
    }
    if (request.method === "session-v2/resolve")
      return { id: request.id, result: { kind: "v2", projectId: hubProject } };
    if (request.method === "serve/sessionOutputPage") {
      pages.push(request);
      if (pages.length === 1) return response(request, 1, 3, true);
      return;
    }
    expect(request.params.type).not.toBe("session_detail");
    return hubInputResponse(request);
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const ws = Socket.instances[0]!;
  await act(async () => { ws.readyState = 1; ws.onopen?.(); });
  await act(async () => { await app().selectSession(scope.sessionId); });
  expect(app().historyHasEarlier).toBe(true);
  if (withPrefix) expect(app().chat.items[0]).toMatchObject({ clientMessageId: "prefix-input" });
  for (const direction of requests) {
    await act(async () => {
      if (direction === "H") void app().loadEarlierHistory!();
      else void app().selectSession(scope.sessionId);
    });
  }
  expect(pages.slice(1).map(({ params }) => params.history ? "H" : "F").join("")).toBe(requests);
  const history = pages[1 + requests.indexOf("H")]!;
  const forward = pages[1 + requests.indexOf("F")]!;
  expect(history.params).toMatchObject({ history: { before: cursor(1) } });
  expect(forward.params).toMatchObject({ after: cursor(3) });
  for (const direction of replies) {
    const message = direction === "H"
      ? response(history, 0, 1, false)
      : response(forward, 3, empty ? 3 : 4);
    await act(async () => ws.onmessage?.({ data: JSON.stringify(message) }));
    if (withPrefix) expect(app().chat.items[0]).toMatchObject({ clientMessageId: "prefix-input" });
  }
  expect(app().historyHasEarlier).toBe(false);
  expect(app().chat.items).toMatchObject([
    ...(withPrefix ? [{ kind: "user", clientMessageId: "prefix-input", attachments: [{ name: "first.png" }] }] : []),
    { kind: "user", clientMessageId: "original-racing-input" },
    { kind: "assistant", text: "Verified assistant", done: true },
  ]);
  if (!empty) expect(app().chat.title).toBe("Live title");
  expect(pages).toHaveLength(3);
  if (withPrefix) {
    expect(app().replayNote).toBe(empty ? "部分较早的记录无法核验，已显示可验证的内容。" : null);
    await act(async () => { app().newSession(); });
    await act(async () => { void app().selectSession(scope.sessionId); });
    const late = pages[3]!;
    expect(late.params).toMatchObject({ sessionId: scope.sessionId, history: {} });
    await act(async () => {
      app().newSession();
      ws.onmessage?.({ data: JSON.stringify(response(late, 0, 3)) });
    });
    expect(app().chat.items).toEqual([]);
  }
}

test.each(concurrentHubPages)("Hub merges concurrent page requests %s, replies %s, empty forward %s", async (requests, replies, empty) => {
  await checkConcurrentHubPages(requests, replies, empty, false);
});

test.each(concurrentHubPages)("Hub retains the frozen prefix for requests %s, replies %s, empty forward %s", async (requests, replies, empty) => {
  await checkConcurrentHubPages(requests, replies, empty, true);
});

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
    oldSocket.onmessage?.({ data: JSON.stringify({
      id: original!.id, result: { receipt: { ...key, status: "rejected", message: "old reply" } },
    }) });
    await flushMicrotasks();
  });
  expect(newSocket.url).toContain(`/p/${projectB}/ws`);
  expect(current.result.current.draft).toBe("new workspace");
  expect(current.result.current.chat.items).toEqual([]);
  expect(current.result.current.error).toBe("");
  expect(submits).toHaveLength(1);
});

type DetailReply = { running: boolean; truncated: boolean; text: string[] };
async function runningLegacySession(options: { hold?: (count: number) => boolean } = {}) {
  environment();
  const session = {
    sessionId: "running-legacy",
    cwd: "/fixture",
    startedAt: 1,
    model: "fixture",
    status: "active",
    turnCount: 1,
  };
  const other = { ...session, sessionId: "other-session" };
  globalThis.fetch = (async () => Response.json({ sessions: [session, other] })) as typeof fetch;
  const state = {
    details: 0,
    reply: { running: true, truncated: true, text: ["saved step"] } as DetailReply,
    held: [] as Array<{ id: number; reply: DetailReply }>,
    fail: false,
  };
  const body = (id: number, reply: DetailReply) => ({
    id,
    result: {
      type: "session_detail",
      data: {
        state: session,
        transcript: [
          { message: { role: "user", content: "question" } },
          ...reply.text.map((content) => ({ message: { role: "assistant", content } })),
        ],
        running: reply.running,
        streamCursor: { epoch: "hub-epoch", sequence: 5 },
        ...(reply.running ? { liveStream: { events: [], truncated: reply.truncated } } : {}),
      },
    },
  });
  Socket.respond = ({ id, method, params }) => {
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    if (params.type === "output_journal")
      return { id, error: { code: -32602, message: "Unknown query type: output_journal" } };
    if (params.type === "session_detail") {
      state.details++;
      if (state.fail) return { id, error: { code: -32000, message: "storage busy" } };
      if (options.hold?.(state.details)) {
        state.held.push({ id, reply: { ...state.reply } });
        return;
      }
      return body(id, state.reply);
    }
    return { id, result: { type: "sessions", data: [] } };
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
  return {
    hook,
    state,
    settle,
    app: () => hook.result.current,
    assistantText: () =>
      hook.result.current.chat.items
        .filter((item) => item.kind === "assistant")
        .map((item) => item.text)
        .join("|"),
    release: (index = 0) => {
      const [held] = state.held.splice(index, 1);
      deliver(body(held!.id, held!.reply));
    },
    live: (hubSequence: number, event: Record<string, unknown>, hubEpoch = "hub-epoch", sessionId = "running-legacy") =>
      deliver({ method: "agent/streamEvent", params: { sessionId, hubEpoch, hubSequence, event } }),
    status: (running: boolean, sessionId = "running-legacy") =>
      deliver({ method: "serve/sessionStatus", params: { sessionId, running } }),
  };
}

test("a running Hub Session answered durably shows the not-retained note and holds identity-less live output", async () => {
  const f = await runningLegacySession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
  });
  expect(f.state.details).toBeGreaterThan(0);
  expect(f.app().replayNote).toContain("尚未保存的内容暂不可见");
  expect(f.app().chat.run).toBe("running");
  expect(f.assistantText()).toBe("saved step");
  await act(async () => {
    // Already covered by the snapshot cursor, from a different Hub epoch, or
    // newer but without identity: none of them may be guessed into the record.
    f.live(5, { type: "text_delta", text: "stale" });
    f.live(6, { type: "text_delta", text: "fresh" });
    f.live(7, { type: "text_delta", text: "foreign" }, "other-epoch");
    // Stable identities still render once even when repeated.
    f.live(8, { type: "session_user_message", text: "question", clientMessageId: "c-2" });
    f.live(9, { type: "session_user_message", text: "question", clientMessageId: "c-2" });
  });
  expect(f.assistantText()).toBe("saved step");
  expect(f.app().chat.items.filter((item) => item.kind === "user")).toHaveLength(2);
  expect(f.app().replayNote).toContain("尚未保存的内容暂不可见");
});

test("a spectator re-reads the authoritative record once the run ends and clears the note", async () => {
  const f = await runningLegacySession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
  });
  const before = f.state.details;
  f.state.reply = { running: false, truncated: false, text: ["saved step", "fresh tail"] };
  await act(async () => {
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(before + 1);
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(f.app().replayNote).toBeNull();
  expect(f.app().chat.run).not.toBe("running");
  // A repeated terminal status after convergence does not reload again.
  await act(async () => {
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(before + 1);
});

test("a terminal status that crosses an in-flight snapshot triggers exactly one follow-up read", async () => {
  const f = await runningLegacySession({ hold: (count) => count === 1 });
  let selected!: Promise<unknown>;
  await act(async () => {
    selected = f.app().selectSession("running-legacy");
    await f.settle();
  });
  expect(f.state.held).toHaveLength(1);
  f.state.reply = { running: false, truncated: false, text: ["saved step", "fresh tail"] };
  await act(async () => {
    // The run finished while the (running, truncated) answer was on the wire.
    f.status(false);
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(1);
  await act(async () => {
    f.release();
    await selected;
    await f.settle();
  });
  expect(f.state.details).toBe(2);
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(f.app().replayNote).toBeNull();
});

test("another Session's terminal status and a still-running re-read do not loop", async () => {
  const f = await runningLegacySession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
  });
  const before = f.state.details;
  await act(async () => {
    f.status(false, "other-session");
    f.live(6, { type: "text_delta", text: "elsewhere" }, "hub-epoch", "other-session");
    await f.settle();
  });
  expect(f.state.details).toBe(before);
  expect(f.assistantText()).toBe("saved step");
  // A stale terminal status whose re-read still reports a running follow-up:
  // one read, the note stays, and no further reads are scheduled on their own.
  await act(async () => {
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(before + 1);
  expect(f.app().replayNote).toContain("尚未保存的内容暂不可见");
  await act(async () => {
    await f.settle();
  });
  expect(f.state.details).toBe(before + 1);
});

test("a failed re-read after the run keeps saved content and retries on the next terminal status", async () => {
  const f = await runningLegacySession();
  await act(async () => {
    await f.app().selectSession("running-legacy");
  });
  const before = f.state.details;
  f.state.fail = true;
  await act(async () => {
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(before + 1);
  expect(f.assistantText()).toBe("saved step");
  f.state.fail = false;
  f.state.reply = { running: false, truncated: false, text: ["saved step", "fresh tail"] };
  await act(async () => {
    f.status(false);
    await f.settle();
  });
  expect(f.state.details).toBe(before + 2);
  expect(f.assistantText()).toBe("saved step|fresh tail");
  expect(f.app().replayNote).toBeNull();
});

test("identical Hub text sent twice uses two input IDs, each accepted once and never resubmitted", async () => {
  environment();
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  const submitted: SocketRequest[] = [];
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (method === hubSubmit) {
      submitted.push(request);
      const { input: _input, channel: _channel, ...key } = params;
      return { id, result: { receipt: { ...key, status: "accepted", turnId: `turn-${submitted.length}` } } };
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
  const users = hook.result.current.chat.items.filter((item) => item.kind === "user");
  expect(users.map((item) => item.clientMessageId)).toEqual([a.inputId, b.inputId]);
  expect(hook.result.current.draft).toBe("");
});
