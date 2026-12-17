import assert from "node:assert/strict";
import { afterEach, expect, test } from "bun:test";
import { DesktopHostClient, routeLocalProviders } from "./desktop-host-client";
import { memorySessionInputAttempts } from "./session-input-attempts";
import { createWorkbenchRooms } from "./workbench-rooms.js";
import type { DesktopHostStatus } from "./types";
import { DesktopHostErrors, type RpcRequest } from "../shared/desktop-host-protocol";
import type { SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";

const capabilities = {
  protocolVersion: "2.0",
  host: { kind: "electron", version: "0.12.0" },
  methods: ["links/listLocalProviders"],
};

function upgradeInputClient(attempts: ReturnType<typeof memorySessionInputAttempts>) {
  const client = new DesktopHostClient(undefined, undefined, attempts);
  cleanups.push(() => client.disconnect("unavailable"));
  const scope = {
    hostId: "upgrade-host",
    projectId: "original-project",
    sessionId: "upgrade-session",
  };
  client.initializeSessionV2 = async () => ({
    hostId: scope.hostId,
    sessionVersion: 2,
    capabilities: { methods: [], maxPageFrames: 64, inputReceipts: true },
  });
  client.sessionV2.resolveSession = async () => ({ kind: "v2", projectId: scope.projectId });
  return {
    client,
    key: (id: string) => ({ ...scope, inputId: id, operationId: id }),
    slot: (id: string) => JSON.stringify([scope.sessionId, id]),
    send: (id: string, projectId = scope.projectId) =>
      client.submitWorkInput(
        "native",
        { sessionId: scope.sessionId, clientMessageId: id, projectId, task: "Original body" },
        () => Promise.reject(new Error("Unexpected legacy submission")),
      ),
  };
}

test("a legacy digest can be superseded only by a scoped terminal Host receipt", async () => {
  const pending = new Map();
  const { client, key, slot, send } = upgradeInputClient(memorySessionInputAttempts(pending));
  const old = { key: key("old"), digest: "a".repeat(64) };
  pending.set(slot("old"), old);
  client.sessionV2.resolveSession = async () => {
    throw new Error("Unexpected fresh session resolution for recorded input");
  };
  const attempts: Array<{ inputDigest?: string }> = [];
  const get = async ({ inputDigest, ...request }) => {
    expect(request).toEqual(old.key);
    expect(inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(inputDigest).not.toBe(old.digest);
    attempts.push({ inputDigest });
    return request;
  };
  client.sessionV2.submitInput = async () => {
    throw new Error("Unexpected resubmission");
  };
  for (const status of ["missing", "unknown"] as const) {
    client.sessionV2.getInputReceipt = async (params) => ({ ...(await get(params)), status });
    await expect(send("old")).rejects.toThrow();
    expect(pending.get(slot("old"))).toEqual(old);
  }
  for (const code of [-32022, -32010, -32011]) {
    client.sessionV2.getInputReceipt = async (params) => {
      await get(params);
      throw Object.assign(new Error("Read failed"), { code });
    };
    await expect(send("old")).rejects.toMatchObject({ code });
    expect(pending.get(slot("old"))).toEqual(old);
  }
  await expect(send("old", "wrong-project")).rejects.toMatchObject({ code: -32010 });
  for (const field of ["projectId", "sessionId", "operationId", "inputId"] as const) {
    const unrelated = { ...old, key: { ...old.key, [field]: "unrelated" } };
    pending.set(slot("old"), unrelated);
    await expect(send("old")).rejects.toMatchObject({ code: -32010 });
    expect(pending.get(slot("old"))).toEqual(unrelated);
  }
  const oldHost = { ...old, key: { ...old.key, hostId: "old-host" } };
  pending.set(slot("old"), oldHost);
  client.sessionV2.getInputReceipt = async ({ inputDigest: _digest, ...request }) => {
    expect(request).toEqual(oldHost.key);
    throw Object.assign(new Error("Host changed"), { code: -32010 });
  };
  await expect(send("old")).rejects.toMatchObject({ code: -32010 });
  expect(pending.get(slot("old"))).toEqual(oldHost);
  pending.set(slot("old"), old);
  expect(attempts).toHaveLength(5);

  const accepted = { ...old.key, status: "accepted" as const, turnId: "existing-turn" };
  client.sessionV2.getInputReceipt = async (params) => {
    await get(params);
    return accepted;
  };
  await expect(send("old")).resolves.toMatchObject({ receipt: accepted });
  expect(pending.has(slot("old"))).toBe(false);

  pending.set(slot("old"), old);
  const rejected = { ...old.key, status: "rejected" as const, message: "Host rejected the input" };
  client.sessionV2.getInputReceipt = async (params) => {
    await get(params);
    return rejected;
  };
  await expect(send("old")).resolves.toMatchObject({ reason: "input_rejected", receipt: rejected });
  expect(pending.has(slot("old"))).toBe(false);
  expect(new Set(attempts.map(({ inputDigest }) => inputDigest)).size).toBe(1);
  expect(attempts).toHaveLength(7);
});

test("legacy protection survives capacity pressure and a late confirmed reader", async () => {
  const pending = new Map();
  const attempts = memorySessionInputAttempts(pending);
  const { client, key, slot, send } = upgradeInputClient(attempts);
  const other = upgradeInputClient(attempts);
  const digest = "a".repeat(64);
  for (let index = 0; index < 128; index++) {
    const id = `legacy-${index}`;
    pending.set(slot(id), { key: key(id), digest });
  }
  const legacy = [...pending];
  const writes: string[] = [];
  client.sessionV2.getInputReceipt = async ({ inputDigest: _digest, ...key }) => ({
    ...key,
    status: "missing",
  });
  client.sessionV2.submitInput = async ({ inputId }) => {
    writes.push(inputId);
    return { receipt: { ...key(inputId), status: "unknown" } };
  };
  await expect(send("legacy-1")).rejects.toThrow();
  expect(writes).toEqual([]);
  await expect(send("first-modern")).rejects.toThrow("awaiting confirmation");
  expect(writes).toEqual(["first-modern"]);
  for (let index = 1; index < 128; index++) {
    const id = `modern-${index}`;
    expect(await attempts.claim(slot(id), { key: key(id), digest })).toMatchObject({
      status: "claimed",
    });
  }
  await expect(send("modern-overflow")).rejects.toThrow("Too many");
  expect(writes).toEqual(["first-modern"]);
  expect([...pending].slice(0, 128)).toEqual(legacy);
  expect(pending.size).toBe(256);

  const query = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const accepted = { ...key("legacy-0"), status: "accepted" as const, turnId: "old-turn" };
  other.client.sessionV2.getInputReceipt = async () => {
    query.resolve();
    await resume.promise;
    return accepted;
  };
  const late = other.send("legacy-0");
  await Promise.race([query.promise, late]);
  client.sessionV2.getInputReceipt = async () => accepted;
  await expect(send("legacy-0")).resolves.toMatchObject({ receipt: accepted });
  const replacement = { key: key("legacy-0"), digest: "b".repeat(64) };
  pending.set(slot("legacy-0"), replacement);
  resume.resolve();
  await expect(late).resolves.toMatchObject({ receipt: accepted });
  expect(pending.get(slot("legacy-0"))).toEqual(replacement);
  expect(writes).toEqual(["first-modern"]);
});

test("Desktop input recovery uses the original receipt after a lost reply and preload restart", async () => {
  const attempts = memorySessionInputAttempts();
  const frames: string[] = [];
  const hostId = "fixture-host";
  let lookup: "missing" | "unknown" | "failed" | "accepted" = "missing";
  const setup = () => {
    const client = new DesktopHostClient(undefined, undefined, attempts);
    cleanups.push(() => client.disconnect("unavailable"));
    client.initializeSessionV2 = async () => ({
      hostId,
      sessionVersion: 2,
      capabilities: { methods: [], maxPageFrames: 64, inputReceipts: true },
    });
    client.sessionV2.resolveSession = async () => ({ kind: "v2", projectId: "project" });
    client.sessionV2.getInputReceipt = async ({ inputDigest, ...key }) => {
      expect(inputDigest).toMatch(/^[a-f0-9]{64}$/);
      frames.push(`get ${key.projectId}/${key.sessionId}/${key.inputId}`);
      if (lookup === "failed") throw new Error("receipt unavailable");
      const receipt: SessionInputReceipt =
        lookup === "accepted"
          ? { ...key, status: lookup, turnId: "turn" }
          : { ...key, status: lookup };
      return receipt;
    };
    client.sessionV2.submitInput = async (input) => {
      frames.push(`submit ${input.projectId}/${input.sessionId}/${input.inputId}`);
      lookup = "failed";
      throw new Error("reply lost");
    };
    return client;
  };
  const opts = { sessionId: "session", clientMessageId: "input", task: "sample" };
  const send = (client: DesktopHostClient, params = opts) =>
    client.submitWorkInput("native", params, async () => {
      throw new Error("legacy submission");
    });
  const first = setup();
  await expect(send(first)).rejects.toThrow("reply lost");
  lookup = "unknown";
  await expect(send(first)).rejects.toThrow("awaiting confirmation");
  first.disconnect("reconnecting");

  const reopened = setup();
  reopened.sessionV2.resolveSession = async () => ({ kind: "legacy" });
  lookup = "failed";
  await expect(send(reopened)).rejects.toThrow("receipt unavailable");
  lookup = "missing";
  await expect(send(reopened)).rejects.toThrow("awaiting confirmation");
  await expect(send(reopened, { ...opts, task: "different" })).rejects.toMatchObject({
    code: -32022,
  });
  lookup = "accepted";
  await expect(send(reopened)).resolves.toMatchObject({
    reason: "replay_incomplete",
    receipt: { inputId: "input", operationId: "input", turnId: "turn" },
  });
  expect(frames).toEqual([
    "get project/session/input",
    "submit project/session/input",
    "get project/session/input",
    "get project/session/input",
    "get project/session/input",
    "get project/session/input",
    "get project/session/input",
  ]);
});

test("Desktop input recovery retires only settled or provably unsent attempts", async () => {
  const attempts = memorySessionInputAttempts();
  const client = new DesktopHostClient(undefined, undefined, attempts);
  cleanups.push(() => client.disconnect("unavailable"));
  const scope = { hostId: "fixture-host", projectId: "project", sessionId: "session" };
  client.initializeSessionV2 = async () => ({
    hostId: scope.hostId,
    sessionVersion: 2,
    capabilities: { methods: [], maxPageFrames: 64, inputReceipts: true },
  });
  client.sessionV2.resolveSession = async () => ({ kind: "v2", projectId: scope.projectId });
  const key = (id: string) => ({ ...scope, operationId: id, inputId: id });
  const slot = (id: string) => JSON.stringify([scope.sessionId, id]);
  const send = (id: string, task = "sample") =>
    client.submitWorkInput(
      "native",
      { sessionId: scope.sessionId, clientMessageId: id, task },
      () => Promise.reject(new Error("Unexpected legacy submission")),
    );
  const frames: string[] = [];
  const conflict = Object.assign(new Error("Conflict"), { code: -32022 });
  const invalid = Object.assign(new Error("Invalid input"), { code: -32602 });
  let conflicting = true;
  let preflightLost = true;
  let uncertain = false;
  client.sessionV2.getInputReceipt = async ({ inputDigest, ...input }) => {
    expect(inputDigest).toMatch(/^[a-f0-9]{64}$/);
    frames.push(`get ${input.inputId}`);
    if (input.inputId === "accepted") {
      if (conflicting) throw conflict;
      return { ...input, status: "accepted", turnId: "turn" };
    }
    if (input.inputId === "preflight" && preflightLost) throw new Error("Read connection lost");
    if (input.inputId === "uncertain" && uncertain) return { ...input, status: "unknown" };
    return { ...input, status: "missing" };
  };
  client.sessionV2.submitInput = async ({ inputId }) => {
    frames.push(`submit ${inputId}`);
    if (inputId === "invalid") throw invalid;
    if (inputId === "uncertain") {
      uncertain = true;
      throw invalid;
    }
    return { receipt: { ...key(inputId), status: "rejected", message: "Rejected by Host" } };
  };

  await expect(send("accepted", "wrong")).rejects.toMatchObject({ code: -32022 });
  expect(await attempts.get(slot("accepted"))).toBeUndefined();
  conflicting = false;
  await expect(send("accepted")).resolves.toMatchObject({ receipt: { turnId: "turn" } });
  await expect(send("preflight")).rejects.toThrow("Read connection lost");
  expect(await attempts.get(slot("preflight"))).toBeUndefined();
  preflightLost = false;
  await expect(send("preflight")).rejects.toThrow("Rejected by Host");
  expect(await attempts.get(slot("preflight"))).toBeUndefined();
  await expect(send("invalid")).rejects.toMatchObject({ code: -32602 });
  expect(await attempts.get(slot("invalid"))).toBeUndefined();
  await expect(send("uncertain")).rejects.toMatchObject({ code: -32602 });
  const pending = await attempts.get(slot("uncertain"));
  expect(pending?.key).toEqual(key("uncertain"));
  await expect(send("uncertain")).rejects.toThrow("awaiting confirmation");
  expect(await attempts.get(slot("uncertain"))).toEqual(pending);
  expect(frames).toEqual([
    "get accepted",
    "get accepted",
    "get preflight",
    "get preflight",
    "submit preflight",
    "get invalid",
    "submit invalid",
    "get invalid",
    "get uncertain",
    "submit uncertain",
    "get uncertain",
    "get uncertain",
  ]);
});

test("a retiring reader cannot remove a newer claim for the same input", async () => {
  const attempts = memorySessionInputAttempts();
  const intent = {
    key: {
      hostId: "fixture-host",
      projectId: "project",
      sessionId: "session",
      operationId: "input",
      inputId: "input",
    },
    digest: "a".repeat(64),
  };
  const slot = JSON.stringify(["session", "input"]);
  const first = await attempts.claim(slot, intent);
  assert(first.status === "claimed");
  const reader = await attempts.claim(slot, intent);
  assert(reader.status === "existing");
  await attempts.forget(slot, first.attempt);
  const replacement = await attempts.claim(slot, intent);
  assert(replacement.status === "claimed");
  await attempts.forget(slot, reader.attempt);
  expect(await attempts.get(slot)).toEqual(replacement.attempt);
});

test("offline native input is unsent and external errors stay unchanged", async () => {
  const { client } = clientWithStatus();
  client.disconnect("reconnecting");
  const send = (channel: "native" | "external") =>
    client.submitWorkInput(
      channel,
      { sessionId: "session", clientMessageId: "input", task: "sample" },
      () => Promise.reject(new Error("Unexpected legacy submission")),
    );
  await expect(send("native")).rejects.toThrow(/^agent\/run was not sent:/);
  await expect(send("external")).rejects.toThrow(/^Session Host is disconnected$/);
});

test("ordinary Host errors with connection-like text retain their original meaning", async () => {
  const { client, send } = upgradeInputClient(memorySessionInputAttempts());
  const rejection = new Error("Session Host connection changed");
  client.sessionV2.resolveSession = async () => {
    throw rejection;
  };
  await expect(send("input")).rejects.toBe(rejection);
});

for (const lostAt of [
  "session-v2/resolve",
  "session-v2/sessions/getInputReceipt",
  "session-v2/sessions/submitInput",
]) {
  test(`native input delivery when the port closes during ${lostAt}`, async () => {
    const attempts = memorySessionInputAttempts();
    const client = new DesktopHostClient(1_000, undefined, attempts);
    cleanups.push(() => client.disconnect("unavailable"));
    const host = await attach(client);
    const key = {
      hostId: "fixture",
      projectId: "project",
      sessionId: "session",
      inputId: "input",
      operationId: "input",
    };
    const slot = JSON.stringify([key.sessionId, key.inputId]);
    const send = () =>
      client.submitWorkInput(
        "native",
        { sessionId: key.sessionId, clientMessageId: key.inputId, task: "sample" },
        () => Promise.reject(new Error("Unexpected legacy submission")),
      );
    const replies: Record<string, unknown> = {
      initialize: {
        hostId: key.hostId,
        sessionVersion: 2,
        capabilities: { methods: [], maxPageFrames: 64, inputReceipts: true },
      },
      "session-v2/resolve": { kind: "v2", projectId: key.projectId },
      "session-v2/sessions/getInputReceipt": { ...key, status: "missing" },
    };
    const posted = lostAt === "session-v2/sessions/submitInput";
    const unknown = /^agent\/run delivery is unknown/;
    const first = nextRequest(host);
    const result = send().catch((error: Error) => error);
    let request = await first;
    for (const [method, reply] of Object.entries(replies)) {
      if (method === lostAt) break;
      expect(request.method).toBe(method);
      const next = nextRequest(host);
      host.postMessage({ jsonrpc: "2.0", id: request.id, result: reply });
      request = await next;
    }
    expect(request.method).toBe(lostAt);
    client.disconnect("reconnecting");
    const failure = await result;
    assert(failure instanceof Error);
    expect(failure.message).toMatch(posted ? unknown : /^agent\/run was not sent:/);
    const attempt = await attempts.get(slot);
    if (posted) {
      expect(attempt?.key).toEqual(key);
      // A second attempt with the same ID can only read the outstanding receipt.
      await expect(send()).rejects.toThrow(unknown);
      expect(await attempts.get(slot)).toEqual(attempt);
    } else {
      expect(attempt).toBeUndefined();
    }
  });
}

test("a local MessagePort post failure releases the input claim before a manual retry", async () => {
  const attempts = memorySessionInputAttempts();
  const client = new DesktopHostClient(500, undefined, attempts);
  const { port1, port2 } = new MessageChannel();
  cleanups.push(() => client.disconnect("unavailable"), () => port2.close());
  const key = {
    hostId: "fixture",
    projectId: "project",
    sessionId: "session",
    inputId: "input",
    operationId: "input",
  };
  const replies = {
    "session-v2/resolve": { kind: "v2", projectId: key.projectId },
    "session-v2/sessions/getInputReceipt": { ...key, status: "missing" },
    "session-v2/sessions/submitInput": { receipt: { ...key, status: "accepted", turnId: "turn" } },
  };
  const frames: string[] = [];
  const reply = async (method: string, result: unknown) => {
    const request = await nextRequest(port2);
    expect(request.method).toBe(method);
    frames.push(method);
    port2.postMessage({ jsonrpc: "2.0", id: request.id, result });
  };
  const hello = reply("initialize", capabilities);
  await Promise.all([hello, client.attach(port1)]);
  const post = port1.postMessage;
  let failPost = true;
  port1.postMessage = (request: RpcRequest) => {
    if (failPost && request.method === "session-v2/sessions/submitInput") {
      throw new DOMException("Could not clone input", "DataCloneError");
    }
    post.call(port1, request, []);
  };
  const send = () =>
    client.submitWorkInput(
      "native",
      { sessionId: key.sessionId, clientMessageId: key.inputId, task: "sample" },
      () => Promise.reject(new Error("Unexpected legacy submission")),
    );
  const failed = send().catch((error: unknown) => error);
  await reply("initialize", {
    hostId: key.hostId,
    sessionVersion: 2,
    capabilities: { methods: [], maxPageFrames: 64, inputReceipts: true },
  });
  await reply("session-v2/resolve", replies["session-v2/resolve"]);
  await reply("session-v2/sessions/getInputReceipt", replies["session-v2/sessions/getInputReceipt"]);
  expect(await failed).toMatchObject({ message: "Session input could not be posted to the Host" });
  expect(await attempts.get(JSON.stringify([key.sessionId, key.inputId]))).toBeUndefined();
  failPost = false;
  const retried = send();
  await reply("session-v2/resolve", replies["session-v2/resolve"]);
  await reply("session-v2/sessions/getInputReceipt", replies["session-v2/sessions/getInputReceipt"]);
  await reply("session-v2/sessions/submitInput", replies["session-v2/sessions/submitInput"]);
  expect(await retried).toMatchObject({ receipt: { status: "accepted", turnId: "turn" } });
  expect(frames.filter((method) => method.startsWith("session-v2/sessions/"))).toEqual([
    "session-v2/sessions/getInputReceipt",
    "session-v2/sessions/getInputReceipt",
    "session-v2/sessions/submitInput",
  ]);
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function clientWithStatus(timeoutMs?: number, logQueue?: (data: Record<string, unknown>) => void) {
  const client = new DesktopHostClient(timeoutMs, logQueue);
  const statuses: DesktopHostStatus[] = [];
  const unsubscribe = client.subscribe((status) => statuses.push(status));
  cleanups.push(unsubscribe, () => client.disconnect("unavailable"));
  return { client, statuses };
}

function nextRequest(port: MessagePort): Promise<RpcRequest> {
  return new Promise((resolve) => {
    port.addEventListener("message", ({ data }: MessageEvent<RpcRequest>) => resolve(data), {
      once: true,
    });
    port.start();
  });
}

async function attach(client: DesktopHostClient, result: unknown = capabilities) {
  const { port1, port2 } = new MessageChannel();
  cleanups.push(() => port2.close());
  const request = nextRequest(port2);
  const attached = client.attach(port1);
  const hello = await request;
  expect(hello).toEqual({
    id: expect.any(Number),
    jsonrpc: "2.0",
    method: "initialize",
    params: { protocolVersions: ["2.0"], streamAck: true },
  });
  port2.postMessage({ jsonrpc: "2.0", id: hello.id, result });
  await attached;
  return port2;
}

test("the first read waits for initialize and sends only the provider method", async () => {
  const { client, statuses } = clientWithStatus();
  const providers = client.listLocalProviders();
  const host = await attach(client);
  const request = await nextRequest(host);
  expect(request).toEqual({
    jsonrpc: "2.0",
    id: expect.any(Number),
    method: "links/listLocalProviders",
  });
  host.postMessage({ jsonrpc: "2.0", id: request.id, result: [{ id: "fixture" }] });
  expect(await providers).toEqual([{ id: "fixture" }]);
  expect(statuses).toEqual(["connecting", "ready"]);
});

test("losing a port rejects outstanding calls and does not replay them on the new port", async () => {
  const { client, statuses } = clientWithStatus();
  const oldHost = await attach(client);
  const oldRequest = nextRequest(oldHost);
  const before = client.listLocalProviders().catch((error: Error) => error);
  const sent = await oldRequest;
  client.disconnect("reconnecting");
  expect(await before).toMatchObject({ code: DesktopHostErrors.reconnecting });
  await expect(client.listLocalProviders()).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
  oldHost.postMessage({ jsonrpc: "2.0", id: sent.id, result: [{ id: "stale" }] });
  const newHost = await attach(client);
  const newRequest = nextRequest(newHost);
  const after = client.listLocalProviders();
  const { id } = await newRequest;
  expect(id).not.toBe(sent.id);
  newHost.postMessage({ jsonrpc: "2.0", id, result: [{ id: "new" }] });
  expect(await after).toEqual([{ id: "new" }]);
  expect(statuses).toEqual(["connecting", "ready", "reconnecting", "ready"]);
});

test("incompatible capabilities disable the route until a new port initializes", async () => {
  const { client, statuses } = clientWithStatus();
  const early = client.listLocalProviders().catch((error: Error) => error);
  await attach(client, { ...capabilities, methods: [] });
  expect(await early).toMatchObject({ code: DesktopHostErrors.reconnecting });
  await expect(client.listLocalProviders()).rejects.toThrow("unavailable");
  await attach(client);
  expect(statuses).toEqual(["connecting", "unavailable", "reconnecting", "ready"]);
});

test("a missing port and an unresponsive host both have deadlines", async () => {
  const { client, statuses } = clientWithStatus(80);
  await expect(client.listLocalProviders()).rejects.toThrow("unavailable");
  await attach(client);
  await expect(client.listLocalProviders()).rejects.toThrow("timed out");
  expect(statuses).toEqual(["connecting", "unavailable", "reconnecting", "ready"]);
});

test("auxiliary windows and a rolled-back domain use the original IPC handler", async () => {
  const { client } = clientWithStatus();
  const ipc = async () => [];
  expect(routeLocalProviders(undefined, ipc)).toBe(ipc);
  expect(routeLocalProviders(client, ipc, "ipc")).toBe(ipc);
  client.disconnect("reconnecting");
  await expect(routeLocalProviders(client, ipc, "host")()).rejects.toThrow("reconnecting");
});

test("linked Room takeover requires a workbench Host and distinguishes lost delivery", async () => {
  const { client } = clientWithStatus();
  const result = { roomId: "room_fixture", status: "running", mode: "default", cwd: "/registered" };
  const { ccRoom } = createWorkbenchRooms(client);
  const args = ["room_fixture", "thread", "/registered", "codex"] as const;
  await expect(createWorkbenchRooms().ccRoom.takeOverLinkedSession(...args)).rejects.toThrow("was not sent");
  await attach(client);
  await expect(ccRoom.takeOverLinkedSession(...args)).rejects.toThrow("was not sent");

  const method = "rooms/takeOverLinkedSession";
  const port = await attach(client, { ...capabilities, methods: [...capabilities.methods, method] });
  const message = nextRequest(port);
  const takingOver = ccRoom.takeOverLinkedSession(...args);
  const request = await message;
  expect(request).toMatchObject({
    method,
    params: { roomId: args[0], sessionId: args[1], cwd: args[2], kind: args[3] },
  });
  port.postMessage({ jsonrpc: "2.0", id: request.id, result });
  expect(await takingOver).toEqual(result);

  const accepted = nextRequest(port);
  const interrupted = ccRoom.takeOverLinkedSession(...args).catch((error: Error) => error);
  await accepted;
  client.disconnect("reconnecting");
  expect(await interrupted).toMatchObject({ message: expect.stringContaining("delivery is unknown") });
  await expect(ccRoom.takeOverLinkedSession(...args)).rejects.toThrow("was not sent");
});

test("a Room subscription restores only a confirmed observation on the same document", async () => {
  const { client } = clientWithStatus();
  const routes = {
    ...capabilities,
    methods: [
      ...capabilities.methods,
      "rooms/openLinkedSession",
      "rooms/subscribeTranscript",
      "rooms/unsubscribeTranscript",
    ],
  };
  const rooms = createWorkbenchRooms(client);
  const failures: unknown[] = [];
  const resumed: string[] = [];
  rooms.onTranscriptRecovery((event) => failures.push(event));
  rooms.onTranscriptResumed((id) => resumed.push(id));
  rooms.setDocumentGeneration(1);
  const original = await attach(client, routes);
  const roomId = "room_fixture";
  const cwd = "/registered";
  const source = { jobId: "delegation", sourceSessionId: "owner-session" };
  const open = rooms.ccRoom.openLinkedSession("thread", cwd, "codex", source);
  const openRequest = await nextRequest(original);
  expect(openRequest.method).toBe("rooms/openLinkedSession");
  original.postMessage({
    jsonrpc: "2.0", id: openRequest.id,
    result: { roomId, status: "observing", mode: "default", cwd },
  });
  await open;
  const follow = rooms.ccRoom.subscribeTranscript(roomId, cwd, "thread", "codex", 50);
  const followRequest = await nextRequest(original);
  expect(followRequest.method).toBe("rooms/subscribeTranscript");
  const snapshot = { active: true, messages: [], hasMore: false, totalCount: 0, roomCursor: 0 };
  original.postMessage({ jsonrpc: "2.0", id: followRequest.id, result: snapshot });
  expect(await follow).toEqual(snapshot);

  const pending = rooms.ccRoom.subscribeTranscript("room_pending", cwd, "other", "codex", 50)
    .catch((error: unknown) => error);
  await nextRequest(original);
  client.disconnect("reconnecting");
  expect(await pending).toMatchObject({ message: expect.stringContaining("delivery is unknown") });

  const replacement = await attach(client, routes);
  const restored = await nextRequest(replacement);
  expect(restored).toMatchObject({
    method: "rooms/subscribeTranscript",
    params: { roomId, cwd, sessionId: "thread", kind: "codex", limit: 50, recoverySource: source },
  });
  replacement.postMessage({ jsonrpc: "2.0", id: restored.id, result: snapshot });
  const providers = client.listLocalProviders();
  const next = await nextRequest(replacement);
  expect(next.method).toBe("links/listLocalProviders");
  replacement.postMessage({ jsonrpc: "2.0", id: next.id, result: [] });
  await providers;

  rooms.setDocumentGeneration(2);
  const newDocument = await attach(client, routes);
  const list = client.listLocalProviders();
  const request = await nextRequest(newDocument);
  expect(request.method).toBe("links/listLocalProviders");
  newDocument.postMessage({ jsonrpc: "2.0", id: request.id, result: [] });
  await list;
  expect(resumed).toEqual([roomId]);
  expect(failures).toEqual([]);
});

test("a new binding supersedes in-flight replies from the previous port", async () => {
  const { client } = clientWithStatus();
  const oldPort = await attach(client);
  const first = nextRequest(oldPort);
  const dropped = client.listLocalProviders().catch((error: Error) => error);
  await first;
  const current = await attach(client);
  expect(await dropped).toMatchObject({ code: DesktopHostErrors.revoked });
  const firstRequest = nextRequest(current);
  const a = client.listLocalProviders();
  const one = await firstRequest;
  const secondRequest = nextRequest(current);
  const b = client.listLocalProviders().catch((error: Error) => error);
  const two = await secondRequest;
  current.postMessage({
    jsonrpc: "2.0",
    id: two.id,
    error: { code: -32603, message: "Catalog unavailable" },
  });
  current.postMessage({ jsonrpc: "2.0", id: one.id, result: [{ id: "current" }] });
  expect(await b).toMatchObject({ code: -32603 });
  expect(await a).toEqual([{ id: "current" }]);
});

test("disk pages use the private port and read IPC only on unavailable transport", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "sessions/listDisk"],
  });
  const options = { limit: 3, parentSessionId: "parent" };
  const fallbackCalls: unknown[] = [];
  const fallback = async (opts: unknown) => {
    fallbackCalls.push(opts);
    return { sessions: [], nextCursor: "ipc" };
  };
  const sent = nextRequest(host);
  const read = client.listDiskSessions(options, fallback);
  const request = await sent;
  expect(request).toMatchObject({ method: "sessions/listDisk", params: options });
  host.postMessage({
    jsonrpc: "2.0",
    id: request.id,
    result: { sessions: [], nextCursor: "host" },
  });
  expect((await read).nextCursor).toBe("host");

  const pending = nextRequest(host);
  const revoked = client.listDiskSessions(options, fallback).catch((error: Error) => error);
  const { id } = await pending;
  host.postMessage({
    jsonrpc: "2.0",
    id,
    error: { code: DesktopHostErrors.revoked, message: "Revoked" },
  });
  expect(await revoked).toMatchObject({ code: DesktopHostErrors.revoked });
  expect(fallbackCalls).toEqual([]);

  const inflight = nextRequest(host);
  const fallbackRead = client.listDiskSessions(options, fallback);
  await inflight;
  client.disconnect("reconnecting");
  expect((await fallbackRead).nextCursor).toBe("ipc");
  expect(fallbackCalls).toEqual([options]);
});

