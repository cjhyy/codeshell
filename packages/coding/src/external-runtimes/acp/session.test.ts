import { afterEach, expect, test } from "bun:test";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { startLoopbackMcpBridge, type BridgeToolHost } from "../shared/mcp-bridge.js";
import { SessionContextStore } from "../shared/session-context-store.js";
import { connectAcpSession, type AcpSessionOptions } from "./session.js";
import { AcpJsonRpcClient, spawnAcpStdio } from "./stdio.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function fixture() {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const lines = createInterface({ input: writable })[Symbol.asyncIterator]();
  let closed = 0;
  const transport = {
    readable,
    writable,
    async close() {
      closed++;
      readable.destroy();
      writable.end();
    },
  };
  cleanup.push(async () => {
    readable.destroy();
    writable.end();
    await lines.return?.();
  });
  return {
    transport,
    get closed() {
      return closed;
    },
    async read() {
      const line = await lines.next();
      if (line.done) throw new Error("Fixture stdin closed before the expected message");
      return JSON.parse(line.value);
    },
    frame(message: object) {
      return JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
    },
    send(...messages: object[]) {
      readable.write(messages.map((message) => this.frame(message)).join(""));
    },
  };
}

const options: AcpSessionOptions = {
  cwd: process.cwd(),
  businessSessionId: "business",
  agentName: "Local fixture",
  startupTimeoutMs: 1000,
  closeTimeoutMs: 500,
};

async function setup(
  peer: ReturnType<typeof fixture>,
  overrides: Partial<AcpSessionOptions> = {},
  agentCapabilities: object = {},
) {
  const connecting = connectAcpSession(peer.transport, { ...options, ...overrides });
  void connecting.catch(() => {});
  const init = await peer.read();
  expect(init.method).toBe("initialize");
  expect(init.params.protocolVersion).toBe(1);
  expect(init.params.clientCapabilities).toEqual({
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  });
  peer.send({ id: init.id, result: { protocolVersion: 1, agentCapabilities } });
  return { connecting, setupRequest: await peer.read() };
}

async function fresh(
  peer: ReturnType<typeof fixture>,
  overrides?: Partial<AcpSessionOptions>,
  capabilities?: object,
) {
  const { connecting, setupRequest } = await setup(peer, overrides, capabilities);
  expect(setupRequest.method).toBe("session/new");
  peer.send({ id: setupRequest.id, result: { sessionId: "agent-session" } });
  const session = await connecting;
  cleanup.push(() => session.close());
  return session;
}

function update(sessionId: string, text: string, sessionUpdate = "agent_message_chunk") {
  return {
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate, messageId: "agent-message", content: { type: "text", text } },
    },
  };
}

