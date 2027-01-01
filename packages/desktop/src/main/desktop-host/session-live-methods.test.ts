import { expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome, type StreamEvent } from "@cjhyy/code-shell-core";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { HostOutput } from "./host-output.js";
import { StoredDesktopOutput, type OutputMutation } from "./stored-output.js";
import { notifySessionHistory } from "./session-history-notifications.js";
import { SessionOutputJournal, OutputDeltaJournal } from "@cjhyy/code-shell-core/internal";
import { historyPorts, hello, result, failure } from "./session-history-ports.fixture.js";
const { fixture, connect, storage } = historyPorts();
const open = "session-v2/sessions/open",
  changes = "session-v2/sessions/changes",
  sub = "session-v2/sessions/subscribe";
test("MessagePort offers live independently, catches up after open and fences revocation", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  const frames: unknown[] = [];
  const client = connect(server, 8, frames);

  const hello3 = sessionV3.initialize.result.parse(result(await client("initialize", hello)));
  expect(hello3.capabilities.methods).toContain(sub);
  f.turn("one", "first");
  const opened = sessionV3[open].result.parse(result(await client(open, f.address)));
  f.turn("two", "newer");
  const request = { ...f.address, since: opened.watermark, incarnation: opened.incarnation };
  const { subscriptionId, watermark } = sessionV3[sub].result.parse(
    result(await client(sub, request)),
  );
  expect(frames).toHaveLength(0);
  await client(changes, request);
  expect(frames[0]).toMatchObject({ params: { subscriptionId, n: 1 } });
  expect(JSON.stringify(frames)).toContain("newer");
  expect(frames.at(-1)).toMatchObject({ method: "session-v2/synchronized", params: { watermark } });
  server.sessionV2WorkspaceChanged(f.address.sessionId);
  await client("initialize", hello);
  expect(frames).toContainEqual(
    expect.objectContaining({
      method: "session-v2/session/unsubscribed",
      params: expect.objectContaining({ subscriptionId, reason: "revoked" }),
    }),
  );
});

test("a delta shares the entry checks and still rejects revocation during the read", async () => {
  const f = await fixture();
  const { methods, phone, desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  f.turn("one", "first");
  const opened = sessionV3[open].result.parse(result(await desktop(open, f.address)));
  const request = { ...f.address, since: opened.watermark, incarnation: opened.incarnation };
  const auth = { ...phone(), version: 3 as const };
  const lookup = auth.projects;
  const identity = f.adapter.historyIdentity;
  const read = f.adapter.readHistory;
  let grants = 0;
  let registrations = 0;
  let revoked = false;
  auth.projects = async (id) => {
    grants++;
    return revoked ? [] : lookup(id);
  };
  f.adapter.historyIdentity = async (...args) => {
    registrations++;
    return identity(...args);
  };
  const batch = await methods.liveRead(auth, request, false);
  batch.assertCurrent();
  expect(grants).toBe(3);
  expect(registrations).toBe(2);
  f.adapter.readHistory = async (command) => {
    const result = await read(command);
    revoked = true;
    return result;
  };
  const rejected = await methods.liveRead(auth, request, false).catch((error) => error);
  expect(rejected).toMatchObject({ code: -32010 });
});

test("HostOutput publishes UTF-16 deltas before the output journal commits", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  const frames: { method: string; params: Record<string, unknown> }[] = [];
  const client = connect(server, 4, frames);
  result(await client("initialize", hello));
  const { sessionId } = f.address,
    runId = "run";
  const root = f.manager.getStorageDir();
  f.manager.startSessionRun(f.state, runId);
  const journal = new SessionOutputJournal(root, sessionId, runId);
  const stored = new StoredDesktopOutput(root);
  const output = new HostOutput(
    Promise.resolve({
      async request<T>(_command: string, mutation?: unknown) {
        return stored.mutate(mutation as OutputMutation) as T;
      },
    }),
    (batch) => {
      for (const frame of batch) {
        notifySessionHistory(storage().index, frame);
        server.notifyOutput(frame);
      }
    },
    () => {},
    () => {},
    (error) => {
      throw error;
    },
  );
  const push = (event: StreamEvent) =>
    output.push(
      JSON.stringify({ jsonrpc: "2.0", method: "agent/streamEvent", params: { sessionId, event } }),
    );
  const live = new OutputDeltaJournal({
    commit: (events) => events.map((e) => journal.append(e)),
    publish: push,
  });
  const append = (event: StreamEvent) => push({ ...event, outputCursor: live.commitWith(event) });
  append({ type: "session_started", sessionId, runId, promptTokens: 0 });
  append({
    type: "session_user_message",
    sessionId,
    runId,
    clientMessageId: "message",
    text: "hello",
  });
  await output.drain();
  const first = sessionV3[open].result.parse(result(await client(open, f.address)));
  const params = { ...f.address, incarnation: first.incarnation, since: first.watermark };
  result(await client("session-v2/sessions/subscribe", params));
  const start = performance.now();
  for (const text of ["中", "\ud83d", "\ude00", "文"])
    live.push({ type: "text_delta", runId, text });
  await output.drain();
  const deltas = () => frames.filter((n) => n.method.endsWith("Message/delta"));
  for (let i = 0; i < 80 && !deltas().length; i++) await Bun.sleep(10);
  console.log(JSON.stringify({ firstDeltaMs: performance.now() - start }));
  expect(deltas().map((n) => n.params)).toMatchObject([{ offset: 0, delta: "中😀文" }]);
  expect(result(await client(changes, params))).toMatchObject({ next: first.watermark, items: [] });
  live.push({ type: "text_delta", runId, text: "续" });
  await output.drain();
  for (let i = 0; i < 80 && deltas().length < 2; i++) await Bun.sleep(10);
  expect(deltas().at(-1)?.params).toMatchObject({ offset: 4, delta: "续" });
  append({ type: "turn_complete", runId, reason: "completed", text: "中😀文续" });
  await output.drain();
  const disk = sessionV3[changes].result.parse(result(await client(changes, params)));
  if (disk.reset) throw Error("reset");
  for (let i = 0; i < 100 && frames.at(-1)?.params.watermark !== disk.next; i++)
    await Bun.sleep(15);
  expect(frames.at(-1)?.params.watermark).toBe(disk.next);
  expect(frames.find((n) => n.method.endsWith("item/completed"))?.params.item).toMatchObject({
    text: { text: "中😀文续" },
  });
});

