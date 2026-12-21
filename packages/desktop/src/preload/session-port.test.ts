import { expect, test } from "bun:test";
import { DesktopHostClient } from "./desktop-host-client.js";
import { historyPorts } from "../main/desktop-host/session-history-ports.fixture.js";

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
      return { ok: true, reason: "completed", private: "hidden" };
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
    expect(result.execution).toEqual({ ok: true, reason: "completed" });
    expect(result.receipt).toEqual({ ...key, status: "accepted", turnId: "accepted-turn" });
    expect(await b.submitInput(value)).toEqual({ receipt: result.receipt });
  }
  expect(dispatched).toEqual(["native", "external"]);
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