function permission(id: number | string, toolCallId: string, sessionId = "agent-session") {
  return {
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId, title: "Inspect fixture", rawInput: { toolCallId } },
      options: [
        { optionId: "persistent", name: "Allow always", kind: "allow_always" },
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Reject once", kind: "reject_once" },
      ],
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function spawnFixture(...args: string[]) {
  const transport = spawnAcpStdio({
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/agent.mjs", import.meta.url)), ...args],
    cwd: options.cwd,
    env: {},
  });
  cleanup.push(() => transport.close());
  return transport;
}

test("stdio routes out-of-order responses by exact ID and ignores duplicates", async () => {
  const peer = fixture();
  const rpc = new AcpJsonRpcClient(peer.transport);
  cleanup.push(() => rpc.close());
  const first = rpc.request("first", {});
  const second = rpc.request("second", {});
  const request1 = await peer.read();
  const request2 = await peer.read();
  peer.send(
    { id: String(request1.id), result: "wrong type" },
    { id: request2.id, result: "second result" },
    { id: request2.id, result: "duplicate" },
    { id: request1.id, result: "first result" },
  );
  expect(await Promise.all([first, second])).toEqual(["first result", "second result"]);
});

test("an incomplete stdout frame rejects the pending request and closes the transport", async () => {
  const peer = fixture();
  const rpc = new AcpJsonRpcClient(peer.transport);
  cleanup.push(() => rpc.close());
  const pending = rpc.request("session/prompt", {});
  void pending.catch(() => {});
  const request = await peer.read();
  peer.transport.readable.end(
    peer.frame({ id: request.id, result: { stopReason: "end_turn" } }).trimEnd(),
  );
  await expect(pending).rejects.toThrow("mid-frame");
  await rpc.close();
  expect(peer.closed).toBe(1);
});

test("streams only the active session and puts one terminal at the prompt response", async () => {
  const peer = fixture();
  const session = await fresh(peer);
  expect(session.runtimeSessionId).toBe("agent-session");
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "hello" }, (event) => events.push(event));
  expect(turn.accepted).toBeUndefined();
  const prompt = await peer.read();
  expect(prompt).toMatchObject({
    method: "session/prompt",
    params: { sessionId: "agent-session", prompt: [{ type: "text", text: "hello" }] },
  });
  await expect(session.send({ text: "concurrent" })).rejects.toThrow("already running");
  peer.send(
    update("other-session", "foreign"),
    update("agent-session", "thinking", "agent_thought_chunk"),
  );
  const bytes = Buffer.from(peer.frame(update("agent-session", "答案")));
  const split = bytes.indexOf(Buffer.from("答")) + 1;
  peer.transport.readable.write(bytes.subarray(0, split));
  peer.transport.readable.write(bytes.subarray(split));
  peer.send(
    { id: prompt.id, result: { stopReason: "end_turn" } },
    update("agent-session", "late"),
    { id: prompt.id, result: { stopReason: "refusal" } },
  );
  await turn.done;
  expect(
    events.filter((event) =>
      ["thinking_delta", "text_delta", "turn_complete"].includes(event.type),
    ),
  ).toEqual([
    { type: "thinking_delta", text: "thinking" },
    { type: "text_delta", text: "答案" },
    { type: "turn_complete", reason: "completed" },
  ]);
});

test("permission requests preserve ID type, resolve out of order, and ignore repeats", async () => {
  const peer = fixture();
  const first = deferred<{ approved: true }>();
  const second = deferred<{ approved: false; failure: "denied" }>();
  const bothAsked = deferred<void>();
  const calls: unknown[] = [];
  const session = await fresh(peer, {
    approvalBackend: {
      requestApproval(request) {
        calls.push(request);
        if (calls.length === 2) bothAsked.resolve();
        return request.args.toolCallId === "first" ? first.promise : second.promise;
      },
    },
  });
  const turn = await session.send({ text: "approve?" });
  const prompt = await peer.read();
  peer.send(permission(1, "first"), permission("1", "second"), permission(1, "duplicate"));
  await bothAsked.promise;
  second.resolve({ approved: false, failure: "denied" });
  expect(await peer.read()).toEqual({
    jsonrpc: "2.0",
    id: "1",
    result: { outcome: { outcome: "selected", optionId: "no" } },
  });
  first.resolve({ approved: true });
  expect(await peer.read()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: { outcome: { outcome: "selected", optionId: "yes" } },
  });
  peer.send(permission(1, "late-duplicate"), permission(2, "foreign", "other-session"));
  expect(await peer.read()).toMatchObject({ id: 2, result: { outcome: { outcome: "cancelled" } } });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    sessionId: "business",
    args: { toolCallId: "first" },
    riskLevel: "high",
  });
  peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
  await turn.done;
});

