import { expect, test } from "bun:test";
import { assistantHistoryContent } from "../../engine/assistant-history-content.js";
import { configuredTextModelSnapshot } from "../../engine/configured-text-model.js";
import {
  modelEntriesFromConnections,
  type Credential,
  type ModelInstance,
} from "../../engine/model-connections-pool.js";
import { BUILTIN_CATALOG } from "../../model-catalog/builtin.js";
import type { CatalogEntry } from "../../model-catalog/index.js";
import type { LLMConfig, Message } from "../../types.js";
import { createLLMClient } from "../client-factory.js";
import { ModelPool } from "../model-pool.js";
import {
  isOfficialOpenAIEndpoint,
  isOpenAIResponsesToolFamily,
  requiresOpenAIResponsesApi,
} from "../openai-direct-responses.js";
import { withReplayOwner } from "../replay-scope.js";

const official = "https://api.openai.com/v1";
const proxy = "https://gateway.fixture.invalid/v1";
const tools = [
  {
    name: "inspect",
    description: "Inspect a local fixture",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];
const thought = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-fixture", summary: [] };
const firstCall = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "inspect",
  arguments: '{"file":"a"}',
  status: "completed",
};
const secondCall = { ...firstCall, id: "fc_2", call_id: "call_2", arguments: '{"file":"b"}' };
const final = {
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "fixture finished", annotations: [] }],
};
const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
const chatRejection = () =>
  Response.json(
    {
      error: {
        type: "invalid_request_error",
        param: "reasoning_effort",
        code: "unsupported_value",
        message:
          "Function tools with reasoning_effort are not supported in /v1/chat/completions. Please use /v1/responses instead.",
      },
    },
    { status: 400 },
  );
const chatOk = () =>
  Response.json({
    id: "chat",
    choices: [{ message: { role: "assistant", content: "chat ok" }, finish_reason: "stop" }],
  });
