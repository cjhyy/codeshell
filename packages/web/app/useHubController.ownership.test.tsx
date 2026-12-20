// The Hub directory lists 64 Sessions per page. A Session from a later page is
// known to this page only through its own v3 open, never through the first
// page. Whether it accepts Web input comes from the Hub on the current
// connection, also when it is selected again from its local draft. A Session
// the Hub does not register (created elsewhere) is refused (-32010), never
// read another way.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { HubV3Fixture } from "./hub-v3.fixture.js";
import { useHubController } from "./useHubController.js";

type Request = { id: string; method: string; params: Record<string, unknown> };

const desktopId = "pre-v2";
const webId = "web-chat";
const submit = "session-v2/sessions/submitInput";
const originalFetch = globalThis.fetch;
const OriginalSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static respond?: (request: Request) => unknown;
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
    const response = Socket.respond?.(request);
    if (response !== undefined)
      void Promise.resolve(response).then((reply) => queueMicrotask(() => this.deliver(reply)));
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
  setApiProject("12345678-1234-1234-1234-1234567890ab");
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
      else delete (target as Record<string, unknown>)[name];
    });
  }
}

/** A v3 Hub: a registered Web Session, then 70 newer ones; Desktop's is unregistered. */
async function hubWithSecondPage(linked?: string) {
  environment();
  // A shared link opens the page on an existing conversation.
  if (linked) window.history.replaceState(null, "", `/?session=${linked}`);
  const hub = new HubV3Fixture();
  hub.session(webId, [{ clientMessageId: "in-A", user: "web question" }]);
  for (let i = 0; i < 70; i++)
    hub.session(`recent-${i}`, [{ user: `recent-${i} note`, answer: `recent-${i} reply` }]);
  const first = hub.answer({ id: 0, method: "session-v2/sessions/list", params: {} }) as {
    result: { sessions: Array<{ sessionId: string }> };
  };
  for (const id of [desktopId, webId])
    expect(first.result.sessions.some((row) => row.sessionId === id)).toBe(false);
  globalThis.fetch = (async (input, init) =>
    init?.method === "PUT" && String(input).includes("/uploads/")
      ? Response.json({ id: "kept-file", name: "kept.txt", mimeType: "text/plain", size: 4 })
      : Response.json({})) as typeof fetch;

  /** Requests that would change a Session: input or compaction. */
  const writes: string[] = [];
  let hold: ((request: Request) => boolean) | undefined;
  const held: Request[] = [];
  Socket.respond = (request) => {
    const { id, method, params } = request;
    if (hold?.(request)) {
      hold = undefined;
      held.push(request);
      return undefined;
    }
    if (method === "serve/sessionRunStatus")
      return {
        id,
        result: {
          revision: 0,
          sessions: (params.sessionIds as string[]).map((sessionId) => ({
            sessionId,
            running: false,
          })),
        },
      };
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    if (method === submit || method === "agent/run" || params.type === "compact") {
      writes.push(`${method}:${String(params.type ?? "")}:${String(params.sessionId)}`);
      if (method === submit) return hub.respond(request);
      return { id, result: { data: { before: 2, after: 1 } } };
    }
    if (method === "agent/query") throw new Error(`No legacy history read: ${String(params.type)}`);
    return hub.respond(request) ?? { id, result: { type: "sessions", data: [] } };
  };

  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const step = (fn: () => unknown) =>
    act(async () => {
      await fn();
      for (let i = 0; i < 12; i++) await flushMicrotasks();
    });
  const socket = () => Socket.instances.at(-1)!;
  const open = () =>
    step(() => {
      socket().readyState = 1;
      socket().onopen?.();
    });
  await open();
  const view = () => ({
    rows: (app().sessionFeed?.items ?? []).flatMap((item) =>
      item.type === "userMessage" || item.type === "agentMessage" ? [item.text.text] : [],
    ),
    // Refused by the Hub: shown as a failure without a retry, never as history.
    readOnly: app().sessionFeed?.phase === "failed" && !app().sessionFeed?.retry,
    canCompact: app().compaction?.available,
    draft: app().draft,
    files: app().files.map((file) => file.id),
  });
  return {
    app,
    step,
    view,
    writes,
    held,
    socket,
    open,
    holdNext: (match: (request: Request) => boolean) => {
      hold = match;
    },
    release: (reply: (request: Request) => unknown) =>
      step(() => {
        for (const request of held.splice(0)) socket().deliver(reply(request));
      }),
    hubReply: (request: Request) => hub.answer(request),
    select: (id: string) => step(() => app().selectSession(id)),
    compact: () => step(() => app().compaction!.submit()),
    backThroughDraft: async (id: string) => {
      await step(() => app().newSession());
      expect(app().localDrafts.map((item) => item.sessionId)).toContain(id);
      await step(() => app().selectSession(id));
    },
  };
}

/** Desktop's Session is not registered with this Hub: it shows nothing. */
const desktopRows: string[] = [];
/** The one v3 history read of a Session (a row check reads no history). */
const opening = (sessionId: string) => (request: Request) =>
  request.params.sessionId === sessionId &&
  (request.method === "session-v2/sessions/changes" ||
    (request.method === "session-v2/sessions/open" &&
      (request.params.initialTurnsPage as { itemsView?: string } | undefined)?.itemsView !==
        "notLoaded"));