test("zero-head handover rejects first publication and never synchronizes over a reset", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  const frames: { method: string; params: { reason?: string } }[] = [];
  const client = connect(server, 7, frames);
  result(await client("initialize", hello));
  const current = async () =>
    sessionV3[open].result.parse(
      result(await client(open, { ...f.address, initialTurnsPage: { itemsView: "notLoaded" } })),
    );
  const input = async () => ({
    ...f.address,
    since: 0,
    incarnation: (await current()).incarnation,
  });
  const empty = await input();
  result(await client(sub, empty));
  await client(changes, empty);
  expect(frames.at(-1)).toMatchObject({
    method: "session-v2/synchronized",
    params: { watermark: 0 },
  });
  const { sessionId } = f.address,
    runId = "blocks";
  f.manager.startSessionRun(f.state, runId);
  const writer = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
  const event = { type: "session_started" as const, runId, sessionId, promptTokens: 0 };
  const outputCursor = writer.append(event);
  server.notifyOutput({
    origin: "worker",
    envelope: { sessionId, event: { ...event, outputCursor } },
  });
  for (let i = 0; i < 100 && frames.at(-1)?.params.reason !== "removed"; i++) await Bun.sleep(20);
  expect(frames.at(-1)).toMatchObject({
    method: "session-v2/session/unsubscribed",
    params: { reason: "removed" },
  });
  failure(await client(sub, empty), -32021);
  const write = (id: string, n: number, text: string) =>
    writer.append({
      type: "assistant_message",
      runId,
      itemSource: { channel: "fileTracker", itemId: id },
      message: {
        role: "assistant",
        content: Array.from({ length: n }, () => ({ type: "text", text })),
      },
    } as StreamEvent);
  write("a", 499, "block");
  const request = await input();
  const ok = sessionV3[sub].result.parse(result(await client(sub, request)));
  result(
    await client("session-v2/sessions/unsubscribe", {
      hostId: f.address.hostId,
      subscriptionId: ok.subscriptionId,
    }),
  );
  expect(frames.filter((n) => n.method.startsWith("session-v2/item/"))).toHaveLength(499);
  write("b", 1, "more");
  const before = frames.length;
  failure(await client(sub, request), -32021);
  write("c", 20, "文".repeat(23000));
  failure(await client(sub, { ...request, since: ok.watermark }), -32021);
  expect(frames.length).toBe(before);
});