test("task reads negotiate each capability and preserve the Host's authoritative errors", async () => {
  const { client } = clientWithStatus();
  const fromIpc: string[] = [];
  const listIpc = async () => {
    fromIpc.push("list");
    return { version: 1, records: [], errors: [] };
  };
  const getIpc = async () => {
    fromIpc.push("get");
    return null;
  };
  await client.listTasks(undefined, listIpc);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "tasks/list"],
  });
  await client.getTask("session:one", getIpc);
  for (const code of [DesktopHostErrors.revoked, -32602, -32601]) {
    const sent = nextRequest(host);
    const result = client.listTasks({ visibility: "hidden" }, listIpc).catch((error) => error);
    const request = await sent;
    expect(request).toMatchObject({ method: "tasks/list", params: { visibility: "hidden" } });
    host.postMessage({
      jsonrpc: "2.0",
      id: request.id,
      error: { code, message: "Task read rejected" },
    });
    expect(await result).toMatchObject({ code });
  }
  const upgraded = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "tasks/get", "tasks/list"],
  });
  const sent = nextRequest(upgraded);
  const pending = client.getTask("session:one", getIpc);
  expect(await sent).toMatchObject({ method: "tasks/get", params: { taskKey: "session:one" } });
  client.disconnect("reconnecting");
  expect(await pending).toBeNull();
  expect(fromIpc).toEqual(["list", "get", "get"]);
});