const sse = (events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

const responsesTemplate: CatalogEntry = {
  id: "my-responses",
  tag: "text",
  adapterKind: "openai",
  protocol: "openai-responses",
  displayName: "Fixture Responses",
  description: "",
  defaultBaseUrl: proxy,
};
const azureTemplate: CatalogEntry = {
  id: "azure-fixture",
  tag: "text",
  adapterKind: "azure",
  protocol: "openai-compat",
  displayName: "Fixture Azure",
  description: "",
  defaultBaseUrl: "https://fixture.openai.azure.com/openai/v1",
};
const catalog = [...BUILTIN_CATALOG, responsesTemplate, azureTemplate];

interface Fixture {
  model: string;
  catalogId?: string;
  baseUrl?: string;
  credentialBaseUrl?: string;
}
function connection({ model, catalogId = "openai", baseUrl, credentialBaseUrl }: Fixture) {
  const inst: ModelInstance = {
    id: "fixture-connection",
    tag: "text",
    catalogId,
    model,
    credentialId: "fixture-credential",
    paramValues: { reasoning: "high" },
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
  const credential: Credential = {
    id: "fixture-credential",
    catalogId,
    apiKey: "fixture-key",
    ...(credentialBaseUrl === undefined ? {} : { baseUrl: credentialBaseUrl }),
  };
  return { inst, credential };
}
function productionConfig(fixture: Fixture): LLMConfig {
  const { inst, credential } = connection(fixture);
  const [entry] = modelEntriesFromConnections([inst], [credential], catalog);
  expect(entry).toBeDefined();
  return new ModelPool().toLLMConfig(entry!);
}

test("structured family and endpoint checks", () => {
  for (const model of [
    "gpt-5.6",
    "gpt-5.6-terra",
    "gpt-5.10",
    "gpt-6",
    "gpt-6-astra",
    "gpt-6.3-astra",
  ])
    expect(isOpenAIResponsesToolFamily(model)).toBe(true);
  for (const model of [
    "gpt-5.5",
    "gpt-5.4-mini",
    "gpt-5",
    "gpt-4o",
    "o3",
    "gpt-60-local",
    "gpt-7",
    "gpt-06",
    "gpt-5.06",
    "GPT-6",
    "openai/gpt-6.3-astra",
    "ft:gpt-6:fixture",
    "gpt-6o",
    "gpt-6-",
  ])
    expect(isOpenAIResponsesToolFamily(model)).toBe(false);
  for (const url of [official, `${official}/`, "https://API.openai.com:443/v1"])
    expect(isOfficialOpenAIEndpoint(url)).toBe(true);
  for (const url of [
    undefined,
    "",
    "http://api.openai.com/v1",
    "https://api.openai.com",
    "https://api.openai.com/v1//",
    "https://api.openai.com/v1/proxy",
    "https://api.openai.com:8443/v1",
    "https://user:pass@api.openai.com/v1",
    "https://api.openai.com/v1?route=x",
    "https://api.openai.com.fixture.invalid/v1",
    "https://fixture.invalid/api.openai.com/v1",
  ])
    expect(isOfficialOpenAIEndpoint(url)).toBe(false);
  expect(
    requiresOpenAIResponsesApi({ provider: "openai", baseUrl: official, model: "gpt-6-astra" }),
  ).toBe(true);
  expect(
    requiresOpenAIResponsesApi({
      provider: "openai",
      providerKind: "openrouter",
      baseUrl: official,
      model: "gpt-6-astra",
    }),
  ).toBe(false);
  expect(
    requiresOpenAIResponsesApi({ provider: "anthropic", baseUrl: official, model: "gpt-6-astra" }),
  ).toBe(false);
});

test.each([
  ["default endpoint", { model: "gpt-5.6-terra" }],
  ["GPT-6", { model: "gpt-6-astra" }],
  ["GPT-6.2 Sol", { model: "gpt-6.2-sol" }],
  ["connection override with trailing slash", { model: "gpt-6.3-astra", baseUrl: `${official}/` }],
  [
    "credential override on a custom template",
    { model: "gpt-6.1-sol", catalogId: "custom", credentialBaseUrl: official },
  ],
] as const)(
  "direct OpenAI %s selects Responses without rewriting the URL",
  (_name, fixture: Fixture) => {
    const config = productionConfig(fixture);
    expect(config.openaiApi).toBe("responses");
    expect(config.baseUrl).toBe(fixture.baseUrl ?? official);
    expect(config.reasoning).toEqual({ mode: "effort", effort: "high" });
  },
);

test.each([
  ["legacy gpt-5.5", { model: "gpt-5.5" }],
  ["legacy gpt-5.4", { model: "gpt-5.4" }],
  ["custom model id", { model: "gpt-60-local" }],
  ["OpenRouter", { model: "openai/gpt-6.3-astra", catalogId: "openrouter" }],
  ["lookalike host", { model: "gpt-6.3-astra", baseUrl: "https://api.openai.com.x.invalid/v1" }],
  ["custom path", { model: "gpt-6.3-astra", baseUrl: `${official}/proxy` }],
  ["connection proxy", { model: "gpt-6.3-astra", baseUrl: proxy }],
  ["credential proxy", { model: "gpt-6.2-sol", credentialBaseUrl: proxy }],
  ["Azure", { model: "gpt-6.3-astra", catalogId: "azure-fixture" }],
  ["other OpenAI-shaped service", { model: "gpt-6.3-astra", catalogId: "zhipu" }],
] as const)("%s keeps Chat Completions", (_name, fixture) => {
  const config = productionConfig(fixture);
  expect(config.openaiApi).toBeUndefined();
});

test("explicit Responses template keeps its protocol and URL", () => {
  const config = productionConfig({ model: "gpt-5.5", catalogId: "my-responses" });
  expect(config).toMatchObject({ openaiApi: "responses", baseUrl: proxy });
});

test("configured text snapshot carries Responses and keeps per-turn effort", () => {
  const snapshot = (model: string) => {
    const { inst, credential } = connection({ model });
    return configuredTextModelSnapshot(inst.id, {
      settings: { modelConnections: [inst], credentials: [credential] },
      profile: {},
      catalog,
    } as any);
  };
  const direct = snapshot("gpt-6.3-astra");
  expect(direct.llm.openaiApi).toBe("responses");
  expect(direct.supportsTurnEffort).toBe(true);
  const legacy = snapshot("gpt-5.5");
  expect(legacy.llm.openaiApi).toBeUndefined();
  expect(legacy.supportsTurnEffort).toBe(false);
  expect(direct.fingerprint).not.toBe(snapshot("gpt-6.2-astra").fingerprint);
});

async function toolRoundTrip(stream: boolean) {
  const config = productionConfig({ model: "gpt-6.3-astra" });
  const requests: Array<{ url: string; body: any }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), body });
    if (String(url) !== `${official}/responses`) return chatRejection();
    const output = requests.length === 1 ? [thought, firstCall, secondCall] : [final];
    const response = { status: "completed", output, usage };
    return body.stream
      ? sse([{ type: "response.completed", sequence_number: 1, response }])
      : Response.json(response);
  };
  const chunks: string[] = [];
  const messages: Message[] = [{ role: "user", content: "inspect both" }];
  const first = await (
    await createLLMClient(config, { fetch: fetcher, retryMaxAttempts: 3 })
  ).createMessage({
    systemPrompt: "Local fixture",
    messages,
    tools,
    stream,
    onChunk: (chunk) => chunks.push(chunk.type),
  });
  expect(first.toolCalls.map(({ id }) => id)).toEqual(["call_1", "call_2"]);
  messages.push({
    role: "assistant",
    content: JSON.parse(JSON.stringify(assistantHistoryContent(first))),
  });
  messages.push({
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call_2", content: "B" },
      { type: "tool_result", tool_use_id: "call_1", content: "A" },
    ],
  });
  // A rebuilt client (new turn) on the same connection, opposite transport.
  const next = await (
    await createLLMClient(config, { fetch: fetcher, retryMaxAttempts: 3 })
  ).createMessage({ systemPrompt: "Local fixture", messages, stream: !stream, onChunk: () => {} });
  expect(next.text).toBe("fixture finished");
  return { requests, chunks };
}

