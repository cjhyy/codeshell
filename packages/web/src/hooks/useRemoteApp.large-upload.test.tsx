import { afterEach, expect, test } from "bun:test";
import {
  mobilePrepareInputAttachments,
  mobileUploadNoSpace,
} from "@cjhyy/code-shell-core/session-v2";
import { act } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { V3Host, v3HostId, v3Row } from "../test-utils/sessionV3Host";
import { resumableInput, type ResumableInputServices } from "./mobileResumableUpload.js";
import { useRemoteApp } from "./useRemoteApp";

class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  send(payload: string) {
    this.sent.push(payload);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  message(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  Socket.all = [];
});
function define(target: object, key: PropertyKey, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  restores.push(() =>
    previous
      ? Object.defineProperty(target, key, previous)
      : void Reflect.deleteProperty(target, key),
  );
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const SIZE = 700 * 1024;
const LARGE = { maxBytes: 200 * 1024 * 1024, chunkBytes: 256 * 1024 };

/** A computer that confirms chunks per input, whatever ticket brought them. */
async function phone(largeUploads: object | null = LARGE) {
  ensureMiniDom();
  const values = new Map([
    ["cs.deviceId", "device-1"],
    ["cs.deviceSecret", "secret-1"],
  ]);
  define(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  define(globalThis, "WebSocket", { value: Socket });
  define(window, "location", {
    value: { origin: "http://127.0.0.1:3000", search: "", pathname: "/mobile" },
  });
  define(window, "history", { value: { replaceState() {} } });
  define(document, "visibilityState", { get: () => "visible" });
  let received = 0;
  let onChunk: (count: number) => void = () => {};
  const requests: Array<{ url: string; method?: string; range?: string }> = [];
  define(window, "fetch", {
    value: async (url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string> | undefined)?.["Content-Range"];
      requests.push({ url, method: init.method, range });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (!range) return new Response(null, { status: 201 });
      const chunk = /^bytes (\d+)-(\d+)\//.exec(range);
      onChunk(requests.length);
      // A real answer takes longer than noticing that the socket closed.
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (init.signal?.aborted) throw new Error("aborted");
      if (chunk) received = Number(chunk[2]) + 1;
      return Response.json({ received, complete: !chunk });
    },
  });
  const prepares: any[] = [];
  const hosts: V3Host[] = [];
  const hook = await renderHook(() => useRemoteApp());
  const connect = async () => {
    const ws = Socket.all.at(-1)!;
    const host = new V3Host(ws);
    host.rows = [v3Row("work"), v3Row("other")];
    host.answers[mobilePrepareInputAttachments] = (params: any) => {
      prepares.push(params);
      const uploadId = String(prepares.length).repeat(32);
      return {
        result: params.uploads.map(({ clientId }: { clientId: string }) => ({
          clientId,
          uploadId,
          putUrl: "/api/mobile/uploads/" + uploadId,
          expiresAt: Date.now() + 60_000,
          ...(params.resumable && { receivedBytes: received }),
        })),
      };
    };
    hosts.push(host);
    await act(async () => {
      ws.readyState = Socket.OPEN;
      ws.onopen?.();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
        workAttachmentUploads: 1,
        capabilities: { fileAttachments: 1, ...(largeUploads && { largeUploads }) },
      });
      await host.drain(settle);
    });
    return host;
  };
  const first = await connect();
  await act(async () => {
    hook.result.current.selectSession("work");
    await first.drain(settle);
  });
  const file = (size = SIZE) => ({
    clientId: "file",
    kind: "file" as const,
    file: {
      kind: "native-file" as const,
      name: "data.zip",
      type: "application/zip",
      size,
      arrayBuffer: async () => new ArrayBuffer(size),
      chunks: {
        read: async (_offset: number, length: number) => new Uint8Array(length),
        sha256: async () => "0".repeat(64),
      },
    },
  });
  return {
    hook,
    hosts,
    prepares,
    requests,
    connect,
    file,
    onChunk: (run: typeof onChunk) => (onChunk = run),
    submits: () => hosts.flatMap((host) => host.reads("session-v2/sessions/submitInput")),
    /** Keep answering until `done`, letting timers run. */
    async until(done: () => boolean) {
      for (let i = 0; i < 400 && !done(); i++)
        await act(async () => {
          await hosts.at(-1)!.drain(settle);
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      expect(done()).toBe(true);
    },
  };
}

test("a file continues on the next connection, and its message is submitted exactly once", async () => {
  const f = await phone();
  try {
    expect(f.hook.result.current.largeUploads).toEqual(LARGE);
    f.onChunk((count) => {
      if (count === 2) Socket.all[0]!.close();
    });
    let result: boolean | undefined;
    const progress: Array<{ sent: number; waiting: boolean }> = [];
    await act(async () => {
      void f.hook.result.current
        .sendChat({
          text: "read this",
          clientMessageId: "input-1",
          expectedSessionId: "work",
          attachments: [f.file()],
          onUploadProgress: (value) => void progress.push(value),
        })
        .then((sent) => (result = sent));
      await f.hosts[0]!.drain(settle);
    });
    await f.until(() => progress.some(({ waiting }) => waiting));
    expect(f.hook.result.current.largeUploads).toBeUndefined();
    await f.until(() => Socket.all.length === 2);
    expect([result, f.submits().length]).toEqual([undefined, 0]);
    await f.connect();
    await f.until(() => result !== undefined);
    expect(result).toBe(true);
    expect(f.prepares.map(({ inputId, resumable }) => [inputId, resumable])).toEqual([
      ["input-1", true],
      ["input-1", true],
    ]);
    const puts = f.requests.flatMap(({ range }) => (range ? [range] : []));
    expect(puts.filter((range) => range.startsWith("bytes 0-"))).toHaveLength(1);
    expect(puts.at(-1)).toBe(`bytes */${SIZE}`);
    expect(f.submits().map(({ params }) => params.input.attachments)).toMatchObject([
      [{ transport: "upload", uploadId: "2".repeat(32), name: "data.zip", size: SIZE }],
    ]);
    expect(f.hosts[0]!.reads("session-v2/sessions/submitInput")).toEqual([]);
  } finally {
    await f.hook.unmount();
  }
}, 20_000);

test("the first message of a new Session keeps that Session while its upload continues", async () => {
  const f = await phone();
  try {
    const creations = (ws: Socket) =>
      ws.sent.map((line) => JSON.parse(line)).filter(({ type }) => type === "session.create");
    await act(async () => {
      f.hook.result.current.newSession({ projectId: null });
      await f.hosts[0]!.drain(settle);
      Socket.all[0]!.message({
        type: "chat.accepted",
        clientRequestId: creations(Socket.all[0]!)[0].clientRequestId,
        sessionId: "new",
        projectId: null,
        cwd: null,
      });
      await f.hosts[0]!.drain(settle);
    });
    f.onChunk((count) => {
      if (count === 2) Socket.all[0]!.close();
    });
    let result: boolean | undefined;
    await act(async () => {
      void f.hook.result.current
        .sendChat({
          text: "read this",
          clientMessageId: "input-1",
          expectedSessionId: "new",
          attachments: [f.file()],
        })
        .then((sent) => (result = sent));
      await f.hosts[0]!.drain(settle);
    });
    await f.until(() => Socket.all.length === 2);
    await f.connect();
    await f.until(() => result !== undefined);
    expect(result).toBe(true);
    expect(creations(Socket.all[1]!)).toEqual([]);
    expect(f.hook.result.current.emptySessionReplacement).toBeUndefined();
    expect(f.submits().map(({ params }) => [params.sessionId, params.inputId])).toEqual([
      ["new", "input-1"],
    ]);
  } finally {
    await f.hook.unmount();
  }
}, 20_000);

test("cancelling ends the upload without a message, leaving the conversation pauses it", async () => {
  for (const leave of [false, true]) {
    const f = await phone();
    try {
      const cancel = new AbortController();
      let reason: string | undefined;
      let result: boolean | undefined;
      const paused: string[] = [];
      f.onChunk((count) => {
        if (count !== 2) return;
        if (leave) f.hook.result.current.selectSession("work");
        else cancel.abort();
      });
      await act(async () => {
        void f.hook.result.current
          .sendChat({
            text: "",
            expectedSessionId: "work",
            attachments: [f.file()],
            clientMessageId: "input-1",
            cancelUpload: cancel.signal,
            onUploadPaused: (id) => void paused.push(id),
            onRejected: (text) => (reason = text),
          })
          .then((sent) => (result = sent));
        await f.hosts[0]!.drain(settle);
      });
      await f.until(() => result !== undefined);
      expect(result).toBe(false);
      expect(reason).toMatch(leave ? /session|会话/i : /cancel|取消/i);
      expect(f.submits()).toEqual([]);
      expect(f.requests.at(-1)?.method).toBe(leave ? "PUT" : "DELETE");
      expect(paused).toEqual(leave ? ["input-1"] : []);
    } finally {
      await f.hook.unmount();
    }
    for (const restore of restores.splice(0).reverse()) restore();
    Socket.all = [];
  }
}, 20_000);

test("an older computer gets the whole file in one PUT, and nothing above 20 MiB", async () => {
  const f = await phone(null);
  try {
    const send = async (size: number) => {
      let result: boolean | undefined;
      await act(async () => {
        void f.hook.result.current
          .sendChat({ text: "", expectedSessionId: "work", attachments: [f.file(size)] })
          .then((sent) => (result = sent));
      });
      await f.until(() => result !== undefined);
      return result;
    };
    expect(await send(20 * 1024 * 1024 + 1)).toBe(false);
    expect(f.prepares).toEqual([]);
    expect(await send(1000)).toBe(true);
    expect(f.prepares).toHaveLength(1);
    expect(f.prepares[0]).not.toHaveProperty("resumable");
    expect(f.requests).toMatchObject([{ method: "PUT", range: undefined }]);
  } finally {
    await f.hook.unmount();
  }
}, 20_000);

test("a new Session is selected again on each new connection, and another computer is refused", async () => {
  const now: ReturnType<ResumableInputServices["current"]> = {
    online: true,
    largeUploads: LARGE,
    generation: 1,
    revision: 1,
    sessionId: "new",
  };
  let authority: string | undefined = "host/phone";
  const selected: unknown[] = [];
  const upload = resumableInput(
    {
      current: () => now,
      uploads: new Set(),
      sessionReads: {
        authorityKey: () => authority,
        getSnapshot: () => ({ selection: { phase: "fresh" } }),
        inputScope: async () => ({ hostId: "host", projectId: "p", sessionId: "new" }),
        prepareInputUploads: async () => [],
      } as unknown as ResumableInputServices["sessionReads"],
      roomRecovery: { authority: undefined, enabled: () => false },
      selectSession: (...args) => void selected.push(args),
      beginMobileUpload: async () => {
        throw new Error("unused");
      },
    },
    { inputId: "input", sessionId: "new", models: {} },
    LARGE,
  );
  const first = await upload.connect();
  expect(selected).toEqual([]);
  now.generation = 2;
  expect(first.current()).toBe(false);
  // A computer that came back without this feature can still take a small file on a new send.
  now.largeUploads = undefined;
  await expect(upload.connect()).rejects.toMatchObject({ problem: "connection" });
  now.largeUploads = LARGE;
  await upload.connect();
  expect(selected).toEqual([["new", 2]]);
  expect(upload.latest?.generation).toBe(2);
  authority = "other/phone";
  await expect(upload.connect()).rejects.toMatchObject({ key: "mobile.notice.verifyDevice" });
  authority = "host/phone";
  now.revision = 2;
  await expect(upload.connect()).rejects.toMatchObject({ problem: "left" });
  // Another computer never counts as a pause, whatever else changed.
  authority = "other/phone";
  await expect(upload.connect()).rejects.toMatchObject({ key: "mobile.notice.verifyDevice" });
  upload.close();
});

test("a room waits for its receipts, asks for each file and names a full disk", async () => {
  const now = { online: true, largeUploads: LARGE, generation: 1, revision: 1, roomId: "room" };
  const room = { authority: "host/phone", ready: false, enabled: () => room.ready };
  const asked: unknown[][] = [];
  const failures: Error[] = [];
  const roomInput = { roomId: "room", inputId: "input" };
  const upload = resumableInput(
    {
      current: () => now,
      uploads: new Set(),
      sessionReads: {} as ResumableInputServices["sessionReads"],
      roomRecovery: room,
      selectSession: () => {},
      beginMobileUpload: async (...args) => {
        asked.push(args);
        if (failures[0]) throw failures[0];
        return { clientId: "a", uploadId: "u", putUrl: "/u", expiresAt: 1, receivedBytes: 5 };
      },
    },
    { inputId: "input", roomInput, models: {} },
    LARGE,
  );
  const connecting = upload.connect();
  setTimeout(() => (room.ready = true), 20);
  const link = await connecting;
  const file = { clientId: "a", name: "a.zip", mime: "application/zip", size: 9 };
  expect(await link.prepare([file])).toMatchObject([{ receivedBytes: 5 }]);
  expect(asked).toEqual([[file, 1, roomInput, true]]);
  failures.push(Object.assign(new Error("full"), { code: mobileUploadNoSpace }));
  await expect(link.prepare([file])).rejects.toMatchObject({ problem: "noSpace" });
});

test("closing the computer while an upload waits for it ends the upload", async () => {
  const f = await phone();
  let result: boolean | undefined;
  f.onChunk((count) => {
    if (count === 2) Socket.all[0]!.close();
  });
  let waiting = false;
  await act(async () => {
    void f.hook.result.current
      .sendChat({
        text: "",
        expectedSessionId: "work",
        attachments: [f.file()],
        onUploadProgress: (value) => void (waiting ||= value.waiting),
      })
      .then((sent) => (result = sent));
    await f.hosts[0]!.drain(settle);
  });
  await f.until(() => waiting);
  // Past the pause after the interruption: it now waits for a connection.
  await new Promise((resolve) => setTimeout(resolve, 800));
  await f.hook.unmount();
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(result).toBe(false);
}, 20_000);

test("files that arrived before the connection was lost can be submitted under the same key", async () => {
  const f = await phone();
  try {
    const paused: string[] = [];
    let result: boolean | undefined;
    // The last question of an upload is its check. The line breaks before the message leaves.
    const submit = f.hosts[0]!;
    submit.answers["session-v2/sessions/submitInput"] = () => undefined;
    const send = Socket.all[0]!.send.bind(Socket.all[0]);
    Socket.all[0]!.send = (payload: string) => {
      if (payload.includes("submitInput")) throw new Error("socket is closing");
      send(payload);
    };
    await act(async () => {
      void f.hook.result.current
        .sendChat({
          text: "read this",
          clientMessageId: "input-1",
          expectedSessionId: "work",
          attachments: [f.file()],
          onUploadPaused: (id) => void paused.push(id),
        })
        .then((sent) => (result = sent));
    });
    await f.until(() => result !== undefined);
    expect([result, paused]).toEqual([false, ["input-1"]]);
    expect(f.requests.some(({ method }) => method === "DELETE")).toBe(false);
  } finally {
    await f.hook.unmount();
  }
}, 20_000);

test("a permission tightened during the upload applies to its message", async () => {
  const f = await phone();
  try {
    let result: boolean | undefined;
    f.onChunk((count) => {
      if (count === 2)
        Socket.all[0]!.message({
          type: "permission.mode",
          sessionId: "work",
          mode: "default",
        });
    });
    await act(async () => {
      Socket.all[0]!.message({
        type: "permission.mode",
        sessionId: "work",
        mode: "acceptEdits",
      });
      await settle();
    });
    expect(f.hook.result.current.permissionMode).toBe("acceptEdits");
    await act(async () => {
      void f.hook.result.current
        .sendChat({
          text: "",
          expectedSessionId: "work",
          permissionMode: f.hook.result.current.permissionMode,
          attachments: [f.file()],
        })
        .then((sent) => (result = sent));
    });
    await f.until(() => result !== undefined);
    expect(result).toBe(true);
    expect(f.submits().at(-1)!.params.input.permissionMode).toBe("default");
  } finally {
    await f.hook.unmount();
  }
}, 20_000);

test("an upload left for another Session stands still, and the next send there continues it once", async () => {
  const f = await phone();
  try {
    const select = (id: string) =>
      act(async () => {
        expect(f.hook.result.current.selectSession(id)).toBe(true);
        await f.hosts[0]!.drain(settle);
      });
    const parts: Array<{ id: string; sent?: number; total?: number; release?(): void }> = [];
    let result: boolean | undefined;
    const send = () =>
      act(async () => {
        result = undefined;
        void f.hook.result.current
          .sendChat({
            text: "read this",
            clientMessageId: "input-1",
            expectedSessionId: "work",
            attachments: [f.file()],
            onUploadPaused: (id, part) => void parts.push({ id, ...part }),
          })
          .then((sent) => (result = sent));
        await f.hosts[0]!.drain(settle);
      });
    let leaving = false;
    f.onChunk((count) => (leaving ||= count === 2));
    await send();
    await f.until(() => leaving);
    await select("other");
    await f.until(() => result !== undefined);
    expect(result).toBe(false);
    expect(parts).toMatchObject([{ id: "input-1", total: SIZE }]);
    expect(parts[0]!.sent).toBeGreaterThan(0);
    const before = f.requests.length;
    const confirmed = f.requests
      .flatMap(({ range }) => /-(\d+)\//.exec(range ?? "")?.[1] ?? [])
      .map((end) => Number(end) + 1);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await select("work");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Neither leaving nor coming back sends anything.
    expect(f.requests).toHaveLength(before);
    expect(f.submits()).toEqual([]);

    await send();
    await f.until(() => result !== undefined);
    expect(result).toBe(true);
    expect(f.prepares.map(({ inputId }) => inputId)).toEqual(["input-1", "input-1"]);
    const start = Number(/^bytes (\d+)-/.exec(f.requests[before]!.range!)![1]);
    expect(confirmed).toContain(start);
    expect(f.requests.some(({ method }) => method === "DELETE")).toBe(false);
    expect(f.submits().map(({ params }) => params.sessionId ?? params.input.sessionId)).toEqual([
      "work",
    ]);
    parts[0]!.release!();
    await settle();
    expect(f.requests.at(-1)).toMatchObject({
      method: "DELETE",
      url: "/api/mobile/uploads/" + "1".repeat(32),
    });
  } finally {
    await f.hook.unmount();
  }
}, 20_000);