test("a negotiated stream arrives on the port while its subscription snapshot is outstanding", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/subscribe"],
  });
  const events: unknown[] = [];
  const off = client.onStreamEvent((env) => events.push(env));
  const next = nextRequest(host);
  const read = client.subscribeSession("s", 2, async () => {
    throw new Error("unexpected IPC");
  });
  const req = await next;
  expect(req).toMatchObject({ method: "agent/subscribe", params: { sessionId: "s", sinceSeq: 2 } });
  const live = {
    sessionId: "s",
    epoch: "stream-1",
    seq: 3,
    event: { type: "text_delta", text: "live" },
  };
  host.postMessage({ jsonrpc: "2.0", method: "agent/streamEvent", params: live });
  host.postMessage({
    jsonrpc: "2.0",
    id: req.id,
    result: {
      epoch: "stream-1",
      nextSeq: 4,
      events: [{ seq: 3, event: live.event }],
      outputCursor: "opaque-journal-cursor",
    },
  });
  expect((await read).outputCursor).toBe("opaque-journal-cursor");
  expect(events).toEqual([live]);
  off();
  const barrier = nextRequest(host);
  const done = client.subscribeSession("s", 3, async () => {
    throw new Error("unexpected IPC");
  });
  const empty = await barrier;
  host.postMessage({ jsonrpc: "2.0", method: "agent/streamEvent", params: live });
  host.postMessage({ jsonrpc: "2.0", id: empty.id, result: { nextSeq: 4, events: [] } });
  await done;
  expect(events).toEqual([live]);
});

