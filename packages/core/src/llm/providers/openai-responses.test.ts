import { expect, test } from "bun:test";
import type { Response as ProviderResponse } from "openai/resources/responses/responses";
import type { Message } from "../../types.js";
import { assistantHistoryContent } from "../../engine/assistant-history-content.js";
import { withReplayOwner } from "../replay-scope.js";
import { OpenAIClient } from "./openai.js";

const calls = [
  {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "inspect",
    arguments: '{ "file": "a" }',
    status: "completed",
  },
  {
    type: "function_call",
    id: "fc_2",
    call_id: "call_2",
    name: "inspect",
    arguments: '{"file":"b"}',
    status: "completed",
  },
];
const usage = {
  input_tokens: 29,
  output_tokens: 9,
  total_tokens: 38,
  input_tokens_details: { cached_tokens: 7 },
};
const reasoning = {
  type: "reasoning",
  id: "rs_1",
  encrypted_content: "opaque-provider-ciphertext",
  summary: [],
};
const output = {
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "This is the result.", annotations: [] }],
};

const config = {
  provider: "openai",
  model: "gpt-5-mini",
  modelKey: "responses-fixture",
  providerKind: "openai",
  openaiApi: "responses" as const,
  baseUrl: "https://api.openai.com/v1",
  apiKey: "fixture",
};

test("Responses runs on its native endpoint and replays ordered calls after client reconstruction", async () => {
  const bodies: any[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const response = {
      status: "completed",
      output: bodies.length === 1 ? [reasoning, ...calls] : [output],
      usage,
    };
    return Response.json(response);
  };
  const client = new OpenAIClient(config, { fetch: fetcher });
  const messages: Message[] = [{ role: "user", content: "inspect files" }];
  const first = await client.createMessage({
    systemPrompt: "Work locally",
    messages,
    maxTokens: 128,
    tools: [{ name: "inspect", description: "Read a file", inputSchema: { type: "object" } }],
  });
  expect(first.toolCalls.map(({ id }) => id)).toEqual(["call_1", "call_2"]);
  expect(first.usage).toEqual({
    promptTokens: 29,
    completionTokens: 9,
    totalTokens: 38,
    cacheReadTokens: 7,
  });
  expect(bodies[0]).toMatchObject({
    store: false,
    max_output_tokens: 128,
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "function", name: "inspect", strict: false }],
  });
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
  const resumed = new OpenAIClient(config, { fetch: fetcher });
  expect((await resumed.createMessage({ systemPrompt: "Work locally", messages })).text).toBe(
    "This is the result.",
  );
  expect(bodies[1].input.slice(2)).toEqual([
    reasoning,
    { type: "function_call", call_id: "call_1", name: "inspect", arguments: calls[0]!.arguments },
    { type: "function_call", call_id: "call_2", name: "inspect", arguments: calls[1]!.arguments },
    { type: "function_call_output", call_id: "call_1", output: "A" },
    { type: "function_call_output", call_id: "call_2", output: "B" },
  ]);
  const other = new OpenAIClient({ ...config, modelKey: "another-connection" }, { fetch: fetcher });
  await other.createMessage({ systemPrompt: "Work locally", messages });
  expect(JSON.stringify(bodies[2])).not.toContain("opaque-provider-ciphertext");
  await withReplayOwner("another-session", () =>
    resumed.createMessage({ systemPrompt: "Work locally", messages }),
  );
  await resumed.createMessage({
    systemPrompt: "Work locally",
    messages,
    reasoning: { mode: "off" },
  });
  for (const body of bodies.slice(3)) {
    expect(JSON.stringify(body)).not.toContain("opaque-provider-ciphertext");
    expect(body.input.filter((item: any) => item.type === "function_call")).toHaveLength(2);
  }
});

test("Responses streaming ignores duplicated deltas and never executes incomplete tool items", async () => {
  const response = {
    status: "incomplete",
    output: calls,
    usage,
    incomplete_details: { reason: "max_output_tokens" },
  } as unknown as ProviderResponse;
  const delta = { type: "response.output_text.delta", sequence_number: 3, delta: "partial" };
  const events = [delta, delta, { type: "response.incomplete", sequence_number: 4, response }];
  const client = new OpenAIClient(config, {
    fetch: async () =>
      new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
        headers: { "Content-Type": "text/event-stream" },
      }),
  });
  const chunks: string[] = [];
  const result = await client.createMessage({
    systemPrompt: "fixture",
    messages: [{ role: "user", content: "request" }],
    stream: true,
    onChunk: (chunk) => chunks.push(chunk.text ?? chunk.type),
  });
  expect(chunks).toEqual(["partial", "stop"]);
  expect(result.toolCalls).toEqual([]);
  expect(result.stopReason).toBe("length");
});

test.each([false, true])("Responses honors one transport attempt with stream=%s", async (stream) => {
  let attempts = 0;
  const client = new OpenAIClient(config, {
    fetch: async () => {
      attempts++;
      return Response.json({ error: { message: "fixture unavailable" } }, { status: 503 });
    },
  });
  await expect(
    client.createMessage({
      systemPrompt: "fixture",
      messages: [{ role: "user", content: "request" }],
      stream,
      onChunk: () => {},
      maxAttempts: 1,
    }),
  ).rejects.toThrow("fixture unavailable");
  expect(attempts).toBe(1);
});

test("Responses does not retry after publishing a tool event", async () => {
  let attempts = 0;
  const event = {
    type: "response.completed",
    sequence_number: 1,
    response: { status: "completed", output: calls, usage },
  };
  const client = new OpenAIClient(config, {
    fetch: async () => {
      attempts++;
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  await expect(
    client.createMessage({
      systemPrompt: "fixture",
      messages: [{ role: "user", content: "request" }],
      stream: true,
      onChunk: (chunk) => {
        if (chunk.type === "tool_use_start") throw new Error("consumer stopped");
      },
    }),
  ).rejects.toThrow("consumer stopped");
  expect(attempts).toBe(1);
});

test("unrecognized incomplete result cannot be classified as a policy refusal", async () => {
  const client = new OpenAIClient(config, {
    retryMaxAttempts: 1,
    fetch: async () =>
      Response.json({
        status: "incomplete",
        output: calls,
        usage,
        incomplete_details: { reason: "unknown" },
      }),
  });
  await expect(client.createMessage({ systemPrompt: "test", messages: [] })).rejects.toThrow(
    "Unknown incomplete",
  );
});

test("Responses refuses mixed tool output and rejects duplicate terminal call IDs", async () => {
  const request = (items: unknown[]) =>
    new OpenAIClient(config, {
      fetch: async () => Response.json({ status: "completed", output: items, usage }),
    }).createMessage({ systemPrompt: "test", messages: [], maxAttempts: 1 });
  const refusal = await request([
    ...calls,
    { ...output, content: [{ type: "refusal", refusal: "declined" }] },
  ]);
  expect(refusal).toMatchObject({ text: "declined", stopReason: "refusal", toolCalls: [] });
  expect(refusal.openaiResponsesReplay).toBeUndefined();
  await expect(request([calls[0], calls[0]])).rejects.toThrow("Duplicate function call ID");
});