test.each([false, true])(
  "direct GPT-6 tool round trip on Responses with stream=%s",
  async (stream) => {
    const { requests, chunks } = await toolRoundTrip(stream);
    expect(requests.map(({ url }) => url)).toEqual([
      `${official}/responses`,
      `${official}/responses`,
    ]);
    expect(requests[0]!.body).toMatchObject({
      model: "gpt-6.3-astra",
      store: false,
      stream,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high" },
      tools: [{ type: "function", name: "inspect", strict: false }],
    });
    expect(requests[0]!.body).not.toHaveProperty("reasoning_effort");
    const second = requests[1]!.body;
    expect(second).toMatchObject({ store: false, stream: !stream, reasoning: { effort: "high" } });
    expect(second).not.toHaveProperty("tools");
    expect(second.input.slice(-5)).toEqual([
      thought,
      { type: "function_call", call_id: "call_1", name: "inspect", arguments: '{"file":"a"}' },
      { type: "function_call", call_id: "call_2", name: "inspect", arguments: '{"file":"b"}' },
      { type: "function_call_output", call_id: "call_1", output: "A" },
      { type: "function_call_output", call_id: "call_2", output: "B" },
    ]);
    if (stream)
      expect(chunks).toEqual([
        "tool_use_start",
        "tool_use_delta",
        "tool_use_end",
        "tool_use_start",
        "tool_use_delta",
        "tool_use_end",
        "stop",
      ]);
  },
);

test("reasoning replay stays inside its session", async () => {
  const config = productionConfig({ model: "gpt-5.6-terra" });
  const bodies: any[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      status: "completed",
      output: bodies.length === 1 ? [thought, firstCall] : [final],
      usage,
    });
  };
  const messages: Message[] = [{ role: "user", content: "inspect" }];
  const first = await withReplayOwner("session:a", async () =>
    (await createLLMClient(config, { fetch: fetcher })).createMessage({
      systemPrompt: "Local fixture",
      messages,
      tools,
    }),
  );
  messages.push({
    role: "assistant",
    content: JSON.parse(JSON.stringify(assistantHistoryContent(first))),
  });
  messages.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call_1", content: "A" }],
  });
  const client = await createLLMClient(config, { fetch: fetcher });
  await withReplayOwner("session:b", () => client.createMessage({ systemPrompt: "x", messages }));
  await withReplayOwner("session:a", () => client.createMessage({ systemPrompt: "x", messages }));
  expect(JSON.stringify(bodies[1])).not.toContain("opaque-fixture");
  expect(bodies[2].input).toContainEqual(thought);
});