test("cancel withdraws permissions, returns their original IDs, and waits for the prompt terminal", async () => {
  const peer = fixture();
  const lateDecision = deferred<{ approved: true }>();
  const started = deferred<AbortSignal>();
  const session = await fresh(peer, {
    approvalBackend: {
      requestApproval(_request, control) {
        started.resolve(control!.signal!);
        return lateDecision.promise;
      },
    },
  });
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "cancel me" }, (event) => events.push(event));
  const prompt = await peer.read();
  peer.send(permission(9, "cancelled"));
  const signal = await started.promise;
  await Promise.all([session.interrupt(), session.interrupt()]);
  expect(await peer.read()).toEqual({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId: "agent-session" },
  });
  expect(await peer.read()).toMatchObject({ id: 9, result: { outcome: { outcome: "cancelled" } } });
  expect(signal.aborted).toBe(true);
  expect(events.some((event) => event.type === "turn_complete")).toBe(false);
  lateDecision.resolve({ approved: true });
  peer.send({ id: prompt.id, result: { stopReason: "cancelled" } });
  await turn.done;
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "aborted_streaming" });
});

test("an agent can withdraw one permission without cancelling the whole turn", async () => {
  const peer = fixture();
  const asked = deferred<AbortSignal>();
  const session = await fresh(peer, {
    approvalBackend: {
      requestApproval(_request, control) {
        asked.resolve(control!.signal!);
        return new Promise(() => {});
      },
    },
  });
  const turn = await session.send({ text: "continue" });
  const prompt = await peer.read();
  peer.send(permission(23, "withdraw"), {
    method: "$/cancel_request",
    params: { requestId: "23" },
  });
  const signal = await asked.promise;
  expect(signal.aborted).toBe(false);
  peer.send({ method: "$/cancel_request", params: { requestId: 23 } });
  expect(await peer.read()).toMatchObject({
    id: 23,
    result: { outcome: { outcome: "cancelled" } },
  });
  expect(signal.aborted).toBe(true);
  peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
  await turn.done;
});

test("persistent-only and malformed options cannot reach the Host approval backend", async () => {
  const peer = fixture();
  let calls = 0;
  const session = await fresh(peer, {
    approvalBackend: {
      async requestApproval() {
        calls++;
        return { approved: true };
      },
    },
  });
  const turn = await session.send({ text: "do not grant permanent access" });
  const prompt = await peer.read();
  const first = permission(5, "persistent-only");
  const malformed = permission(6, "duplicate-option");
  peer.send(
    { ...first, params: { ...first.params, options: first.params.options.slice(0, 1) } },
    {
      ...malformed,
      params: {
        ...malformed.params,
        options: [malformed.params.options[1], malformed.params.options[1]],
      },
    },
  );
  expect(await peer.read()).toMatchObject({ id: 5, result: { outcome: { outcome: "cancelled" } } });
  expect(await peer.read()).toMatchObject({ id: 6, error: { code: -32602 } });
  expect(calls).toBe(0);
  peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
  await turn.done;
});

test.each([
  ["refusal", "model_error"],
  ["max_tokens", "max_turns"],
  ["max_turn_requests", "max_turns"],
  ["future_reason", "replay_incomplete"],
] as const)("maps stop reason %s to %s", async (stopReason, reason) => {
  const peer = fixture();
  const session = await fresh(peer);
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "test terminal" }, (event) => events.push(event));
  const prompt = await peer.read();
  peer.send({ id: prompt.id, result: { stopReason } });
  await turn.done;
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", reason });
  if (stopReason === "refusal")
    expect(events.at(-1)).toMatchObject({ outcome: { modelStop: "refused" } });
  if (stopReason === "future_reason")
    await expect(session.send({ text: "no retry" })).rejects.toThrow();
});

test("a disconnect withdraws permission and marks streamed output incomplete", async () => {
  const peer = fixture();
  const started = deferred<AbortSignal>();
  const disconnected = deferred<void>();
  const session = await fresh(peer, {
    disconnected: () => disconnected.resolve(),
    approvalBackend: {
      requestApproval(_request, control) {
        started.resolve(control!.signal!);
        return new Promise(() => {});
      },
    },
  });
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "partial" }, (event) => events.push(event));
  await peer.read();
  peer.send(update("agent-session", "unconfirmed"), permission(12, "pending"));
  const signal = await started.promise;
  peer.transport.readable.end();
  await turn.done;
  await disconnected.promise;
  expect(signal.aborted).toBe(true);
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "replay_incomplete" });
  await expect(session.send({ text: "no resubmission" })).rejects.toThrow();
  await session.close();
  expect(peer.closed).toBe(1);
});