test("approval resume uses its own epoch and version and retains only external approvals from Main", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/pendingApprovals"],
  });
  const native = { requestId: "native", sessionId: "s", request: { toolName: "write" } };
  const external = { ...native, source: "external-runtime" as const, requestId: "external" };
  const legacy = async () => [external, { ...native, requestId: "stale-main-native" }] as any[];
  const respond = async (expectedParams: unknown, result: unknown) => {
    const next = nextRequest(host);
    const read = client.pendingApprovals(legacy);
    const req = await next;
    expect(req).toMatchObject({ method: "agent/pendingApprovals", params: expectedParams });
    host.postMessage({ jsonrpc: "2.0", id: req.id, result });
    return read;
  };
  expect(await respond({}, { epoch: "worker-1", stateVersion: 9, pending: [native] })).toEqual([
    native,
    external,
  ]);
  const since = { since: { epoch: "worker-1", stateVersion: 9 } };
  expect(await respond(since, { epoch: "worker-1", stateVersion: 9 })).toEqual([native, external]);
  await assert.rejects(respond(since, { epoch: "worker-2", stateVersion: 1 }), /snapshot/);
  expect(await respond(since, { epoch: "worker-2", stateVersion: 1, pending: [] })).toEqual([
    external,
  ]);
});

test("an established agent grant cannot downgrade to Main when its Host connection is lost", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/subscribe", "agent/pendingApprovals"],
  });
  let reads = 0;
  const legacy = async () => {
    reads++;
    return [];
  };
  const next = nextRequest(host);
  const inflight = client
    .subscribeSession("s", 0, async () => {
      reads++;
      return { events: [], nextSeq: 0 };
    })
    .catch((error) => error);
  await next;
  client.disconnect("reconnecting");
  expect(await inflight).toMatchObject({ code: DesktopHostErrors.reconnecting });
  await expect(client.pendingApprovals(legacy)).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
  await expect(
    client.subscribeSession("s", 0, async () => {
      reads++;
      return { events: [], nextSeq: 0 };
    }),
  ).rejects.toMatchObject({ code: DesktopHostErrors.reconnecting });
  expect(reads).toBe(0);
});