test("a Session the Hub refuses stays read-only when selected again from its draft", async () => {
  const f = await hubWithSecondPage();
  await f.select(desktopId);
  expect(f.view()).toMatchObject({ rows: desktopRows, readOnly: true, canCompact: false });
  await f.step(() => f.app().setDraft("/compact"));
  await f.step(() => f.app().addFiles([new File(["kept"], "kept.txt")] as unknown as FileList));
  await f.compact();
  expect(f.view()).toMatchObject({ draft: "/compact", files: ["kept-file"] });

  await f.backThroughDraft(desktopId);
  // The refusal comes back; nothing is read another way and nothing is sent.
  expect(f.view()).toEqual({
    rows: desktopRows,
    readOnly: true,
    canCompact: false,
    draft: "/compact",
    files: ["kept-file"],
  });
  await f.compact();
  expect(f.app().compaction?.message).toContain("仅供查看");
  // Ordinary input is refused the same way and keeps its draft.
  await f.step(() => f.app().setDraft("follow up"));
  let sent = true;
  await f.step(() => {
    sent = f.app().send();
  });
  expect(sent).toBe(false);
  expect(f.view()).toMatchObject({ draft: "follow up", files: ["kept-file"] });
  expect(f.writes).toEqual([]);
});

for (const outcome of ["reply", "failure", "switch"] as const)
  test(`a page-2 Session waits for its ownership before commands (${outcome})`, async () => {
    const f = await hubWithSecondPage();
    await f.select(webId);
    await f.step(() => f.app().setDraft("/compact"));
    await f.step(() => f.app().newSession());
    f.holdNext(opening(webId));
    await f.step(() => void f.app().selectSession(webId));
    expect(f.held).toHaveLength(1);
    expect(f.app().loading).toBe(true);
    expect(f.view()).toMatchObject({ canCompact: false, draft: "/compact" });
    await f.compact();
    expect(f.view()).toMatchObject({ canCompact: false, draft: "/compact" });
    if (outcome === "switch") {
      await f.step(() => f.app().newSession());
      await f.step(() => f.app().setDraft("new draft"));
    }
    await f.release((request) =>
      outcome === "failure"
        ? { id: request.id, error: { code: -32603, message: "fixture unavailable" } }
        : f.hubReply(request),
    );
    if (outcome === "switch") {
      // The late answer belongs to another selection: this one is untouched.
      expect(f.app().activeId).not.toBe(webId);
      expect(f.view()).toMatchObject({ rows: [], readOnly: false, draft: "new draft" });
    } else if (outcome === "failure") {
      await f.compact();
      expect(f.view()).toMatchObject({ rows: [], canCompact: false, draft: "/compact" });
    } else {
      // Only the Hub's answer on this connection makes it writable; nothing ran by itself.
      expect(f.view()).toMatchObject({
        rows: ["web question"],
        readOnly: false,
        canCompact: true,
        draft: "/compact",
      });
    }
    expect(f.writes).toEqual([]);
  });

test("a Web Session from page 2 compacts once after being selected again from its draft", async () => {
  const f = await hubWithSecondPage();
  await f.select(webId);
  expect(f.view()).toMatchObject({ readOnly: false, canCompact: true });
  await f.step(() => f.app().setDraft("/compact"));
  await f.backThroughDraft(webId);
  expect(f.view()).toMatchObject({ readOnly: false, canCompact: true, draft: "/compact" });
  expect(f.view().rows).toContain("web question");
  await f.compact();
  expect(f.writes).toEqual([`agent/query:compact:${webId}`]);
  expect(f.app().draft).toBe("");
});

test("a reconnect re-reads ownership before a Web Session compacts again", async () => {
  const f = await hubWithSecondPage();
  await f.select(webId);
  await f.step(() => f.app().setDraft("/compact"));
  // On reconnect the shown Session is reconciled (`changes`) or opened again.
  f.holdNext(
    (request) =>
      opening(webId)(request) ||
      (request.method === "session-v2/sessions/changes" && request.params.sessionId === webId),
  );
  await f.step(() => {
    f.socket().close();
    f.app().retryConnection();
  });
  await f.open();
  // The previous connection's answer is not reused while the new one is pending.
  expect(f.view()).toMatchObject({ canCompact: false, draft: "/compact" });
  await f.compact();
  expect(f.writes).toEqual([]);
  await f.release(f.hubReply);
  expect(f.view().canCompact).toBe(true);
  await f.compact();
  expect(f.writes).toEqual([`agent/query:compact:${webId}`]);
});