test("Host revocation fences a pending approval and closes without a further wire request", async () => {
  const peer = fixture();
  const revoke = new AbortController();
  const started = deferred<AbortSignal>();
  const decision = deferred<{ approved: true }>();
  const session = await fresh(
    peer,
    {
      signal: revoke.signal,
      approvalBackend: {
        requestApproval(_request, control) {
          started.resolve(control!.signal!);
          return decision.promise;
        },
      },
    },
    { sessionCapabilities: { close: {} } },
  );
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "pending" }, (event) => events.push(event));
  await peer.read();
  peer.send(permission(13, "revoked"));
  const signal = await started.promise;
  decision.resolve({ approved: true });
  revoke.abort();
  await turn.done;
  await session.close();
  expect(signal.aborted).toBe(true);
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "replay_incomplete" });
  await expect(peer.read()).rejects.toThrow("stdin closed");
});

test("a cancel without a terminal closes the connection with an unknown outcome", async () => {
  const peer = fixture();
  const session = await fresh(peer, { cancelTimeoutMs: 30 });
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "interrupt" }, (event) => events.push(event));
  await peer.read();
  await session.interrupt();
  expect((await peer.read()).method).toBe("session/cancel");
  await turn.done;
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "replay_incomplete" });
  await session.close();
  expect(peer.closed).toBe(1);
});

test.each([
  ["session/resume", { sessionCapabilities: { resume: {} }, loadSession: true }],
  ["session/load", { loadSession: true }],
] as const)(
  "confirms the original ID using %s, without replaying through the live sink",
  async (method, caps) => {
    const peer = fixture();
    const { connecting, setupRequest } = await setup(
      peer,
      { resumeRuntimeSessionId: "prior" },
      caps,
    );
    expect(setupRequest).toMatchObject({ method, params: { sessionId: "prior", mcpServers: [] } });
    if (method === "session/load") peer.send(update("prior", "history"));
    peer.send({ id: setupRequest.id, result: {} });
    const session = await connecting;
    cleanup.push(() => session.close());
    expect(session.runtimeSessionId).toBe("prior");
    expect(session.continuation).toBe("confirmed");
    const events: StreamEvent[] = [];
    const turn = await session.send({ text: "follow-up" }, (event) => events.push(event));
    const prompt = await peer.read();
    expect(prompt.params.sessionId).toBe("prior");
    peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
    await turn.done;
    expect(events.some((event) => event.type === "text_delta")).toBe(false);
  },
);

test("resume mismatch and resume rejection never open a replacement session", async () => {
  for (const mismatch of ["reply", "replay", "refusal"]) {
    const peer = fixture();
    const { connecting, setupRequest } = await setup(
      peer,
      { resumeRuntimeSessionId: "prior" },
      { loadSession: true },
    );
    if (mismatch === "replay") peer.send(update("other", "wrong history"));
    peer.send(
      mismatch === "refusal"
        ? { id: setupRequest.id, error: { code: -32602, message: "missing session" } }
        : { id: setupRequest.id, result: { sessionId: mismatch === "reply" ? "other" : "prior" } },
    );
    await expect(connecting).rejects.toThrow(
      mismatch === "refusal" ? "missing session" : "session ID",
    );
    expect(peer.closed).toBe(1);
    await expect(peer.read()).rejects.toThrow("stdin closed");
  }
});

test.each([
  [2, "version"],
  [1, "resume"],
] as const)(
  "fails closed when initialization cannot support the requested session",
  async (version, error) => {
    const peer = fixture();
    const connecting = connectAcpSession(peer.transport, {
      ...options,
      resumeRuntimeSessionId: "prior",
    });
    void connecting.catch(() => {});
    const init = await peer.read();
    peer.send({ id: init.id, result: { protocolVersion: version } });
    await expect(connecting).rejects.toThrow(error);
    expect(peer.closed).toBe(1);
    await expect(peer.read()).rejects.toThrow("stdin closed");
  },
);