test("a new handshake or lost registration during the worker read cancels the outstanding watch", async () => {
  const f = await fixture();
  f.turn("r", "private");
  const read = f.adapter.readHistory;
  const ready = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const { server } = f.endpoints(
    {
      ...f.adapter,
      async readHistory(command) {
        const answer = await read(command);
        if (command.read === "liveState") {
          ready.resolve();
          await gate.promise;
        }
        return answer;
      },
    },
    true,
    true,
  );
  const frames: unknown[] = [];
  let port!: MessagePort;
  const viewer = connect(server, 5, frames, (p) => (port = p));
  result(await viewer("initialize", hello));
  const first = sessionV3[open].result.parse(result(await viewer(open, f.address)));
  const incoming: unknown[] = [];
  port.onmessage = (e) => incoming.push(e.data);
  const send = (method: string, id: number, params: object) =>
    port.postMessage({ jsonrpc: "2.0", method, id, params });
  send(sub, 80, { ...f.address, since: 0, incarnation: first.incarnation });
  await ready.promise;
  send("initialize", 81, hello);
  for (let i = 0; i < 100 && !incoming.length; i++) await Bun.sleep(10);
  gate.resolve();
  for (let i = 0; i < 100 && incoming.length < 2; i++) await Bun.sleep(10);
  expect(incoming).toMatchObject([
    { id: 81, result: { sessionVersion: 3 } },
    { id: 80, error: { code: -32010 } },
  ]);
  expect(JSON.stringify(incoming)).not.toContain("private");
});

test("a live watch shares the acknowledged port's limit, drains once and resubscribes", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  let port!: MessagePort;
  const frames: { method: string; params: { subscriptionId?: string; n?: number } }[] = [];
  const client = connect(server, 6, frames, (p) => (port = p));
  result(await client("initialize", { protocolVersions: ["2.0"], streamAck: true }));
  result(await client("initialize", hello));
  f.turn("one", "first");
  const opened = sessionV3[open].result.parse(result(await client(open, f.address)));
  const request = { ...f.address, since: opened.watermark, incarnation: opened.incarnation };
  result(await client(sub, request));
  await client(changes, request);
  expect(frames.at(-1)?.method).toBe("session-v2/synchronized");
  server.setOwner("other", 6);
  server.setStreamView("other", true);
  for (let i = frames.length; i < 4098; i++)
    server.notifySession("other", "agent/streamEvent", { sessionId: "other" });
  await client(changes, request);
  expect(frames).toHaveLength(4096);
  const ack = (received: number) =>
    port.postMessage({ jsonrpc: "2.0", method: "host/streamAck", params: { received } });
  ack(4095);
  await client(changes, request);
  expect(frames).toHaveLength(4096);
  ack(1);
  await client(changes, request);
  expect(frames.slice(4096)).toMatchObject([{ method: "host/streamResync" }]);
  const next = sessionV3[sub].result.parse(result(await client(sub, request)));
  await client(changes, request);
  expect(frames[4097]?.params).toMatchObject({ subscriptionId: next.subscriptionId, n: 1 });
  expect(frames.filter((n) => n.method === "host/streamResync")).toHaveLength(1);
});

