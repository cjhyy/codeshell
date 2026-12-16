import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook, waitForRender } from "../src/test-utils/renderHook.js";
import { ProtocolClient } from "./protocol.js";
import { useHubController } from "./useHubController.js";

type Request = { id: string; method: string; params: Record<string, unknown> };
const original = "  draft one  ";
const upload = {
  id: "file-one",
  name: "one.txt",
  mimeType: "text/plain",
  size: 1,
  path: "one.txt",
};
const later = { ...upload, id: "file-two", name: "two.txt", path: "two.txt" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function replace(target: object, key: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  cleanups.push(() => {
    if (before) Object.defineProperty(target, key, before);
    else Reflect.deleteProperty(target, key);
  });
}

async function directRun() {
  ensureMiniDom();
  const runs: Request[] = [];
  const reads: Request[] = [];
  const transcript: unknown[] = [];
  const sockets: Socket[] = [];
  const socket = () => sockets.at(-1)!;
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() {
      sockets.push(this);
    }
    open() {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
    deliver(frame: object) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...frame }) });
    }
    send(raw: string) {
      const request: Request = JSON.parse(raw);
      const { id, method, params } = request;
      if (method === "agent/run") {
        runs.push(request);
        return;
      }
      const { type, sessionId } = params;
      if (type === "session_detail") reads.push(request);
      const data =
        type === "session_detail"
          ? {
              state: { sessionId },
              transcript,
              running: false,
              outputJournal: { status: "unavailable" },
            }
          : [];
      queueMicrotask(() => this.deliver({ id, result: { type, data } }));
    }
  }
  replace(globalThis, "WebSocket", Socket);
  replace(globalThis, "location", window.location);
  replace(window, "history", { replaceState() {} });
  replace(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json((init.body as File).name === upload.name ? upload : later),
  );
  const hook = await renderHook(() => useHubController({ hub: false }));
  cleanups.push(hook.unmount);
  const app = () => hook.result.current;
  const attach = (name: string) =>
    app().addFiles([new File(["x"], name, { type: "text/plain" })] as unknown as FileList);
  await act(async () => {
    socket().open();
    app().setDraft(original);
    await attach(upload.name);
  });
  await act(async () => {
    expect(app().send()).toBe(true);
  });
  expect(runs).toHaveLength(1);
  const { id, params } = runs[0]!;
  const { sessionId, clientMessageId } = params;
  expect(params).toMatchObject({ sessionId: app().activeId, uploadIds: [upload.id] });
  expect(app().draft).toBe("");
  expect(app().files).toEqual([]);
  const users = () => app().chat.items.filter((row) => row.kind === "user");
  expect(users()).toHaveLength(1);
  expect(users()).toMatchObject([{ clientMessageId, text: original.trim() }]);
  const notify = (method: string, fields: object) =>
    socket().deliver({ method, params: { sessionId, ...fields } });
  const stream = (event: object) => notify("agent/streamEvent", { requestId: "serve-2-7", event });
  const reject = (code = -32009, requestId = id) =>
    socket().deliver({ id: requestId, error: { code, message: "fixture" } });
  return {
    app,
    attach,
    runs,
    reads,
    transcript,
    socket,
    users,
    notify,
    stream,
    reject,
    id,
    clientMessageId,
  };
}

test.each([
  { type: "stream_request_start", turnNumber: 1 },
  { type: "text_delta", text: "remote output", clientMessageId: "remote" },
  { type: "thinking_delta", text: "remote thought" },
  { type: "tool_use_start", toolCall: { id: "call", toolName: "fixture", args: {} } },
])("direct $type from another device leaves the rejected draft recoverable once", async (event) => {
  const { app, attach, runs, stream, reject, users } = await directRun();
  await act(async () => {
    app().setDraft("next");
    await attach(later.name);
    stream({ type: "session_user_message", text: original.trim(), clientMessageId: "remote" });
    stream(event);
    reject(-32009, "another-request");
  });
  expect(app().panelSessionId).toBe(app().activeId);
  expect(app().draft).toBe("next");
  expect(users()).toHaveLength(2);
  const output = app().chat.items.filter((row) => row.kind !== "user");
  expect(output).toHaveLength(1);
  await act(async () => {
    reject();
    reject();
  });
  expect(app().draft).toBe(`${original}\n\nnext`);
  expect(app().files).toEqual([upload, later]);
  expect(app().uncertain).toBe(false);
  expect(users()).toHaveLength(1);
  expect(users()).toMatchObject([{ clientMessageId: "remote", text: original.trim() }]);
  expect(app().chat.items).toEqual([...users(), ...output]);
  expect(app().running).toBe(true);
  await act(async () => {
    expect(app().send()).toBe(false);
    stream({ type: "turn_complete", reason: "completed" });
  });
  expect(app().running).toBe(false);
  expect(runs).toHaveLength(1);
});