test("configuration reads cannot downgrade after their document port was negotiated", async () => {
  const { client } = clientWithStatus();
  const old = async () => [];
  expect(await client.readBusiness("sources/catalog", {}, old)).toEqual([]);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "sources/catalog"],
  });
  const response = client.readBusiness("sources/catalog", {}, old);
  const request = await nextRequest(host);
  expect(request.method).toBe("sources/catalog");
  host.postMessage({
    jsonrpc: "2.0",
    id: request.id,
    error: { code: DesktopHostErrors.revoked, message: "document revoked" },
  });
  await expect(response).rejects.toThrow("document revoked");
  client.disconnect("reconnecting");
  await expect(client.readBusiness("sources/catalog", {}, old)).rejects.toThrow("-32011");
});

test("negotiated commands use named methods and keep caller-local ids and worker error data", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/cancel"],
  });
  const rpc = client.agentCommand("agent/cancel", { sessionId: "s1" }, 60, "caller-id", () => {
    throw new Error("unexpected fallback");
  });
  const request = await nextRequest(host);
  expect(request).toEqual({
    jsonrpc: "2.0",
    id: expect.any(Number),
    method: "agent/cancel",
    params: { sessionId: "s1" },
  });
  const error = { code: -32001, message: "worker detail", data: { sessionId: "s1" } };
  host.postMessage({ jsonrpc: "2.0", id: request.id, error });
  expect(await rpc).toEqual({ jsonrpc: "2.0", id: "caller-id", error });
});