test("a purely local draft is not read from the Hub and keeps its text", async () => {
  const f = await hubWithSecondPage();
  await f.step(() => f.app().newSession());
  const localId = f.app().activeId;
  await f.step(() => f.app().setDraft("not sent yet"));
  await f.select(desktopId);
  await f.select(localId);
  expect(
    f
      .socket()
      .requests.some(
        (request) =>
          request.params.sessionId === localId && request.method !== "serve/sessionRunStatus",
      ),
  ).toBe(false);
  expect(f.view()).toMatchObject({
    rows: [],
    readOnly: false,
    canCompact: false,
    draft: "not sent yet",
  });
  expect(f.writes).toEqual([]);
});

const submitted = () =>
  Socket.instances
    .flatMap((socket) => socket.requests.filter((request) => request.method === submit))
    .map((request) => [
      request.params.sessionId,
      (request.params.input as { uploadIds?: string[] }).uploadIds,
    ]);
const withDraftAndFile = async (f: Awaited<ReturnType<typeof hubWithSecondPage>>) => {
  await f.step(() => f.app().setDraft("  keep this \nsecond line \n"));
  await f.step(() => f.app().addFiles([new File(["kept"], "kept.txt")] as unknown as FileList));
};
/** v3 has one first read: `sessions/open` (it replaced resolve + output page). */
const firstRead = { open: opening(webId) };

for (const [point, match] of Object.entries(firstRead))
  for (const order of ["late answer, then back", "back, then late answer"] as const)
    test(`a page-2 Web Session whose first read (${point}) lands after leaving is read again (${order})`, async () => {
      const f = await hubWithSecondPage();
      f.holdNext(match);
      await f.step(() => void f.app().selectSession(webId));
      expect(f.held).toHaveLength(1);
      await withDraftAndFile(f);
      await f.step(() => f.app().newSession());
      if (order === "late answer, then back") await f.release(f.hubReply);
      // Selecting again starts its own read; the page does not wait on the late one.
      await f.step(() => void f.app().selectSession(webId));
      if (order === "back, then late answer") await f.release(f.hubReply);
      // The existing conversation shows its history, not an empty new one.
      expect(f.view()).toMatchObject({
        rows: ["web question"],
        draft: "  keep this \nsecond line \n",
        files: ["kept-file"],
      });
      expect(f.app().title).not.toBe("新对话");
      expect(f.writes).toEqual([]);
      let sent = false;
      await f.step(() => {
        sent = f.app().send();
      });
      expect(sent).toBe(true);
      expect(submitted()).toEqual([[webId, ["kept-file"]]]);
    });

for (const [point, match] of Object.entries(firstRead))
  test(`a failed first read (${point}) of a page-2 Web Session refuses blind input and can be retried`, async () => {
    const f = await hubWithSecondPage();
    f.holdNext(match);
    await f.step(() => void f.app().selectSession(webId));
    await withDraftAndFile(f);
    // The user stays on the conversation; its only read fails.
    await f.release((request) => ({
      id: request.id,
      error: { code: -32603, message: "temporary read failure" },
    }));
    expect(f.view().rows).toEqual([]);
    expect(f.app().title).not.toBe("新对话");
    expect(f.view().canCompact).toBe(false);
    f.holdNext(match);
    let sent = true;
    await f.step(() => {
      sent = f.app().send();
    });
    // Refused with an explicit notice; the draft stays and a new read starts.
    expect(sent).toBe(false);
    expect(f.app().error).toContain("尚未读取成功");
    expect(f.view()).toMatchObject({ draft: "  keep this \nsecond line \n", files: ["kept-file"] });
    expect(f.app().loading).toBe(true);
    await f.compact();
    expect(f.writes).toEqual([]);
    await f.release(f.hubReply);
    expect(f.view().rows).toEqual(["web question"]);
    // Only the user's next action sends, once, with the original attachment.
    expect(f.writes).toEqual([]);
    await f.step(() => {
      sent = f.app().send();
    });
    expect(sent).toBe(true);
    expect(submitted()).toEqual([[webId, ["kept-file"]]]);
  });

test("a conversation opened from a link is read before it takes input", async () => {
  const f = await hubWithSecondPage(webId);
  expect(f.app().activeId).toBe(webId);
  expect(f.view().rows).toEqual(["web question"]);
  await withDraftAndFile(f);
  let sent = false;
  await f.step(() => {
    sent = f.app().send();
  });
  expect(sent).toBe(true);
  expect(submitted()).toEqual([[webId, ["kept-file"]]]);
});

test("a draft started on this page sends without reading the Host first", async () => {
  const f = await hubWithSecondPage();
  await f.step(() => f.app().newSession());
  const localId = f.app().activeId;
  await withDraftAndFile(f);
  expect(f.app().title).toBe("新对话");
  let sent = false;
  await f.step(() => {
    sent = f.app().send();
  });
  expect(sent).toBe(true);
  // Nothing about it is read before the Hub takes its first input.
  const requests = f.socket().requests;
  const firstSubmit = requests.findIndex((request) => request.method === submit);
  expect(firstSubmit).toBeGreaterThanOrEqual(0);
  expect(
    requests
      .slice(0, firstSubmit)
      .some(
        (request) =>
          request.params.sessionId === localId && request.method.startsWith("session-v2/"),
      ),
  ).toBe(false);
  expect(submitted()).toEqual([[localId, ["kept-file"]]]);
});