test("projected turn_diff, progress and checkpoints reach full and summary subscribers independently", async () => {
  const f = await fixture();
  const { server, methods } = f.endpoints(f.adapter, true, true);
  const { sessionId } = f.address,
    runId = "diff";
  f.manager.startSessionRun(f.state, runId);
  const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
  const publish = (event: StreamEvent) => {
    const outputCursor = journal.append(event);
    server.notifyOutput({
      origin: "worker",
      envelope: { sessionId, event: { ...event, outputCursor } },
    });
  };
  publish({ type: "session_started", runId, sessionId, promptTokens: 0 });
  const listen = async (id: number, view: "summary" | "full") => {
    const frames: { method: string; params: Record<string, unknown> }[] = [];
    const viewer = connect(server, id, frames);
    result(await viewer("initialize", hello));
    const first = sessionV3[open].result.parse(result(await viewer(open, f.address)));
    result(
      await viewer(sub, {
        ...f.address,
        view,
        incarnation: first.incarnation,
        since: first.watermark,
      }),
    );
    return frames;
  };
  const full = await listen(10, "full");
  const summary = await listen(11, "summary");
  methods.liveSource!.background({
    sessionId,
    active: true,
    workId: "test",
    phase: "tool",
    permissionDenials: 2,
  });
  publish({
    type: "turn_diff",
    runId,
    turnId: runId,
    cwd: "workspace",
    complete: true,
    files: [{ path: "a.ts", status: "modified", diff: "@@ private", added: 1, removed: 2 }],
    trackedPaths: [],
    toolCallIds: [],
    omissions: [],
  } as StreamEvent);
  const updated = (frames: typeof full) =>
    frames.some((n) => n.method === "session-v2/item/completed");
  for (let i = 0; i < 100 && !(updated(full) && updated(summary)); i++) await Bun.sleep(20);
  expect(full.find((n) => n.method.endsWith("/patchUpdated"))?.params).toMatchObject({
    turnId: runId,
    path: "a.ts",
    diff: { text: "@@ private" },
  });
  expect(JSON.stringify(summary)).not.toContain("@@ private");
  for (const frames of [summary, full]) {
    expect(updated(frames)).toBe(true);
    expect(frames.filter((n) => n.method.endsWith("/status")).at(-1)?.params.status).toMatchObject({
      backgroundWork: [{ workId: "test", phase: "tool", permissionDenials: 2 }],
    });
    expect(frames.map((n) => n.params.n)).toEqual(frames.map((_, i) => i + 1));
  }
  methods.liveSource!.background({ sessionId, active: false, workId: "test" });
  const last = () => summary.filter((n) => n.method.endsWith("/status")).at(-1)?.params.status;
  for (let i = 0; i < 100 && JSON.stringify(last())?.includes("permissionDenials"); i++)
    await Bun.sleep(20);
  expect(last()).toMatchObject({ backgroundWork: [] });
});

test("preload pins opt-in v3 reads and notifications to one real MessagePort", async () => {
  const { DesktopHostClient } = await import("../../preload/desktop-host-client.js");
  const f = await fixture();
  f.turn("preload", "visible");
  const { server } = f.endpoints(f.adapter, true, true);
  const client = new DesktopHostClient();
  const notices: unknown[] = [];
  const off = client.onSessionNotice((n) => notices.push(n));
  const attach = async (id: number) => {
    let port!: MessagePort;
    connect(server, id, [], (p) => (port = p));
    await client.attach(port);
  };
  try {
    await attach(12);
    const read = client.sessionReadTransport();
    await read("initialize", hello);
    const view = await read(open, f.address);
    const request = { ...f.address, since: 0, incarnation: view.incarnation };
    const ack = await read(sub, request);
    await read(changes, request);
    expect(notices.at(-1)).toMatchObject({
      method: "session-v2/synchronized",
      params: { subscriptionId: ack.subscriptionId, watermark: view.watermark },
    });
    await attach(13);
    await expect(read(sub, request)).rejects.toThrow();
    expect((await client.sessionReadTransport()("initialize", hello)).sessionVersion).toBe(3);
  } finally {
    off();
    client.disconnect("unavailable");
  }
});

test.each(["liveState", "verifyChanges", "sessions/changes", "sessions/open"])(
  "a failed %s metadata read is rechecked once before any frame crosses the port",
  async (proof) => {
    const f = await fixture();
    let misses = 0,
      attempts = 0;
    const { server, methods } = f.endpoints(
      {
        ...f.adapter,
        async readHistory(command) {
          if (command.read === proof) {
            attempts++;
            if (misses > 0) {
              misses--;
              if (command.read === "sessions/changes" || command.read === "sessions/open") {
                // A state.json replacement during Core's descriptor check and
                // persistent corruption both reach the Host as sourceFailed.
                return { status: "sourceFailed", cause: "damaged" } as Awaited<
                  ReturnType<typeof f.adapter.readHistory<typeof command>>
                >;
              }
              return { status: "unavailable" };
            }
          }
          return f.adapter.readHistory(command);
        },
      },
      true,
      true,
    );
    const frames: { method: string; params: Record<string, unknown> }[] = [];
    const client = connect(server, 6, frames);
    result(await client("initialize", hello));
    f.turn("a", "first");
    const first = sessionV3[open].result.parse(result(await client(open, f.address)));
    result(
      await client(sub, { ...f.address, incarnation: first.incarnation, since: first.watermark }),
    );
    const wake = async (count: number) => {
      misses = count;
      attempts = 0;
      methods.liveSource!.invalidate(f.address.sessionId);
      for (
        let i = 0;
        i < 100 &&
        !frames.some(
          (n) =>
            n.method === "host/streamResync" ||
            (n.method === "session-v2/synchronized" &&
              Number(n.params.watermark) > first.watermark),
        );
        i++
      )
        await Bun.sleep(10);
    };
    f.turn("b", "second");
    await wake(1);
    expect(attempts).toBe(2);
    expect(frames.at(-1)?.method).toBe("session-v2/synchronized");
    expect(frames.filter((n) => JSON.stringify(n.params).includes("second"))).toHaveLength(1);
    expect(frames.length).toBeGreaterThan(1);
    frames.splice(0);
    f.turn("c", "never release");
    await wake(3);
    expect(attempts).toBe(2);
    expect(frames).toMatchObject([{ method: "host/streamResync" }]);
  },
);