test("long runs have no clock timeout and reject on disconnect without IPC retry", async () => {
  const { client } = clientWithStatus(10);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/run"],
  });
  const ipc = () => {
    throw new Error("unexpected fallback");
  };
  const first = client.agentCommand("agent/run", { task: "a" }, 0, "long", ipc);
  const request = await nextRequest(host);
  await new Promise((r) => setTimeout(r, 24));
  host.postMessage({ jsonrpc: "2.0", id: request.id, result: { ok: true } });
  expect((await first).result).toEqual({ ok: true });
  const pending = client.agentCommand("agent/run", { task: "b" }, 0, "next", ipc);
  await nextRequest(host);
  client.disconnect("reconnecting");
  await expect(pending).rejects.toThrow("-32011");
  await expect(client.agentCommand("agent/run", {}, 0, "again", ipc)).rejects.toThrow("-32011");
});

test("workbench settings use one document-bound write and never replay a missing receipt", async () => {
  const { client } = clientWithStatus();
  let fallbackCalls = 0;
  const legacy = async () => {
    fallbackCalls++;
  };
  const input = {
    scope: "project" as const,
    target: { projectId: "fixture" },
    patch: { theme: "dark" },
  };
  await attach(client);
  await client.patchSettings(input, legacy);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "settings/patch"],
  });
  const first = client.patchSettings(input, legacy);
  const sent = await nextRequest(host);
  expect([sent.method, sent.params]).toEqual(["settings/patch", input]);
  host.postMessage({ jsonrpc: "2.0", id: sent.id, result: null });
  await first;
  const second = client.patchSettings(input, legacy);
  await nextRequest(host);
  client.disconnect("reconnecting");
  await expect(second).rejects.toThrow("delivery is unknown");
  await expect(client.patchSettings(input, legacy)).rejects.toThrow("-32011");
  expect(fallbackCalls).toBe(1);
});

test("catalog edits distinguish unsent writes and unknown delivery without replaying either", async () => {
  const { client } = clientWithStatus();
  let calls = 0;
  const legacy = async () => {
    calls++;
    return { ok: true };
  };
  const input = { id: "fixture" };
  await attach(client);
  await client.writeWorkbench("models/deleteEntry", input, legacy);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "models/deleteEntry"],
  });
  const dispatched = client.writeWorkbench("models/deleteEntry", input, legacy);
  const request = await nextRequest(host);
  expect([request.method, request.params]).toEqual(["models/deleteEntry", input]);
  host.postMessage({ jsonrpc: "2.0", id: request.id, result: { ok: false, error: "not found" } });
  expect(await dispatched).toEqual({ ok: false, error: "not found" });
  const pending = client.writeWorkbench("models/deleteEntry", input, legacy);
  await nextRequest(host);
  client.disconnect("reconnecting");
  await expect(pending).rejects.toThrow("delivery is unknown");
  await expect(client.writeWorkbench("models/deleteEntry", input, legacy)).rejects.toThrow(
    "was not sent",
  );
  expect(calls).toBe(1);
});