test("missing bridge capability and native elicitation are explicit, without default permission", async () => {
  const peer = fixture();
  const hostBridge = {
    bridge: { url: "http://127.0.0.1:54321/mcp", token: "test-only" },
    exposedToolNames: ["AskUserQuestion"],
  };
  const { connecting, setupRequest } = await setup(peer, { hostBridge });
  expect(setupRequest.params.mcpServers).toEqual([]);
  peer.send({ id: setupRequest.id, result: { sessionId: "agent-session" } });
  const session = await connecting;
  cleanup.push(() => session.close());
  expect(session.acpCapabilities?.structuredQuestions).toBe("unsupported");
  const turn = await session.send({ text: "ask" });
  const prompt = await peer.read();
  peer.send(
    { method: "elicitation/create", id: 7, params: { sessionId: "agent-session", mode: "form" } },
    permission(8, "no-default"),
  );
  expect(await peer.read()).toMatchObject({ id: 7, error: { code: -32601 } });
  expect(await peer.read()).toMatchObject({ id: 8, result: { outcome: { outcome: "cancelled" } } });
  peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
  await turn.done;
});

test("HTTP MCP support alone never advertises a question tool missing from Host exposure", async () => {
  const peer = fixture();
  const session = await fresh(
    peer,
    {
      hostBridge: {
        bridge: { url: "http://127.0.0.1:54321/mcp", token: "test-only" },
        exposedToolNames: ["ToolSearch"],
      },
    },
    { mcpCapabilities: { http: true } },
  );
  expect(session.acpCapabilities).toMatchObject({
    reviewedTools: "offered",
    structuredQuestions: "unsupported",
  });
});

test("a controlled child uses the existing bearer-protected MCP question path and exits", async () => {
  const store = new SessionContextStore<BridgeToolHost>();
  const question = deferred<Parameters<BridgeToolHost["execute"]>[0]>();
  const answer = deferred<string>();
  store.register("fixture", {
    businessSessionId: "business",
    listTools: () => [
      {
        name: "AskUserQuestion",
        description: "Fixture question",
        inputSchema: {
          type: "object",
          properties: { question: { type: "string" }, options: { type: "array" } },
          required: ["question"],
        },
      },
    ],
    execute: async (call) => {
      question.resolve(call);
      return { result: await answer.promise };
    },
  });
  const bridge = await startLoopbackMcpBridge({ store, singleSessionThreadId: "fixture" });
  cleanup.push(() => bridge.close());
  const transport = spawnFixture();
  const session = await connectAcpSession(transport, {
    ...options,
    hostBridge: { bridge, exposedToolNames: ["AskUserQuestion"] },
  });
  cleanup.push(() => session.close());
  cleanup.push(async () => answer.resolve("blue"));
  expect(session.acpCapabilities?.structuredQuestions).toBe("host-tool");
  const events: StreamEvent[] = [];
  const turn = await session.send({ text: "ask via Host" }, (event) => events.push(event));
  expect(await question.promise).toMatchObject({
    id: expect.any(String),
    name: "AskUserQuestion",
    input: {
      question: "Which color?",
      options: [
        { label: "Blue", description: "Blue option" },
        { label: "Red", description: "Red option" },
      ],
    },
  });
  expect(events.some((event) => event.type === "turn_complete")).toBe(false);
  answer.resolve("blue");
  await turn.done;
  expect(events).toContainEqual({ type: "text_delta", text: "Question answered: blue" });
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  await session.close();
  expect(await transport.exited).toEqual({ code: 0, signal: null });
});

test.skipIf(process.platform === "win32")(
  "close escalates when a controlled child ignores EOF and SIGTERM",
  async () => {
    const transport = spawnFixture("--linger");
    const session = await connectAcpSession(transport, options);
    cleanup.push(() => session.close());
    const closing = session.close();
    expect(session.close()).toBe(closing);
    await closing;
    expect(await transport.exited).toEqual({ code: null, signal: "SIGKILL" });
  },
);