test("reading a Session records the end of a background command whose owner died, and only of that one", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  const frames: { method: string; params: Record<string, any> }[] = [];
  const client = connect(server, 9, frames);
  result(await client("initialize", hello));
  const { sessionId } = f.address;
  f.turn("one", "first", false);
  const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, "one");
  const shells = join(codeShellHome(), "bg-shells", sessionId);
  mkdirSync(shells, { recursive: true });
  try {
    const ended = Date.now() - 3_600_000;
    for (const id of ["bg_gone", "bg_unknown"]) {
      journal.append({
        type: "tool_use_start",
        runId: "one",
        timestamp: ended - 60_000,
        toolCall: { id: "call-" + id, toolName: "Bash", args: { command: "watch " + id } },
      } as StreamEvent);
      journal.append({
        type: "background_work_started",
        runId: "one",
        workId: id,
        toolCallId: "call-" + id,
        workKind: "shell",
        description: id,
        background: true,
      } as StreamEvent);
    }
    journal.append({ type: "turn_complete", runId: "one", reason: "completed", text: "first" });
    // Only the first left a log behind.
    writeFileSync(join(shells, "bg_gone.log"), "last line");
    utimesSync(join(shells, "bg_gone.log"), ended / 1000, ended / 1000);
    const opened = sessionV3[open].result.parse(result(await client(open, f.address)));
    result(
      await client(sub, {
        ...f.address,
        since: opened.watermark,
        incarnation: opened.incarnation,
      }),
    );
    const settled = () =>
      frames.filter((n) => n.method.endsWith("item/completed")).map((n) => n.params.item);
    for (let i = 0; i < 200 && !settled().length; i++) await Bun.sleep(10);
    expect(settled()).toMatchObject([{ workId: "bg_gone", cancelled: true }]);
    expect(Math.abs(settled()[0].completedAt - ended)).toBeLessThan(2);
    const again = sessionV3[open].result.parse(result(await client(open, f.address)));
    expect(again.watermark).toBeGreaterThan(opened.watermark);
  } finally {
    rmSync(shells, { recursive: true, force: true });
  }
});

test("one Host shows a turn's model to a version 4 port only, in reads and in live notices", async () => {
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  const peers = [3, 4].map((version) => {
    const frames: unknown[] = [];
    return { version, frames, client: connect(server, 20 + version, frames) };
  });
  const write = (runId: string) => {
    f.manager.startSessionRun(f.state, runId);
    const { sessionId } = f.address;
    const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
    for (const event of [
      { type: "session_started", sessionId, promptTokens: 0 },
      { type: "session_user_message", sessionId, clientMessageId: "ask-" + runId, text: "问题" },
      { type: "turn_model", id: "answered-" + runId, effort: "high" },
      { type: "turn_complete", reason: "completed", text: "ok" },
    ] as StreamEvent[])
      journal.append({ ...event, runId });
  };
  write("one");
  const opened = [];
  for (const { version, client } of peers) {
    const offer = await client("initialize", { ...hello, sessionVersions: [version] });
    expect(result(offer)).toMatchObject({ sessionVersion: version });
    const page = sessionV3[open].result.parse(result(await client(open, f.address)));
    expect(page.turns[0]!.model).toEqual(
      version === 4 ? { id: "answered-one", effort: "high" } : undefined,
    );
    opened.push(page);
  }
  write("two");
  for (const [index, { version, client, frames }] of peers.entries()) {
    const { incarnation, watermark: since } = opened[index]!;
    const request = { ...f.address, incarnation, since };
    const changed = result(await client(changes, request));
    expect(JSON.stringify(changed).includes("answered-two")).toBe(version === 4);
    result(await client(sub, request));
    await client(changes, request);
    expect(JSON.stringify(frames)).toContain("ask-two");
    expect(JSON.stringify(frames).includes("answered-two")).toBe(version === 4);
  }
});