test("external turns use the bound document across a long turn and never replay on disconnect", async () => {
  const { client } = clientWithStatus(15);
  let fallbacks = 0;
  const legacy = async () => ++fallbacks;
  await attach(client);
  expect(await client.externalRuntime("external/available", {}, legacy)).toBe(1);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "external/send"],
  });
  const params = { sessionId: "workbench", text: "second turn" };
  const pending = client.externalRuntime("external/send", params, legacy);
  const req = await nextRequest(host);
  expect([req.method, req.params]).toEqual(["external/send", params]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  host.postMessage({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
  expect(await pending).toEqual({ ok: true });
  const next = client.externalRuntime("external/send", params, legacy);
  await nextRequest(host);
  client.disconnect("reconnecting");
  await expect(next).rejects.toThrow("-32011");
  await expect(client.externalRuntime("external/send", params, legacy)).rejects.toThrow("-32011");
  expect(fallbacks).toBe(1);
});

test("old Hosts use existing IPC and a negotiated request honors its own deadline", async () => {
  const { client } = clientWithStatus();
  const ipc = async () => ({ jsonrpc: "2.0" as const, id: "legacy", result: "old host" });
  await attach(client);
  expect((await client.agentCommand("agent/configure", {}, 40, "id", ipc)).result).toBe("old host");
  await attach(client, { ...capabilities, methods: [...capabilities.methods, "agent/configure"] });
  await expect(client.agentCommand("agent/configure", {}, 5, "id", ipc)).rejects.toThrow(
    "timed out",
  );
});

test("provider discovery keeps its own network deadline and remains bound to its port", async () => {
  const { client } = clientWithStatus(9);
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "models/provider"],
  });
  const fallback = () => {
    throw new Error("unexpected fallback");
  };
  const result = client.readBusiness(
    "models/provider",
    { provider: { kind: "openrouter" } },
    fallback,
  );
  const request = await nextRequest(host);
  await new Promise((resolve) => setTimeout(resolve, 20));
  host.postMessage({ jsonrpc: "2.0", id: request.id, result: { models: [] } });
  expect((await result).models).toEqual([]);
  const pending = client.readBusiness("models/provider", { provider: {} }, fallback);
  await nextRequest(host);
  client.disconnect("reconnecting");
  await expect(pending).rejects.toThrow("-32011");
});

test("IPC compatibility keeps the same port generation, never replays input, and ends live terminal panels once", async () => {
  const { client } = clientWithStatus();
  await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "pty/start", "pty/write"],
  });
  const exits: string[] = [];
  client.onTerminalExit((event) => exits.push(event.sessionId));
  const sessionId = "term:compat";
  expect(
    await client.terminal("pty/start", { sessionId }, async () => ({ ok: true, pid: 123 })),
  ).toEqual({ ok: true, pid: 123 });
  let submitted = 0,
    finish!: () => void;
  const write = client.terminal("pty/write", { sessionId, data: "终端😊", reply: true }, () => {
    submitted++;
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  client.disconnect("reconnecting");
  finish();
  await expect(write).rejects.toMatchObject({ code: DesktopHostErrors.revoked });
  await expect(
    client.terminal("pty/write", { sessionId, data: "x" }, async () => {
      submitted++;
    }),
  ).rejects.toThrow();
  client.disconnect("unavailable");
  expect(exits).toEqual([sessionId]);
  expect(submitted).toBe(1);
});

test.each(["drain", "disconnect"])(
  "bulk reads leave command capacity and %s safely",
  async (finish) => {
    const logs: Record<string, unknown>[] = [];
    const { client } = clientWithStatus(undefined, (data) => logs.push(data));
    const host = await attach(client, {
      ...capabilities,
      methods: [...capabilities.methods, "projects/trust", "agent/cancel"],
    });
    const received: RpcRequest[] = [];
    let draining = false;
    const reply = (id: number) => host.postMessage({ jsonrpc: "2.0", id, result: "trusted" });
    host.onmessage = ({ data }: MessageEvent<RpcRequest>) => {
      if (data.method === "agent/cancel") reply(data.id);
      else {
        received.push(data);
        if (draining) reply(data.id);
      }
    };
    const reads = Promise.allSettled(
      Array.from({ length: 160 }, (_, n) =>
        client.readBusiness("projects/trust", { path: "/fixture/" + n }),
      ),
    );
    // The port delivers in order. This command marks the end of the initial burst.
    await client.agentCommand("agent/cancel", {}, 1000, "marker", () => {
      throw Error("unexpected fallback");
    });
    expect(received).toHaveLength(32);
    expect(logs).toEqual([
      {
        waiting: 128,
        activeReads: 32,
        inFlight: { "projects/trust": 32 },
        oldestMs: expect.any(Number),
      },
    ]);
    if (finish === "disconnect") {
      client.disconnect("unavailable", DesktopHostErrors.revoked);
      expect(
        (await reads).every(
          (r) => r.status === "rejected" && r.reason.code === DesktopHostErrors.revoked,
        ),
      ).toBe(true);
      expect(received).toHaveLength(32);
      return;
    }
    draining = true;
    for (const { id } of received) reply(id);
    expect((await reads).every((r) => r.status === "fulfilled" && r.value === "trusted")).toBe(
      true,
    );
    expect(received.map((r) => r.params?.path)).toEqual(
      Array.from({ length: 160 }, (_, n) => "/fixture/" + n),
    );
  },
);

test("output frames are acknowledged in batches and a Host resync reaches its listeners", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/subscribe"],
  });
  const acks: unknown[] = [];
  host.addEventListener("message", ({ data }: MessageEvent) => {
    if (data?.method === "host/streamAck") acks.push(data.params);
  });
  const resyncs: string[][] = [];
  const off = client.onStreamResync((ids) => resyncs.push(ids));
  const frame = (seq: number) => ({
    jsonrpc: "2.0",
    method: "agent/streamEvent",
    params: { sessionId: "s", epoch: "e", seq, event: { type: "text_delta", text: "x" } },
  });
  for (let seq = 1; seq <= 259; seq++) host.postMessage(frame(seq));
  host.postMessage({
    jsonrpc: "2.0",
    method: "host/streamResync",
    params: { sessionIds: ["s", 7, ""] },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  // A full batch goes at once; the remainder after a short quiet period.
  expect(acks).toEqual([{ received: 256 }, { received: 3 }]);
  expect(resyncs).toEqual([["s"]]);
  off();
});

test("HO-8: an agent command reports not sent or unknown delivery and is never resent", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/run", "agent/cancel", "agent/steer"],
  });
  const requests: string[] = [];
  host.addEventListener("message", ({ data }: MessageEvent<RpcRequest>) =>
    requests.push(data.method),
  );
  let fallbacks = 0;
  const ipc = async () => {
    fallbacks++;
    return { jsonrpc: "2.0" as const, id: "legacy", result: null };
  };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error) => ({ code: error.code, message: error.message as string, data: error.data }),
    );

  // Host answers with its own delivery marker; the caller learns which it was.
  const notSent = failure(client.agentCommand("agent/cancel", { sessionId: "s" }, 1000, "a", ipc));
  const first = await nextRequest(host);
  host.postMessage({
    jsonrpc: "2.0",
    id: first.id,
    error: {
      code: DesktopHostErrors.revoked,
      message: "revoked; the command was not sent",
      data: { delivery: "not_sent" },
    },
  });
  expect(await notSent).toMatchObject({
    code: DesktopHostErrors.revoked,
    message: expect.stringContaining("agent/cancel was not sent"),
    data: { delivery: "not_sent" },
  });
  // An old Host gives no marker: treat it as possibly delivered.
  const unmarked = failure(client.agentCommand("agent/steer", { sessionId: "s" }, 1000, "b", ipc));
  const second = await nextRequest(host);
  host.postMessage({
    jsonrpc: "2.0",
    id: second.id,
    error: { code: DesktopHostErrors.revoked, message: "Desktop Host authority was revoked" },
  });
  expect(await unmarked).toMatchObject({
    message: expect.stringContaining("agent/steer delivery is unknown"),
    data: { delivery: "unknown" },
  });

  // Posted, then the reply is lost to a deadline or a disconnect.
  const late = failure(client.agentCommand("agent/cancel", { sessionId: "s" }, 5, "c", ipc));
  await nextRequest(host);
  expect(await late).toMatchObject({
    code: DesktopHostErrors.reconnecting,
    message: expect.stringContaining("agent/cancel delivery is unknown"),
    data: { delivery: "unknown" },
  });
  const run = failure(client.agentCommand("agent/run", { sessionId: "s" }, 0, "d", ipc));
  await nextRequest(host);
  client.disconnect("reconnecting");
  expect(await run).toMatchObject({
    code: DesktopHostErrors.reconnecting,
    message: expect.stringContaining("agent/run delivery is unknown"),
    data: { delivery: "unknown" },
  });

  // Unreachable before posting: not sent, no IPC downgrade, nothing replayed.
  expect(
    await failure(client.agentCommand("agent/run", { sessionId: "s" }, 0, "e", ipc)),
  ).toMatchObject({
    code: DesktopHostErrors.reconnecting,
    message: expect.stringContaining("agent/run was not sent"),
    data: { delivery: "not_sent" },
  });
  expect(requests).toEqual(["agent/cancel", "agent/steer", "agent/cancel", "agent/run"]);
  expect(fallbacks).toBe(0);
});