test.each([-32009, -32602])(
  "direct runAccepted confirms the Session even if our run is rejected (%i)",
  async (code) => {
    const { app, notify, reject, users, runs } = await directRun();
    await act(async () => {
      notify("agent/runAccepted", { requestId: "serve-2-7" });
      notify("serve/sessionStatus", { running: true });
      reject(code);
    });
    expect(app().panelSessionId).toBe(app().activeId);
    expect(app().draft).toBe(original);
    expect(app().files).toEqual([upload]);
    expect(users()).toEqual([]);
    expect(app().running).toBe(true);
    await act(async () => notify("serve/sessionStatus", { running: false }));
    expect(app().running).toBe(false);
    expect(runs).toHaveLength(1);
  },
);

test("a late direct rejection restores only the originating Session", async () => {
  const { app, notify, stream, reject, runs } = await directRun();
  const first = app().activeId;
  await act(async () => app().newSession());
  const second = app().activeId;
  await act(async () => {
    app().setDraft("other draft");
    notify("agent/runAccepted", { requestId: "serve-2-7" });
    stream({ type: "text_delta", text: "other output" });
    reject();
  });
  expect(app().activeId).toBe(second);
  expect(app().draft).toBe("other draft");
  expect(app().files).toEqual([]);
  expect(app().chat.items).toEqual([]);
  expect(app().error).toBe("");
  expect(app().running).toBe(false);
  await act(async () => app().selectSession(first));
  expect(app().draft).toBe(original);
  expect(app().files).toEqual([upload]);
  expect(app().chat.items).toEqual([]);
  expect(runs).toHaveLength(1);
});

test.each(["turn complete", "idle snapshot"])(
  "direct rejection does not leave a finished remote run active after %s",
  async (end) => {
    const { app, stream, reject, runs } = await directRun();
    const first = app().activeId;
    await act(async () => stream({ type: "text_delta", text: "fixture" }));
    if (end === "turn complete") {
      await act(async () => stream({ type: "turn_complete", reason: "completed" }));
    } else {
      await act(async () => app().newSession());
      await act(async () => app().selectSession(first));
    }
    await act(async () => reject());
    expect(app().draft).toBe(original);
    expect(app().running).toBe(false);
    expect(runs).toHaveLength(1);
  },
);

test("the correlated pre-dispatch rejection takes precedence over a live echo", async () => {
  const { app, stream, reject, clientMessageId, users } = await directRun();
  await act(async () => {
    stream({ type: "session_user_message", text: original.trim(), clientMessageId });
    reject();
  });
  expect(app().draft).toBe(original);
  expect(app().files).toEqual([upload]);
  expect(users()).toEqual([]);
});

test("unrelated stream activity cannot acknowledge an input on other response errors", async () => {
  const { app, stream, reject, clientMessageId, users } = await directRun();
  await act(async () => {
    stream({
      type: "session_user_message",
      text: original.trim(),
      clientMessageId,
      injected: true,
    });
    stream({ type: "text_delta", text: "fixture", clientMessageId, agentId: "child" });
    stream({ type: "text_delta", text: "fixture", clientMessageId: "remote" });
    reject(-32602);
  });
  expect(app().draft).toBe(original);
  expect(app().files).toEqual([upload]);
  expect(users()).toEqual([]);
});