test.each([
  ["configured stream", undefined, true],
  ["configured non-stream", undefined, false],
  ["explicit Responses", "responses", false],
] as const)("Responses 400 for %s is terminal", async (_name, api, stream) => {
  const config = productionConfig({ model: "gpt-6.3-astra" });
  if (api) config.openaiApi = api;
  let requests = 0;
  const client = await createLLMClient(config, {
    retryMaxAttempts: 3,
    fetch: async () => {
      requests++;
      return chatRejection();
    },
  });
  const identity = JSON.stringify(client.getPromptCacheConfigIdentity());
  const run = () =>
    client.createMessage({
      systemPrompt: "Local fixture",
      messages: [{ role: "user", content: "inspect" }],
      tools,
      stream,
      onChunk: () => {},
      maxAttempts: 3,
    });
  await expect(run()).rejects.toMatchObject({ details: { status: 400 } });
  expect(requests).toBe(1);
  await expect(run()).rejects.toMatchObject({ details: { status: 400 } });
  expect(requests).toBe(2);
  expect(client.getPromptCacheConfigIdentity()).toMatchObject({
    openaiApi: "responses",
    dropReasoningEffort: false,
  });
  expect(JSON.stringify(client.getPromptCacheConfigIdentity())).toBe(identity);
});

test("direct GPT-6 on Chat (explicit SDK config) does not retry without reasoning_effort", async () => {
  const bodies: any[] = [];
  const client = await createLLMClient(
    {
      provider: "openai",
      providerKind: "openai",
      model: "gpt-6.3-astra",
      baseUrl: official,
      apiKey: "fixture-key",
      reasoning: { mode: "effort", effort: "high" },
    },
    {
      retryMaxAttempts: 3,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return chatRejection();
      },
    },
  );
  await expect(
    client.createMessage({
      systemPrompt: "Local fixture",
      messages: [{ role: "user", content: "inspect" }],
      tools,
      maxAttempts: 3,
    }),
  ).rejects.toMatchObject({ details: { status: 400 } });
  expect(bodies).toHaveLength(1);
  expect(client.getPromptCacheConfigIdentity()).toMatchObject({ dropReasoningEffort: false });
});

test("legacy and gateway Chat routes keep the self-correcting reasoning_effort retry", async () => {
  for (const fixture of [
    { model: "gpt-5.4" },
    { model: "gpt-6.3-astra", baseUrl: proxy },
  ] satisfies Fixture[]) {
    const bodies: any[] = [];
    const client = await createLLMClient(productionConfig(fixture), {
      retryMaxAttempts: 3,
      fetch: async (url, init) => {
        expect(String(url)).toBe(`${fixture.baseUrl ?? official}/chat/completions`);
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1 ? chatRejection() : chatOk();
      },
    });
    const result = await client.createMessage({
      systemPrompt: "Local fixture",
      messages: [{ role: "user", content: "inspect" }],
      tools,
      reasoning: { mode: "effort", effort: "high" },
      maxAttempts: 3,
    });
    expect(result.text).toBe("chat ok");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty("reasoning_effort", "high");
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(client.getPromptCacheConfigIdentity()).toMatchObject({ dropReasoningEffort: true });
  }
});

test("user abort on the Responses route is not retried", async () => {
  const controller = new AbortController();
  let requests = 0;
  const client = await createLLMClient(productionConfig({ model: "gpt-6-astra" }), {
    retryMaxAttempts: 3,
    fetch: async (_url, init) => {
      requests++;
      controller.abort();
      init?.signal?.throwIfAborted();
      return Response.json({ status: "completed", output: [final], usage });
    },
  });
  await expect(
    client.createMessage({
      systemPrompt: "Local fixture",
      messages: [{ role: "user", content: "inspect" }],
      tools,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(requests).toBe(1);
});

test("trailing-slash official endpoint reaches the Responses route", async () => {
  const urls: string[] = [];
  const client = await createLLMClient(
    productionConfig({ model: "gpt-6-astra", baseUrl: `${official}/` }),
    {
      fetch: async (url) => {
        urls.push(String(url));
        return Response.json({ status: "completed", output: [final], usage });
      },
    },
  );
  await client.createMessage({
    systemPrompt: "Local fixture",
    messages: [{ role: "user", content: "inspect" }],
    tools,
  });
  expect(urls).toEqual([`${official}/responses`]);
});