test("HO-8: a command whose post throws was not sent", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "agent/cancel"],
  });
  void host;
  const original = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function () {
    throw new Error("DataCloneError");
  };
  try {
    const error = await client
      .agentCommand("agent/cancel", { sessionId: "s", bad: 1 }, 100, "x", async () => {
        throw new Error("unexpected fallback");
      })
      .catch((reason) => reason);
    expect(error).toMatchObject({
      message: expect.stringContaining("agent/cancel was not sent"),
      data: { delivery: "not_sent" },
    });
  } finally {
    MessagePort.prototype.postMessage = original;
  }
});

test("HO-8: plugin operations use the port once negotiated and never fall back or resend", async () => {
  const { client } = clientWithStatus();
  const sent: string[] = [];
  const legacy = async () => {
    sent.push("ipc");
    return { ok: true };
  };
  const plugin = { pluginName: "p", marketplaceName: "m" };
  await attach(client);
  // An old Host keeps the original IPC channel.
  expect(await client.writeWorkbench("marketplace/install", plugin, legacy)).toEqual({ ok: true });
  const host = await attach(client, {
    ...capabilities,
    methods: [...capabilities.methods, "marketplace/install", "marketplace/add"],
  });
  const installed = client.writeWorkbench("marketplace/install", plugin, legacy);
  const request = await nextRequest(host);
  expect([request.method, request.params]).toEqual(["marketplace/install", plugin]);
  host.postMessage({ jsonrpc: "2.0", id: request.id, result: { ok: true, error: "queued" } });
  expect(await installed).toEqual({ ok: true, error: "queued" });
  const failed = client.writeWorkbench("marketplace/add", { source: "bad" }, legacy);
  const rejected = await nextRequest(host);
  host.postMessage({
    jsonrpc: "2.0",
    id: rejected.id,
    error: { code: -32603, message: "Fixture source is invalid" },
  });
  await expect(failed).rejects.toThrow("Fixture source is invalid");
  const revokedWrite = client.writeWorkbench("marketplace/add", { source: "a" }, legacy);
  const revokedRequest = await nextRequest(host);
  host.postMessage({
    jsonrpc: "2.0",
    id: revokedRequest.id,
    error: { code: DesktopHostErrors.revoked, message: "revoked" },
  });
  await expect(revokedWrite).rejects.toThrow("Plugin operation delivery is unknown");
  const first = client.writeWorkbench("marketplace/add", { source: "one" }, legacy);
  await nextRequest(host);
  // A write still waiting for its port when the port drops was never posted.
  const second = client.writeWorkbench("marketplace/install", plugin, legacy).catch((e) => e);
  client.disconnect("reconnecting");
  await expect(first).rejects.toThrow("Plugin operation delivery is unknown");
  expect((await second).message).toContain("Plugin operation was not sent");
  await expect(client.writeWorkbench("marketplace/add", { source: "x" }, legacy)).rejects.toThrow(
    "Plugin operation was not sent",
  );
  expect(sent).toEqual(["ipc"]);
});

test("目录独立于 agent/subscribe 交付并确认，注销监听后不再交付", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, capabilities);
  const notices: unknown[] = [];
  const off = client.onDirectoryNotice((n) => notices.push(n));
  const notice = {
    method: "session-v2/session/removed",
    params: { subscriptionId: "sub", hostId: "host", sessionId: "s", directoryVersion: 10, n: 1 },
  };
  const ack = nextRequest(host);
  const update = {
    method: "session-v2/session/upserted",
    params: {
      subscriptionId: "sub",
      directoryVersion: 11,
      n: 2,
      session: {
        hostId: "host",
        projectId: "project",
        sessionId: "s",
        title: "visible",
        titleSource: "custom",
        kind: "work",
        source: { runtime: "native", origin: "desktop" },
        createdAt: 1,
        lastActivityAt: 1,
        runState: "idle",
        settings: {},
        effective: {},
        pendingApprovals: 0,
        pendingQuestions: 0,
      },
    },
  };
  host.postMessage({ jsonrpc: "2.0", ...notice });
  host.postMessage({ jsonrpc: "2.0", ...update });
  host.postMessage({ jsonrpc: "2.0", method: update.method, params: {} });
  expect(await ack).toMatchObject({ method: "host/streamAck", params: { received: 3 } });
  expect(notices).toEqual([notice, update]);
  off();
  const again = nextRequest(host);
  host.postMessage({ jsonrpc: "2.0", ...notice });
  expect(await again).toMatchObject({ method: "host/streamAck", params: { received: 1 } });
  expect(notices).toHaveLength(2);
});

test("one ACK covers mixed v3 directory and live notifications, malformed ones are not delivered", async () => {
  const { client } = clientWithStatus();
  const host = await attach(client, capabilities);
  const sent: unknown[] = [];
  const off = client.onSessionNotice((n) => sent.push(n));
  const ack = nextRequest(host);
  const sync = {
    method: "session-v2/synchronized",
    params: { subscriptionId: "id", n: 1, watermark: 2 },
  };
  host.postMessage({ jsonrpc: "2.0", ...sync });
  host.postMessage({
    jsonrpc: "2.0",
    method: "session-v2/session/removed",
    params: { subscriptionId: "other", hostId: "h", sessionId: "s", directoryVersion: 1, n: 1 },
  });
  host.postMessage({ jsonrpc: "2.0", method: sync.method, params: { ...sync.params, extra: 1 } });
  expect(await ack).toMatchObject({ method: "host/streamAck", params: { received: 3 } });
  expect(sent).toEqual([sync]);
  off();
  const next = nextRequest(host);
  host.postMessage({ jsonrpc: "2.0", ...sync });
  expect(await next).toMatchObject({ method: "host/streamAck", params: { received: 1 } });
  expect(sent).toEqual([sync]);
});