test.each(["session_user_message", "session_started", "text_delta"])(
  "direct run failure after our own %s does not restore an accepted input",
  async (type) => {
    const { app, notify, stream, clientMessageId, reject, runs, users } = await directRun();
    await act(async () => {
      app().setDraft("next");
      notify("agent/runAccepted", { requestId: "serve-2-7" });
      stream({ type, clientMessageId, sessionId: app().activeId, runId: "run", text: "fixture" });
      reject(-32603);
    });
    expect(app().draft).toBe("next");
    expect(app().files).toEqual([]);
    expect(app().uncertain).toBe(false);
    expect(app().running).toBe(false);
    expect(users()).toHaveLength(1);
    expect(users()).toMatchObject([{ clientMessageId }]);
    expect(runs).toHaveLength(1);
  },
);

test("a direct failure after history confirms the pending input keeps its saved row", async () => {
  const { app, clientMessageId, transcript, reject, runs, users } = await directRun();
  const first = app().activeId;
  await act(async () => app().newSession());
  transcript.push({
    type: "message",
    id: "local",
    data: { role: "user", content: original.trim(), clientMessageId },
  });
  await act(async () => app().selectSession(first));
  await act(async () => reject(-32603));
  expect(app().draft).toBe("");
  expect(app().files).toEqual([]);
  expect(users()).toHaveLength(1);
  expect(users()[0]?.clientMessageId).toBe(clientMessageId);
  expect(runs).toHaveLength(1);
});

test("direct success without any stream retains the input once", async () => {
  const { app, socket, id, users, clientMessageId, runs } = await directRun();
  await act(async () => socket().deliver({ id, result: { reason: "completed" } }));
  expect(app().draft).toBe("");
  expect(app().files).toEqual([]);
  expect(app().running).toBe(false);
  expect(app().uncertain).toBe(false);
  expect(users()).toHaveLength(1);
  expect(users()).toMatchObject([{ clientMessageId }]);
  expect(runs).toHaveLength(1);
});

test("a disconnected direct run still requires its own persisted user row", async () => {
  const { app, notify, stream, socket, clientMessageId, runs, reads, transcript } =
    await directRun();
  const row = { role: "user", content: original.trim(), clientMessageId };
  await act(async () => {
    notify("agent/runAccepted", { requestId: "serve-2-7" });
    stream({ type: "session_user_message", text: row.content, clientMessageId });
    socket().close();
  });
  expect(app().uncertain).toBe(true);
  transcript.push({ type: "message", id: "other", data: { ...row, clientMessageId: "remote" } });
  await act(async () => {
    app().retryConnection();
    socket().open();
  });
  expect(
    reads.some(({ params }) => params.sessionId === app().activeId && !params.outputRecovery),
  ).toBe(true);
  expect(app().uncertain).toBe(true);
  expect(app().draft).toBe("");
  transcript.push({ type: "message", id: "local", data: row });
  await act(async () => notify("serve/sessionStatus", { running: false }));
  expect(app().uncertain).toBe(false);
  expect(app().draft).toBe("");
  expect(app().files).toEqual([]);
  expect(runs).toHaveLength(1);
});

test("a direct timeout checks the original input and ignores a late response", async () => {
  // Direct runs normally have no deadline. Exercise the real request timer on this socket.
  replace(
    ProtocolClient.prototype,
    "run",
    function (this: ProtocolClient, params: Parameters<ProtocolClient["run"]>[0]) {
      return this.request("agent/run", params, 5);
    },
  );
  const { app, clientMessageId, users, reads, runs, notify, reject, transcript } =
    await directRun();
  await waitForRender("delivery check", () => app().uncertain && reads.length > 0);
  await act(async () => {
    reject();
    app().setDraft("next");
  });
  expect(app().uncertain).toBe(true);
  expect(app().draft).toBe("next");
  expect(app().files).toEqual([]);
  expect(users()).toMatchObject([{ clientMessageId, attachments: [{ name: upload.name }] }]);
  expect(app().send()).toBe(false);
  transcript.push({
    type: "message",
    id: "local",
    data: { role: "user", content: original.trim(), clientMessageId },
  });
  await act(async () => notify("serve/sessionStatus", { running: false }));
  expect(app().uncertain).toBe(false);
  expect(app().draft).toBe("next");
  expect(runs).toHaveLength(1);
});
