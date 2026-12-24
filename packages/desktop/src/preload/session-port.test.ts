import { expect, test } from "bun:test";
import { DesktopHostClient } from "./desktop-host-client.js";
import { historyPorts, hello } from "../main/desktop-host/session-history-ports.fixture.js";

const { fixture, connect, cleanup, storage } = historyPorts();
test("the desktop v3 port rejects a mixed hello before it can select or replace a reader", async () => {
  const f = await fixture();
  const host = new DesktopHostClient();
  cleanup.push(() => host.disconnect("unavailable"));
  let port!: MessagePort;
  connect(f.server, 5, [], (p) => (port = p));
  await host.attach(port, 1);
  const read = host.sessionReadTransport();
  await expect(read("initialize", { sessionVersions: [3, 2] })).rejects.toMatchObject({
    code: -32602,
  });
  await read("initialize", { sessionVersions: [3] });
  await expect(read("initialize", { sessionVersions: [2] })).rejects.toMatchObject({
    code: -32602,
  });
});

test("SessionClient reads, writes and recovers a production DesktopHostServer over MessagePort", async () => {
  const { installDesktopSessions } = await import("../renderer/session-connection.js");
  const f = await fixture();
  const { server } = f.endpoints(f.adapter, true, true);
  f.turn("first", "中文");
  const host = new DesktopHostClient();
  cleanup.push(() => host.disconnect("unavailable"));
  const owner = installDesktopSessions(
    host.sessionV3,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  cleanup.push(owner.dispose);
  const { client } = owner;
  let windowId = 5;
  const attach = async (generation: number) => {
    let port!: MessagePort;
    connect(server, ++windowId, [], (p) => (port = p));
    await host.attach(port, generation);
    await owner.ready();
  };
  await attach(1);
  const { projectId, sessionId } = f.scope;
  expect(client.hello?.sessionVersion).toBe(3);
  expect((await client.projects()).some((p) => p.projectId === projectId)).toBe(true);
  const dir = await client.directory([projectId]);
  expect(dir.rows(projectId).map((r) => r.sessionId)).toContain(sessionId);
  const view = await client.open(sessionId);
  expect(view.state.turns[0]?.itemsView).toBe("full");
  const [turn] = (await view.listTurns({ itemsView: "full" })).data;
  const items = await view.listItems({ turnId: turn!.turnId });
  const msg = items.data.find((i) => i.type === "agentMessage")!;
  const read = await view.readRange(msg.turnId, msg.itemId, {
    field: "text",
    offset: 0,
    length: 3,
  });
  expect(read.part).toMatchObject({ text: "中", end: false });
  expect(read.next?.offset).toBe(3);
  const edit = { ...f.address, operationId: "rename", customTitle: "test" };
  await client.updateMeta(edit);
  expect(dir.rows(projectId)[0]?.title).toBe("test");
  expect(
    await client.updateMeta({ ...edit, customTitle: "conflict" }).catch((e) => e),
  ).toMatchObject({ code: -32022 });
  await client.updateSettings({ ...f.address, operationId: "clear", model: null });
  host.disconnect("reconnecting");
  f.turn("second", "after");
  await attach(1);
  for (let i = 0; i < 200 && view.state.turns.length !== 2; i++) await Bun.sleep(10);
  expect(view.state.turns).toHaveLength(2);
  expect(f.commands.some((c) => c.read === "sessions/changes")).toBe(true);
  server.sessionV2WorkspaceChanged(sessionId);
  for (let i = 0; i < 200 && client.current; i++) await Bun.sleep(10);
  expect(client.current).toBeUndefined();
  expect(dir.rows(projectId)).toEqual([]);
  await expect(client.open(sessionId)).rejects.toThrow();
  await attach(2);
  await client.open(sessionId);
  await attach(3);
  expect(client.current).toBeUndefined();
});

test("real desktop input admission and reservations keep the original operation across preload restart", async () => {
  const { installDesktopSessions } = await import("../renderer/session-connection.js");
  const f = await fixture();
  f.turn("first", "ready");
  const dispatched: string[] = [];
  const { server } = f.endpoints(
    {
      ...f.adapter,
      inputReservation: (...args) => storage().db.request("session-v2/inputReservation", args),
      inputEvidence: async () => "accepted-turn",
    },
    true,
    true,
    async (channel, params, context) => {
      expect(context.sessionProtocol).toBe(3);
      expect(params.sessionId).toBe(f.scope.sessionId);
      expect(params.clientMessageId).toBe(channel);
      if (channel === "native") expect(params.requireExisting).toBe(true);
      dispatched.push(channel);
      context.progress!.accepted();
      return new Promise(() => {}); // The turn goes on; only its input is answered here.
    },
  );
  const connectWindow = async (id: number) => {
    const host = new DesktopHostClient();
    cleanup.push(() => host.disconnect("unavailable"));
    const owner = installDesktopSessions(
      host.sessionV3,
      Object.assign(new EventTarget(), { hidden: false }),
    );
    cleanup.push(owner.dispose);
    let port!: MessagePort;
    connect(server, id, [], (p) => (port = p));
    await host.attach(port, 1);
    await owner.ready();
    await owner.client.open(f.address.sessionId);
    return owner.client;
  };
  const a = await connectWindow(7),
    b = await connectWindow(8);
  for (const channel of ["native", "external"] as const) {
    const key = { ...f.scope, inputId: channel, operationId: "operation-" + channel };
    const input: Record<string, string> =
      channel === "native" ? { task: "hello" } : { text: "hello" };
    const value = { ...key, channel, input };
    const result = await a.submitInput(value);
    expect(result.receipt).toEqual({ ...key, status: "accepted", turnId: "accepted-turn" });
    expect(await b.submitInput(value)).toEqual({ receipt: result.receipt });
  }
  expect(dispatched).toEqual(["native", "external"]);
});

test.each(["unowned", "shared-native", "shared-external"] as const)(
  "%s: a spectator keeps the live read and can submit the queued input once after release",
  async (kind) => {
    const { installDesktopSessions } = await import("../renderer/session-connection.js");
    const f = await fixture();
    const { sessionId } = f.scope;
    const runId = "other-run";
    const journal = f.turn(runId, "first", false);
    const dispatched: unknown[] = [];
    let external = kind === "shared-external";
    const { server } = f.endpoints(
      {
        ...f.adapter,
        inputReservation: (...args) => storage().db.request("session-v2/inputReservation", args),
        inputEvidence: async () => "next-run",
      },
      true,
      true,
      async (_channel, params, ctx) => {
        dispatched.push(params.clientMessageId);
        ctx.progress!.accepted();
        return new Promise(() => {});
      },
      undefined,
      {
        hostId: f.adapter.hostId,
        workspace: (_target, _ctx, read) => read(f.main),
        descriptor: () => undefined,
        view: () => external ? {
          live: true, ownerWebContentsId: 9, runtimeEpoch: 1, runActive: true, runId,
          running: true, active: true, retained: false, faulted: false, queuedAtTerminal: 0,
          modelKey: "codex/test", goalToolsAvailable: true,
        } : undefined,
        append: async () => { dispatched.push("external append"); return "inserted"; },
      },
    );
    if (kind !== "unowned") {
      server.setStreamView(sessionId, true);
      server.setOwner(sessionId, 9);
    }
    const host = new DesktopHostClient();
    cleanup.push(() => host.disconnect("unavailable"));
    const owner = installDesktopSessions(
      host.sessionV3,
      Object.assign(new EventTarget(), { hidden: false }),
    );
    cleanup.push(owner.dispose);
    const { client } = owner;
    let port!: MessagePort;
    connect(server, 5, [], (p) => (port = p));
    await host.attach(port, 1);
    await owner.ready();
    const view = await client.open(sessionId);
    expect(view.state.turns.at(-1)).toMatchObject({ turnId: runId, status: "inProgress" });
    const action = {
      kind: "append", inputId: "queued", id: "draft", expectedRunId: runId, text: "next",
    } as const;
    expect(await client.control(sessionId, action)).toEqual({ kind: "queued", turnId: runId });
    expect(await client.control(sessionId, { ...action, inputId: "late", expectedRunId: "old" }))
      .toEqual({ kind: "stale" });
    // Stop works from every window; interrupt-and-send needs the one that sends next.
    expect(await client.control(sessionId, { kind: "stop", expectedRunId: runId }))
      .toMatchObject({ kind: "completed", value: { stopped: true } });
    if (kind !== "unowned") {
      const redirect = { kind: "stop", expectedRunId: runId, keepGoal: true } as const;
      const denial = await client.control(sessionId, redirect).catch(e => e);
      expect(denial.code).toBe(-32010);
    }
    expect(await client.control(sessionId, { kind: "withdraw", id: action.id }))
      .toEqual({ kind: "unsupported" });
    if (kind !== "unowned") {
      // A shared view grants neither Goal control nor a command fallback.
      const denial = await client.control(sessionId, { kind: "goalGet" }).catch(e => e);
      expect(denial.code).toBe(-32010);
    }
    expect(client.isRevoked(sessionId)).toBe(false);
    expect((await view.listTurns()).data[0]?.turnId).toBe(runId);
    expect(dispatched).toEqual([]);
    expect(f.calls.legacy).toBe(0);

    const end = { type: "turn_complete", runId, reason: "completed", text: "first" } as const;
    const event = { ...end, outputCursor: journal.append(end) };
    storage().index.outputPublished(sessionId);
    server.notifyOutput({ origin: external ? "external" : "worker", envelope: { sessionId, event } });
    for (let i = 0; i < 200 && view.state.turns.at(-1)?.status !== "completed"; i++)
      await Bun.sleep(10);
    expect(view.state.turns.at(-1)?.status).toBe("completed");
    external = false;
    f.manager.updateSessionState(sessionId, { status: "completed" }, runId);
    const { SessionQueue } = await import("@cjhyy/code-shell-session-client");
    const queue = new SessionQueue(client, sessionId, () => {});
    cleanup.push(() => queue.close());
    await queue.enqueue({ id: action.id, inputId: action.inputId, text: action.text });
    if (kind !== "unowned") {
      // A shared window may see and arrange pending text. It must not take
      // a delivery token that would immediately fail submission admission.
      expect(await queue.claim(action.id, "send").catch(e => e)).toMatchObject({ code: -32010 });
      await queue.refresh();
      expect(queue.state?.items[0]?.status).toBe("queued");
      expect(client.isRevoked(sessionId)).toBe(false);
      expect(dispatched).toEqual([]);
    }
    server.setOwner(sessionId, null);
    server.setStreamView(sessionId, false);
    const resolve = await queue.claim(action.id, "send");
    const next = {
      ...f.scope, operationId: "submit", inputId: action.inputId,
      channel: "work" as const, input: { task: action.text },
    };
    const reply = await client.submitInput(next);
    expect(reply.receipt).toMatchObject({ status: "accepted", inputId: action.inputId });
    expect(await client.submitInput(next)).toEqual({ receipt: reply.receipt });
    expect(dispatched).toEqual([action.inputId]);
    await resolve("delivered").catch(() => queue.refresh());
    expect(queue.state?.items).toEqual([]);

    server.setOwner(sessionId, 9); // Another window owns it; this one keeps reading.
    expect((await view.listTurns()).data.length).toBeGreaterThan(0);
    expect(client.isRevoked(sessionId)).toBe(false);
    server.setDeleting(sessionId, true);
    for (let i = 0; i < 200 && !client.isRevoked(sessionId); i++) await Bun.sleep(10);
    expect(client.isRevoked(sessionId)).toBe(true);
    await expect(client.open(sessionId)).rejects.toThrow();
  },
);

test.each(["recovered", "busy", "revoked"] as const)(
  "spectator append retries only the busy history read (%s)",
  async (mode) => {
    const f = await fixture();
    const { sessionId } = f.scope;
    f.turn("prior", "active", false);
    let reads = 0;
    const { server, desktop } = f.endpoints({
      ...f.adapter,
      async readHistory(command) {
        if (command.read === "sessions/open") {
          reads++;
          if (mode === "revoked" && reads === 2) server.setStreamView(sessionId, false);
          if (reads === 1 || mode === "busy")
            return { status: "sourceFailed", cause: "busy" } as Awaited<
              ReturnType<typeof f.adapter.readHistory<typeof command>>
            >;
        }
        return f.adapter.readHistory(command);
      },
    }, true, true, undefined, undefined, {
      hostId: f.adapter.hostId,
      workspace: (_target, _ctx, read) => read(f.main),
      descriptor: () => undefined,
      view: () => undefined,
    });
    server.setOwner(sessionId, 9);
    server.setStreamView(sessionId, true);
    expect(await desktop("initialize", hello)).toHaveProperty("result");
    const reply = await desktop("session-v2/sessions/control", {
      ...f.address,
      action: { kind: "append", expectedRunId: "prior", inputId: "m", id: "draft", text: "next" },
    });
    if (mode === "recovered") expect(reply).toEqual({ result: { kind: "queued", turnId: "prior" } });
    else expect(reply).toMatchObject({ error: { code: mode === "busy" ? -32012 : -32010 } });
    expect(reads).toBe(mode === "busy" ? 4 : 2);
    expect(f.calls.legacy).toBe(0);
  },
);

test("deleting the Session during an append check cannot return queued or acquire ownership", async () => {
  const f = await fixture();
  const { sessionId } = f.scope;
  f.turn("prior", "active", false);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { server, desktop } = f.endpoints({
    ...f.adapter,
    async readHistory(command) {
      entered.resolve();
      await release.promise;
      return f.adapter.readHistory(command);
    },
  }, true, true, undefined, undefined, {
    hostId: f.adapter.hostId,
    workspace: (_target, _ctx, read) => read(f.main),
    descriptor: () => undefined,
    view: () => undefined,
  });
  server.setOwner(sessionId, 9);
  const method = "session-v2/sessions/control";
  const params = {
    ...f.address,
    action: { kind: "append", expectedRunId: "prior", inputId: "m", id: "draft", text: "hello" },
  };
  expect(await desktop("initialize", hello)).toHaveProperty("result");
  const pending = desktop(method, params);
  try {
    await entered.promise;
    server.setDeleting(sessionId, true);
    expect(await pending).toMatchObject({ error: { code: -32010 } });
  } finally {
    release.resolve();
  }
  server.setDeleting(sessionId, false);
  expect(await desktop("session-v2/sessions/open", f.address)).toHaveProperty("result");
  expect(f.calls.legacy).toBe(0);
});

test("the production Host drains a full ACK window and restores both watches on the same MessagePort", async () => {
  const { installDesktopSessions } = await import("../renderer/session-connection.js");
  const f = await fixture();
  f.turn("one", "first");
  const { server } = f.endpoints(f.adapter, true, true);
  const host = new DesktopHostClient();
  cleanup.push(() => host.disconnect("unavailable"));
  const owner = installDesktopSessions(
    host.sessionV3,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  cleanup.push(owner.dispose);
  let port!: MessagePort;
  connect(server, 10, [], (p) => (port = p));
  const frames: string[] = [];
  port.addEventListener("message", ({ data }) => {
    if (data.method) frames.push(data.method);
    if (data.result?.subscriptionId) frames.push("watch");
    if (data.result?.sessionVersion) frames.push("hello");
  });
  await host.attach(port, 1);
  await owner.ready();
  await owner.client.directory([f.scope.projectId]);
  const view = await owner.client.open(f.scope.sessionId);
  expect(frames.filter((m) => m === "watch")).toHaveLength(2);
  server.setOwner("other", 10);
  server.setStreamView("other", true);
  for (let i = 0; i < 4100; i++)
    server.notifySession("other", "agent/streamEvent", { sessionId: "other" });
  for (let i = 0; i < 300 && frames.filter((m) => m === "watch").length < 4; i++)
    await Bun.sleep(10);
  expect(frames.filter((m) => m === "agent/streamEvent").length).toBeLessThanOrEqual(4096);
  expect(frames.filter((m) => m === "host/streamResync")).toHaveLength(1);
  expect(frames.filter((m) => m === "watch")).toHaveLength(4);
  expect(frames.filter((m) => m === "hello")).toHaveLength(1);
  expect(owner.client.current).toBe(view);
});

test("restoring an archived SQLite session reuses its open identity without an extra full read or duplicate dispatch", async () => {
  const { installDesktopSessions } = await import("../renderer/session-connection.js");
  const f = await fixture();
  f.turn("first", "ready");
  let posts = 0;
  const { server } = f.endpoints(
    {
      ...f.adapter,
      inputReservation: (...args) => storage().db.request("session-v2/inputReservation", args),
      inputEvidence: async () => "confirmed",
    },
    true,
    true,
    async () => {
      posts++;
      return { ok: true, reason: "completed" };
    },
  );
  const host = new DesktopHostClient();
  cleanup.push(() => host.disconnect("unavailable"));
  const owner = installDesktopSessions(
    host.sessionV3,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  cleanup.push(owner.dispose);
  let port!: MessagePort;
  connect(server, 11, [], (p) => (port = p));
  // The Host also reads internally when establishing the live watch.
  // Count the actual requests from the desktop, not those internal checks.
  const requests: string[] = [];
  const post = port.postMessage.bind(port);
  port.postMessage = (message: { method: string }) => {
    requests.push(message.method);
    post(message);
  };
  await host.attach(port, 1);
  await owner.ready();
  const { client } = owner;
  const { sessionId, projectId } = f.scope;
  const dir = await client.directory([projectId], { includeArchived: true });
  const first = await client.open(sessionId);
  const archive = { ...f.address, archived: true, operationId: "archive" };
  await client.updateMeta(archive);
  expect(first.state.session?.archivedAt).toBeDefined();
  client.close(sessionId);
  await client.updateMeta({ ...f.address, archived: false, operationId: "restore" });
  expect(
    dir.rows(projectId).find((row) => row.sessionId === sessionId)?.archivedAt,
  ).toBeUndefined();
  const count = () => requests.filter((m) => m === "session-v2/sessions/open").length;
  const before = count();
  const fresh = await client.open(sessionId);
  expect(before).toBe(1);
  expect(count()).toBe(before);
  expect(requests.filter((m) => m === "session-v2/sessions/changes")).toHaveLength(1);
  await client.updateMeta(archive);
  expect(fresh.state.session?.archivedAt).toBeUndefined();
  const input = {
    ...f.scope,
    operationId: "write",
    inputId: "message",
    channel: "native" as const,
    input: { task: "next" },
  };
  const [a, b] = await Promise.all([client.submitInput(input), client.submitInput(input)]);
  expect(a.receipt).toMatchObject({ status: "accepted", turnId: "confirmed" });
  expect(b.receipt).toEqual(a.receipt);
  expect(posts).toBe(1);
});
test("desktop SDK and paired phone share one work queue across Host replacement", async () => {
  const { installDesktopSessions } = await import("../renderer/session-connection.js");
  const { SessionQueue } = await import("@cjhyy/code-shell-session-client");
  const f = await fixture();
  const { sessionId, projectId } = f.scope;
  const host = new DesktopHostClient();
  cleanup.push(() => host.disconnect("unavailable"));
  const owner = installDesktopSessions(host.sessionV3, Object.assign(new EventTarget(), { hidden: false }));
  cleanup.push(owner.dispose);
  const { client } = owner;
  const attach = async (generation: number) => {
    const endpoints = f.endpoints(f.adapter, true, true);
    let port!: MessagePort;
    connect(endpoints.server, 5, [], p => { port = p; });
    await host.attach(port, generation);
    await owner.ready();
    return (action: object, device = "a") =>
      endpoints.mobile("session-v2/sessions/queue", { ...f.address, action },
        { ...endpoints.phone(device), version: 3 });
  };
  const phone = await attach(1);
  await client.directory([projectId]);
  const q = new SessionQueue(client, sessionId, () => {});
  cleanup.push(() => q.close());
  await q.enqueue({ id: "d", inputId: "d", text: "desktop", payload: { local: "hidden" } });
  const generation = q.state!.generation;
  const reply = await phone({ kind: "enqueue", generation, item: { id: "p", inputId: "p", text: "phone" } });
  expect(reply).toMatchObject({ result: { items: [{ mine: false, text: "desktop" }, { mine: true, text: "phone" }] } });
  expect(JSON.stringify(reply)).not.toContain("hidden");
  // Earlier than the SDK's 5 second polling fallback: this needs a real directory notice.
  for (let i = 0; i < 120 && q.state?.items.length !== 2; i++) await Bun.sleep(20);
  expect(q.state!.items.map(i => i.id)).toEqual(["d", "p"]);
  await q.move("p", 0);
  await q.pause();
  host.disconnect("reconnecting");
  const next = await attach(1); // New Host and port, same document.
  await q.refresh();
  expect(q.state?.paused).toBe(true);
  expect(q.state?.items.map(i => i.id)).toEqual(["p", "d"]);
  expect(await q.claim("p", "send").catch(e => e)).toMatchObject({ code: -32022 });
  await q.resume();
  expect(await q.claim("p", "send").catch(e => e)).toMatchObject({ code: -32022 });
  const cancel = { kind: "cancel", id: "p", generation, expected: q.state!.version };
  expect(await next(cancel)).toHaveProperty("result");
  await q.refresh();
  expect(q.state?.items.map(i => i.id)).toEqual(["d"]);
  const settle = await q.claim("d", "send");
  await settle("delivered");
  expect(await next({ kind: "read" })).toMatchObject({ result: { items: [] } });
  await q.enqueue({ id: "left", inputId: "left", text: "reload" });
  await attach(2);
  expect(q.state).toBeUndefined(); // No old projection or token crosses an access change.
  await expect(q.cancel("left")).rejects.toBeDefined();
  const reopened = new SessionQueue(client, sessionId, () => {});
  cleanup.push(() => reopened.close());
  await reopened.refresh();
  expect(reopened.state?.items.map(i => i.id)).toEqual(["left"]);
  expect(f.calls.legacy).toBe(0);
});
test.each(["reload", "host-restart"])(
  "a pending offer outlives %s but its token cannot be reused", async mode => {
    const { installDesktopSessions } = await import("../renderer/session-connection.js");
    const { SessionQueue } = await import("@cjhyy/code-shell-session-client");
    const f = await fixture();
    const { sessionId } = f.scope;
    const server = f.endpoints(f.adapter, true, true).server;
    const attach = async (target: typeof server) => {
      const host = new DesktopHostClient();
      cleanup.push(() => host.disconnect("unavailable"));
      const owner = installDesktopSessions(host.sessionV3, Object.assign(new EventTarget(), { hidden: false }));
      cleanup.push(owner.dispose);
      let port!: MessagePort;
      connect(target, 5, [], p => { port = p; });
      await host.attach(port, 1);
      await owner.ready();
      const queue = new SessionQueue(owner.client, sessionId, () => {});
      cleanup.push(() => queue.close());
      await queue.refresh();
      return { queue, host, owner };
    };
    const before = await attach(server);
    await before.queue.enqueue({ id: "pending", inputId: "original-key", text: "never replay" });
    const finish = await before.queue.claim("pending", "offer");
    expect(before.queue.state?.items[0]?.retryable).toBeUndefined();
    // historyPorts binds generation 1 for every fixture document. Model
    // Main revoking the old document before reusing that fixture identity.
    if (mode === "reload") server.revoke({
      webContentsId: 5, frameGeneration: 1, frameToken: "fixture", windowKind: "workbench",
    });
    before.host.disconnect("unavailable");
    before.owner.dispose();
    const after = await attach(mode === "reload" ? server : f.endpoints(f.adapter, true, true).server);
    expect(after.queue.state?.items[0]).toMatchObject({
      id: "pending", inputId: "original-key", status: "unconfirmed", removable: true, retryable: true,
    });
    await expect(finish("queued")).rejects.toBeDefined();
    await after.queue.retry("pending");
    expect(after.queue.state?.items[0]).toMatchObject({ inputId: "original-key", status: "queued" });
    const settle = await after.queue.claim("pending", "offer");
    await settle("withdrawn");
    expect(after.queue.state?.items).toEqual([]);
    expect(f.calls.legacy).toBe(0);
  },
);
