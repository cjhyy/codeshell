import { afterEach, expect, test } from "bun:test";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { acpAdapter } from "../adapters/acp.js";
import { parseExternalRuntimeDescriptor } from "../registry/descriptor.js";
import type { ExternalRuntimeSessionOptions } from "../session-factory.js";

type QuestionHandler = NonNullable<
  NonNullable<ExternalRuntimeSessionOptions["hooks"]>["onStructuredQuestion"]
>;

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const businessSessionId = "synthetic-business";
const runtimeSessionId = "synthetic-acp-session";
const descriptor = parseExternalRuntimeDescriptor({
  id: "synthetic-acp",
  displayName: "Synthetic ACP",
  protocol: "acp",
  launch: { command: "unused-synthetic" },
  options: ["resume"],
});

async function setup({
  granted = true,
  ask,
  current = () => true,
}: {
  granted?: boolean;
  ask?: QuestionHandler;
  current?: () => boolean;
}) {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const messages = createInterface({ input: writable })[Symbol.asyncIterator]();
  const transport = {
    readable,
    writable,
    async close() {
      readable.destroy();
      writable.end();
    },
  };
  cleanup.push(() => transport.close());
  const read = async () => {
    const { value, done } = await messages.next();
    if (done) throw new Error("Synthetic wire ended before the expected frame");
    return JSON.parse(value);
  };
  const send = (...frames: object[]) => {
    readable.write(
      frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""),
    );
  };
  const revoke = new AbortController();
  const options: ExternalRuntimeSessionOptions = {
    kind: "acp",
    cwd: process.cwd(),
    businessSessionId,
    registry: {} as ExternalRuntimeSessionOptions["registry"],
    permissionMode: "default",
    presetRules: [],
    projectTrusted: true,
    planMode: false,
    visibility: {} as ExternalRuntimeSessionOptions["visibility"],
    admission: {
      descriptor,
      revision: "synthetic-approved-revision",
      command: "/unused-synthetic",
      environment: {},
      signal: revoke.signal,
      assertCurrent: () => revoke.signal.throwIfAborted(),
      acpProcess: { cwd: process.cwd(), open: async () => transport },
      ...(granted ? { acpStructuredQuestions: true } : {}),
    },
    getRuntimeToolAuthorization: current,
    hooks: ask ? { onStructuredQuestion: ask } : undefined,
  };
  acpAdapter.validateStart?.(options);
  const host = {} as Parameters<typeof acpAdapter.prepare>[0]["host"];
  const connecting = acpAdapter.prepare({ descriptor, options, host }).connect({
    bridge: {
      url: "http://127.0.0.1:43210/mcp",
      token: "unused-synthetic",
      tokenEnvVar: "SYNTHETIC_MCP_TOKEN",
      close: async () => {},
    },
    exposedToolNames: ["Read"],
    hostMcpServers: [],
    disconnected: () => {},
    own: () => {},
    log: () => {},
  });
  void connecting.catch(() => {});
  const init = await read();
  expect(init.method).toBe("initialize");
  send({ id: init.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  const start = await read();
  expect(start).toMatchObject({ method: "session/new", params: { mcpServers: [] } });
  send({ id: start.id, result: { sessionId: runtimeSessionId } });
  const runtime = await connecting;
  cleanup.push(() => {
    revoke.abort();
    return runtime.close();
  });
  const events: StreamEvent[] = [];
  const begin = async () => {
    const turn = await runtime.send({ text: "Synthetic question turn" }, (event) =>
      events.push(event),
    );
    const prompt = await read();
    expect(prompt).toMatchObject({
      method: "session/prompt",
      params: { sessionId: runtimeSessionId },
    });
    return { ...turn, id: prompt.id };
  };
  return { runtime, init, events, begin, send, read, revoke };
}

function form(
  id: string | number,
  property: object = { type: "string" },
  sessionId = runtimeSessionId,
) {
  return {
    id,
    method: "elicitation/create",
    params: {
      sessionId,
      mode: "form",
      message: "What should the synthetic report contain?",
      requestedSchema: {
        type: "object",
        properties: { response: property },
        required: ["response"],
      },
    },
  };
}

const finish = (id: number, stopReason = "end_turn") => ({ id, result: { stopReason } });
const timeout = { status: "timed_out" } as const;
const answer = (value: string) => ({ status: "answered", answer: value }) as const;
const multiSelect = { type: "array", items: { type: "string", enum: ["摘要", "表格"] } };

test("approved ACP presents and records one question per original typed ID, with multiselect and free text", async () => {
  const calls: Array<Parameters<QuestionHandler>[0]> = [];
  const f = await setup({
    ask: async (call) => {
      calls.push(call);
      return answer(call.multiSelect ? "摘要, 表格" : "保留原换行\n第二行");
    },
  });
  expect(f.init.params.clientCapabilities.elicitation).toEqual({ form: {} });
  expect(f.runtime.acpCapabilities?.structuredQuestions).toBe("elicitation");
  const turn = await f.begin();
  const choice = form(17, multiSelect);
  f.send(choice, choice);
  expect(await f.read()).toMatchObject({
    id: 17,
    result: { action: "accept", content: { response: ["摘要", "表格"] } },
  });
  f.send(choice, form("17"));
  expect(await f.read()).toMatchObject({
    id: "17",
    result: { action: "accept", content: { response: "保留原换行\n第二行" } },
  });
  f.send(finish(turn.id));
  await turn.done;
  expect(calls).toMatchObject([
    {
      requestId: 17,
      businessSessionId,
      multiSelect: true,
      options: [{ label: "摘要" }, { label: "表格" }],
    },
    { requestId: "17", businessSessionId, question: choice.params.message },
  ]);
  expect(calls[0].toolCallId).not.toBe(calls[1].toolCallId);
  const starts = f.events.filter((event) => event.type === "tool_use_start");
  expect(starts.map(({ toolCall }) => [toolCall.id, toolCall.presentation])).toEqual(
    calls.map((c) => [c.toolCallId, "question"]),
  );
  const results = f.events.filter((event) => event.type === "tool_result");
  expect(results.map(({ result }) => result.presentation)).toEqual(["question", "question"]);
  expect(results.map(({ result }) => [result.id, result.question])).toEqual([
    [calls[0].toolCallId, answer("摘要, 表格")],
    [calls[1].toolCallId, answer("保留原换行\n第二行")],
  ]);
});

test.each([
  { name: "no Host handler", handler: false, grant: true, permitted: true },
  { name: "unapproved question capability", handler: true, grant: false, permitted: true },
  { name: "Host authority disabled", handler: true, grant: true, permitted: false },
])("$name stays unsupported", async ({ handler, grant, permitted }) => {
  let prompts = 0;
  const f = await setup({
    granted: grant,
    current: () => permitted,
    ask: handler
      ? async () => {
          prompts++;
          return answer("unexpected");
        }
      : undefined,
  });
  expect(f.init.params.clientCapabilities.elicitation).toBeUndefined();
  expect(f.runtime.acpCapabilities?.structuredQuestions).toBe("unsupported");
  const turn = await f.begin();
  f.send(form(1));
  expect(await f.read()).toMatchObject({ id: 1, error: { code: -32601 } });
  f.send(finish(turn.id));
  await turn.done;
  expect(prompts).toBe(0);
  expect(f.events.map(({ type }) => type)).toEqual(["turn_complete"]);
});

test("a timed-out question records an outcome without a wire or journal answer", async () => {
  const f = await setup({ ask: async () => timeout });
  const turn = await f.begin();
  f.send(form(2));
  expect(await f.read()).toEqual({ jsonrpc: "2.0", id: 2, result: { action: "cancel" } });
  f.send(finish(turn.id));
  await turn.done;
  expect(
    f.events.filter((event) => event.type === "tool_result").map(({ result }) => result.question),
  ).toEqual([timeout]);
});

test("peer cancellation withdraws an ask and discards the late Host answer", async () => {
  const asked = deferred<Parameters<QuestionHandler>[0]>();
  const late = deferred<ReturnType<typeof answer>>();
  const f = await setup({
    ask: async (request) => {
      asked.resolve(request);
      return late.promise;
    },
  });
  const turn = await f.begin();
  f.send(form(3));
  const request = await asked.promise;
  f.send({ method: "$/cancel_request", params: { requestId: 3 } });
  expect(await f.read()).toEqual({ jsonrpc: "2.0", id: 3, result: { action: "cancel" } });
  expect(request.signal.aborted).toBe(true);
  late.resolve(answer("late"));
  f.send(form(3), finish(turn.id));
  await turn.done;
  expect(
    f.events.filter((event) => event.type === "tool_result").map(({ result }) => result.question),
  ).toEqual([{ status: "cancelled" }]);
});

test("terminal and wrong-session requests cannot deliver old answers to a new turn", async () => {
  const asked = deferred<Parameters<QuestionHandler>[0]>();
  const late = deferred<ReturnType<typeof answer>>();
  const f = await setup({
    ask: async (request) => {
      asked.resolve(request);
      return late.promise;
    },
  });
  const turn = await f.begin();
  f.send(form(4, undefined, "wrong-session"));
  expect(await f.read()).toMatchObject({ id: 4, result: { action: "cancel" } });
  f.send(form(5));
  const request = await asked.promise;
  f.send(finish(turn.id, "cancelled"));
  await turn.done;
  expect(request.signal.aborted).toBe(true);
  expect(await f.read()).toMatchObject({ id: 5, result: { action: "cancel" } });
  f.send(form(6));
  expect(await f.read()).toMatchObject({ id: 6, result: { action: "cancel" } });
  const next = await f.begin();
  late.resolve(answer("old answer"));
  f.send(form(5), finish(next.id));
  await next.done;
  expect(f.events.filter((event) => event.type === "tool_use_start")).toHaveLength(1);
  expect(f.events.filter((event) => event.type === "tool_result")).toEqual([]);
});

test("URL and unsupported form shapes never invoke the Host", async () => {
  let displayed = 0;
  const f = await setup({
    ask: async () => {
      displayed++;
      return answer("unexpected");
    },
  });
  const turn = await f.begin();
  const url = form(7);
  f.send({ ...url, params: { ...url.params, mode: "url" } }, form(8, { type: "boolean" }));
  expect(await f.read()).toMatchObject({ id: 7, error: { code: -32601 } });
  expect(await f.read()).toMatchObject({ id: 8, error: { code: -32602 } });
  f.send(finish(turn.id));
  await turn.done;
  expect(displayed).toBe(0);
});

test("revocation withdraws a displayed question before a late Host decision", async () => {
  const asked = deferred<Parameters<QuestionHandler>[0]>();
  const late = deferred<ReturnType<typeof answer>>();
  const f = await setup({
    ask: async (request) => {
      asked.resolve(request);
      return late.promise;
    },
  });
  const turn = await f.begin();
  f.send(form(9));
  const request = await asked.promise;
  f.revoke.abort();
  late.resolve(answer("already revoked"));
  await turn.done;
  await f.runtime.close();
  expect(request.signal.aborted).toBe(true);
  expect(f.events.filter((event) => event.type === "tool_result")).toEqual([]);
  await expect(f.read()).rejects.toThrow("ended before");
});

test("an answer outside the offered choices cannot become an accepted result", async () => {
  const f = await setup({ ask: async () => answer("摘要, other") });
  const turn = await f.begin();
  f.send(form(10, multiSelect));
  expect(await f.read()).toEqual({ jsonrpc: "2.0", id: 10, result: { action: "decline" } });
  f.send(finish(turn.id));
  await turn.done;
  expect(
    f.events.filter((event) => event.type === "tool_result").map(({ result }) => result.question),
  ).toEqual([{ status: "skipped" }]);
});

async function bridgeOffer({
  connectivity,
  granted,
}: {
  connectivity?: "stdio-only";
  granted: boolean;
}) {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const messages = createInterface({ input: writable })[Symbol.asyncIterator]();
  const transport = {
    readable,
    writable,
    async close() {
      readable.destroy();
      writable.end();
    },
  };
  cleanup.push(() => transport.close());
  const read = async () => JSON.parse((await messages.next()).value);
  const reply = (id: unknown, result: object) =>
    readable.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const revoke = new AbortController();
  const options: ExternalRuntimeSessionOptions = {
    kind: "acp",
    cwd: process.cwd(),
    businessSessionId,
    registry: {} as ExternalRuntimeSessionOptions["registry"],
    permissionMode: "default",
    presetRules: [],
    projectTrusted: true,
    planMode: false,
    visibility: {} as ExternalRuntimeSessionOptions["visibility"],
    admission: {
      descriptor,
      revision: "synthetic-approved-revision",
      command: "/unused-synthetic",
      environment: {},
      signal: revoke.signal,
      assertCurrent: () => revoke.signal.throwIfAborted(),
      acpProcess: {
        cwd: process.cwd(),
        open: async () => transport,
        ...(connectivity ? { connectivity } : {}),
      },
      ...(granted ? { acpStructuredQuestions: true as const } : {}),
    },
    getRuntimeToolAuthorization: () => true,
    hooks: { onStructuredQuestion: async () => ({ status: "skipped" as const }) },
  };
  acpAdapter.validateStart?.(options);
  const host = {} as Parameters<typeof acpAdapter.prepare>[0]["host"];
  const connecting = acpAdapter.prepare({ descriptor, options, host }).connect({
    // Never dialled: the synthetic peer only answers on the in-memory wire.
    bridge: {
      url: "http://127.0.0.1:43210/mcp",
      token: "unused-synthetic",
      tokenEnvVar: "SYNTHETIC_MCP_TOKEN",
      close: async () => {},
    },
    exposedToolNames: ["Read", "AskUserQuestion"],
    hostMcpServers: [],
    disconnected: () => {},
    own: () => {},
    log: () => {},
  });
  void connecting.catch(() => {});
  const init = await read();
  // The peer's own HTTP claim is the same in every case.
  reply(init.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
  const start = await read();
  reply(start.id, { sessionId: runtimeSessionId });
  const runtime = await connecting;
  cleanup.push(() => {
    revoke.abort();
    return runtime.close();
  });
  return { start, runtime };
}

test("a stdio-only Host grant withholds the loopback bridge an HTTP peer claims to support", async () => {
  for (const granted of [true, false]) {
    const { start, runtime } = await bridgeOffer({ connectivity: "stdio-only", granted });
    expect(start.params.mcpServers).toEqual([]);
    expect(runtime.offeredHostToolNames).toEqual([]);
    expect(runtime.acpCapabilities).toMatchObject({
      reviewedTools: "unsupported",
      structuredQuestions: granted ? "elicitation" : "unsupported",
    });
  }
  // A Host boundary that does not declare the limit keeps the reviewed bridge.
  const { start, runtime } = await bridgeOffer({ granted: false });
  expect(start.params.mcpServers).toEqual([
    expect.objectContaining({ type: "http", url: "http://127.0.0.1:43210/mcp" }),
  ]);
  expect(runtime.offeredHostToolNames).toEqual(["Read", "AskUserQuestion"]);
  expect(runtime.acpCapabilities).toMatchObject({
    reviewedTools: "offered",
    structuredQuestions: "host-tool",
  });
});
